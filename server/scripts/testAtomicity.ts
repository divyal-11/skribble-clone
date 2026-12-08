import assert from "node:assert/strict";
import process from "node:process";
import { redis } from "../src/lib/redis.js";
import {
  claimGameStartAtomic,
  claimTurnEndAtomic,
  claimWordSelectionAtomic,
  commitNextTurnAtomic,
  recordCorrectGuessAtomic,
} from "../src/lib/redisScripts.js";
import {
  addPlayerToRoom,
  getRoomPlayers,
  setPlayerConnectionStatus,
} from "../src/services/playerService.js";
import { ROOM_TTL } from "../src/services/roomService.js";
import { setPlayerTeam } from "../src/services/teamService.js";

async function cleanupRoom(roomId: string) {
  await redis.del(
    `room:${roomId}`,
    `room:${roomId}:players`,
    `room:${roomId}:scores`,
    `room:${roomId}:guessed`,
    `room:${roomId}:turnDeltas`,
    `room:${roomId}:strokes`,
    `room:${roomId}:wordpack`
  );
}

async function main() {
  // Fast-fail if Redis isn't reachable
  await redis.ping();

  const roomId = `ATOM_${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  await cleanupRoom(roomId);

  try {
    console.log(`🧪 Running Phase 1 atomicity & race-condition suite on room ${roomId}...`);

    // 1. Setup 1 drawer + 10 concurrent guessers
    const drawerId = "drawer-1";
    await addPlayerToRoom(roomId, {
      id: drawerId,
      name: "Drawer",
      score: 0,
      hasGuessed: false,
      connected: true,
    });

    const guesserIds: string[] = [];
    for (let i = 1; i <= 10; i++) {
      const pid = `guesser-${i}`;
      guesserIds.push(pid);
      await addPlayerToRoom(roomId, {
        id: pid,
        name: `Guesser_${i}`,
        score: 0,
        hasGuessed: false,
        connected: true,
      });
    }

    // 2. Test concurrent game start double-click (10 parallel claims)
    const startClaims = await Promise.all(
      Array.from({ length: 10 }, () =>
        claimGameStartAtomic(roomId, {
          hostId: drawerId,
          totalRounds: 3,
          drawTime: 80,
          wordCount: 3,
          hints: 2,
          language: "English",
          gameMode: "Normal",
          teamCount: 2,
          customWordsOnly: false,
          turnOrder: [drawerId, ...guesserIds],
          currentDrawerId: drawerId,
          ttlSeconds: ROOM_TTL,
        })
      )
    );
    const startWinners = startClaims.filter((c) => c.status === "OK");
    assert.equal(startWinners.length, 1, "Expected exactly 1 claimGameStartAtomic winner");
    console.log("  ✅ claimGameStartAtomic: 1/10 won concurrent start race");

    // 3. Test concurrent word selection (manual wordSelect vs auto-pick timeout)
    const endsAt = Date.now() + 80_000;
    const wordClaims = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        claimWordSelectionAtomic(roomId, drawerId, `word_${idx}`, endsAt, ROOM_TTL)
      )
    );
    const wordWinners = wordClaims.filter((c) => c.status === "OK");
    assert.equal(wordWinners.length, 1, "Expected exactly 1 claimWordSelectionAtomic winner");
    console.log("  ✅ claimWordSelectionAtomic: 1/10 won concurrent word-pick race");

    // 4. Test concurrent guesses:
    //    - 10 guessers guess at the exact same instant
    //    - EACH guesser fires 3 duplicate guesses concurrently (30 total requests)
    //    - Drawer receives 25% bonus per valid guess
    //    - Concurrent setPlayerTeam + setPlayerConnectionStatus run alongside guesses
    const scorePerGuesser = 200;
    const drawerBonusPerGuess = 50;

    const guessPromises = guesserIds.flatMap((pid) =>
      Array.from({ length: 3 }, () =>
        recordCorrectGuessAtomic(roomId, pid, scorePerGuesser, drawerBonusPerGuess, ROOM_TTL)
      )
    );
    const profilePromises = [
      setPlayerTeam(roomId, "guesser-1", "red"),
      setPlayerConnectionStatus(roomId, "guesser-1", false),
      setPlayerConnectionStatus(roomId, "guesser-1", true),
    ];

    const [guessResults] = await Promise.all([
      Promise.all(guessPromises),
      Promise.all(profilePromises),
    ]);

    const okGuesses = guessResults.filter((r) => r.status === "OK");
    const dupGuesses = guessResults.filter((r) => r.status === "ALREADY_GUESSED");
    assert.equal(okGuesses.length, 10, "Expected exactly 10 unique guesses to score");
    assert.equal(dupGuesses.length, 20, "Expected 20 duplicate concurrent guesses rejected");

    const players = await getRoomPlayers(roomId);
    const drawer = players.find((p) => p.id === drawerId)!;
    assert.equal(
      drawer.score,
      10 * drawerBonusPerGuess,
      `Drawer score lost updates! Expected ${10 * drawerBonusPerGuess}, got ${drawer.score}`
    );
    assert.equal(drawer.hasGuessed, false, "Drawer must not be marked hasGuessed");

    for (const pid of guesserIds) {
      const p = players.find((x) => x.id === pid)!;
      assert.equal(p.score, scorePerGuesser, `Guesser ${pid} got wrong score ${p.score}`);
      assert.equal(p.hasGuessed, true, `Guesser ${pid} should have hasGuessed=true`);
    }

    const g1 = players.find((p) => p.id === "guesser-1")!;
    assert.equal(g1.teamId, "red", "Concurrent patch must preserve teamId");
    assert.equal(g1.connected, true, "Concurrent patch must preserve connected status");
    console.log("  ✅ recordCorrectGuessAtomic: 0 lost updates across 30 concurrent guess ops");

    // 5. Test concurrent handleTurnEnd claim (all-guessed + timer expiry + leave colliding)
    const turnEndClaims = await Promise.all(
      Array.from({ length: 10 }, () => claimTurnEndAtomic(roomId, false, ROOM_TTL))
    );
    const endWinners = turnEndClaims.filter((c) => c.claimed);
    assert.equal(endWinners.length, 1, "Expected exactly 1 claimTurnEndAtomic winner");
    const winningClaim = endWinners[0];
    assert.equal(winningClaim.claimed, true);
    console.log("  ✅ claimTurnEndAtomic: 1/10 won concurrent turn-end race");

    // 6. Test stale turnEpoch protection in commitNextTurnAtomic
    if (winningClaim.claimed) {
      const staleResult = await commitNextTurnAtomic(roomId, {
        expectedTurnEpoch: winningClaim.turnEpoch + 999,
        nextStatus: "choosing",
        currentRound: 1,
        turnIndex: 1,
        currentDrawerId: guesserIds[0],
        ttlSeconds: ROOM_TTL,
      });
      assert.equal(staleResult, false, "Stale turnEpoch commit should be rejected");

      const validResult = await commitNextTurnAtomic(roomId, {
        expectedTurnEpoch: winningClaim.turnEpoch,
        nextStatus: "choosing",
        currentRound: 1,
        turnIndex: 1,
        currentDrawerId: guesserIds[0],
        ttlSeconds: ROOM_TTL,
      });
      assert.equal(validResult, true, "Matching turnEpoch commit should succeed");
      console.log("  ✅ commitNextTurnAtomic: stale epoch rejected, valid epoch committed");
    }

    console.log("\n🎉 All Phase 1 atomicity tests passed!");
  } finally {
    await cleanupRoom(roomId);
    redis.disconnect();
  }
}

main().catch((err) => {
  console.error("❌ Atomicity test failed:", err);
  redis.disconnect();
  process.exit(1);
});
