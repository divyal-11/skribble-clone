import assert from "node:assert/strict";
import process from "node:process";
import { redis } from "../src/lib/redis.js";
import {
  appendStrokeAtomic,
  checkRateLimitAtomic,
  claimDueDeadlinesAtomic,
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
    `room:${roomId}:wordpack`,
    `room:${roomId}:wordOptions`,
    `room:${roomId}:revealed`,
    `room:${roomId}:sockets`
  );
}

async function main() {
  // Fast-fail if Redis isn't reachable
  await redis.ping();

  const roomId = `ATOM_${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  const zsetKey = `timers:test:${roomId}`;
  const rateKey = `ratelimit:test:${roomId}`;
  await cleanupRoom(roomId);
  await redis.del(zsetKey, rateKey);

  try {
    console.log(`🧪 Running Phase 1–3 atomicity, anti-cheat & scheduler suite on ${roomId}...`);

    // 1. Setup 1 drawer + 10 concurrent guessers (set maxPlayers=11, test 12th rejection)
    const drawerId = "drawer-1";
    const firstJoin = await addPlayerToRoom(roomId, {
      id: drawerId,
      name: "Drawer",
      score: 0,
      hasGuessed: false,
      connected: true,
    });
    assert.equal(firstJoin.full, false);
    await redis.hset(`room:${roomId}`, "maxPlayers", "11");

    const guesserIds: string[] = [];
    for (let i = 1; i <= 10; i++) {
      const pid = `guesser-${i}`;
      guesserIds.push(pid);
      const res = await addPlayerToRoom(roomId, {
        id: pid,
        name: `Guesser_${i}`,
        score: 0,
        hasGuessed: false,
        connected: true,
      });
      assert.equal(res.full, false);
    }

    // Overflow player must be rejected; existing player reconnect must succeed
    const overflowJoin = await addPlayerToRoom(roomId, {
      id: "intruder-12",
      name: "Intruder",
      score: 0,
      hasGuessed: false,
      connected: true,
    });
    assert.equal(overflowJoin.full, true, "12th new player should be blocked at maxPlayers=11");

    const reconnectJoin = await addPlayerToRoom(roomId, {
      id: "guesser-1",
      name: "Guesser_1",
      score: 0,
      hasGuessed: false,
      connected: true,
    });
    assert.equal(reconnectJoin.full, false, "Existing player reconnect must be allowed even when room is full");
    console.log("  ✅ joinPlayerAtomic: maxPlayers enforced for newcomers, reconnects allowed");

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
    assert.equal(startClaims.filter((c) => c.status === "OK").length, 1);
    console.log("  ✅ claimGameStartAtomic: 1/10 won concurrent start race");

    // 3. Test word selection anti-cheat & concurrency
    await redis.sadd(`room:${roomId}:wordOptions`, "apple", "banana", "castle");
    const cheatPick = await claimWordSelectionAtomic(
      roomId,
      drawerId,
      "cheated_word",
      Date.now() + 80_000,
      ROOM_TTL
    );
    assert.equal(cheatPick.status, "INVALID_WORD", "Forged word outside offered options must be rejected");

    const endsAt = Date.now() + 80_000;
    const offered = ["apple", "banana", "castle"];
    const wordClaims = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        claimWordSelectionAtomic(roomId, drawerId, offered[idx % 3], endsAt, ROOM_TTL)
      )
    );
    assert.equal(wordClaims.filter((c) => c.status === "OK").length, 1);
    console.log("  ✅ claimWordSelectionAtomic: forged word blocked, 1/10 won valid race");

    // 4. Test atomic stroke authorization & stroke cap
    const nonDrawerStroke = await appendStrokeAtomic(
      roomId,
      "guesser-1",
      JSON.stringify({ type: "start", x: 0.5, y: 0.5 }),
      3,
      ROOM_TTL
    );
    assert.equal(nonDrawerStroke, "NOT_DRAWER");

    for (let i = 0; i < 3; i++) {
      const s = await appendStrokeAtomic(
        roomId,
        drawerId,
        JSON.stringify({ type: "line", x: 0.1 * i, y: 0.2 }),
        3,
        ROOM_TTL
      );
      assert.equal(s, "OK");
    }
    const cappedStroke = await appendStrokeAtomic(
      roomId,
      drawerId,
      JSON.stringify({ type: "line", x: 0.9, y: 0.9 }),
      3,
      ROOM_TTL
    );
    assert.equal(cappedStroke, "MAX_STROKES");
    console.log("  ✅ appendStrokeAtomic: drawer verified & MAX_STROKES cap enforced");

    // 5. Test concurrent guesses (10 players x 3 duplicate attempts + profile updates)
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

    assert.equal(guessResults.filter((r) => r.status === "OK").length, 10);
    assert.equal(guessResults.filter((r) => r.status === "ALREADY_GUESSED").length, 20);

    const players = await getRoomPlayers(roomId);
    const drawer = players.find((p) => p.id === drawerId)!;
    assert.equal(drawer.score, 10 * drawerBonusPerGuess);
    assert.equal(drawer.hasGuessed, false);

    const g1 = players.find((p) => p.id === "guesser-1")!;
    assert.equal(g1.score, scorePerGuesser);
    assert.equal(g1.teamId, "red");
    assert.equal(g1.connected, true);
    console.log("  ✅ recordCorrectGuessAtomic: 0 lost updates across 30 concurrent guess ops");

    // 6. Test concurrent handleTurnEnd claim
    const turnEndClaims = await Promise.all(
      Array.from({ length: 10 }, () => claimTurnEndAtomic(roomId, false, ROOM_TTL))
    );
    const endWinners = turnEndClaims.filter((c) => c.claimed);
    assert.equal(endWinners.length, 1);
    const winningClaim = endWinners[0];
    console.log("  ✅ claimTurnEndAtomic: 1/10 won concurrent turn-end race");

    // 7. Test stale turnEpoch protection in commitNextTurnAtomic
    if (winningClaim.claimed) {
      const staleResult = await commitNextTurnAtomic(roomId, {
        expectedTurnEpoch: winningClaim.turnEpoch + 999,
        nextStatus: "choosing",
        currentRound: 1,
        turnIndex: 1,
        currentDrawerId: guesserIds[0],
        ttlSeconds: ROOM_TTL,
      });
      assert.equal(staleResult.committed, false);

      const validResult = await commitNextTurnAtomic(roomId, {
        expectedTurnEpoch: winningClaim.turnEpoch,
        nextStatus: "choosing",
        currentRound: 1,
        turnIndex: 1,
        currentDrawerId: guesserIds[0],
        ttlSeconds: ROOM_TTL,
      });
      assert.equal(validResult.committed, true);
      console.log("  ✅ commitNextTurnAtomic: stale epoch rejected, valid epoch committed");
    }

    // 8. Test distributed ZSET timer claiming (5 parallel workers racing on 3 due jobs)
    const now = Date.now();
    await redis.zadd(zsetKey, now - 500, "turnEnd|R1|1", now - 100, "grace|R1|p1", now + 10_000, "future|R1|1");
    const claimedBatches = await Promise.all(
      Array.from({ length: 5 }, () => claimDueDeadlinesAtomic(zsetKey, now, 10))
    );
    const allClaimed = claimedBatches.flat().sort();
    assert.deepEqual(allClaimed, ["grace|R1|p1", "turnEnd|R1|1"]);
    console.log("  ✅ claimDueDeadlinesAtomic: 5 competing workers claimed due jobs exactly once");

    // 9. Test distributed Redis rate limiter
    const allowedCalls = await Promise.all(
      Array.from({ length: 8 }, () => checkRateLimitAtomic(rateKey, 5, 1, 30))
    );
    assert.equal(allowedCalls.filter(Boolean).length, 5, "Capacity=5 should allow 5 and block 3");
    console.log("  ✅ checkRateLimitAtomic: capacity=5 allowed 5/8 concurrent bursts");

    console.log("\n🎉 All Phase 1–3 atomicity, anti-cheat & scheduler tests passed!");
  } finally {
    await cleanupRoom(roomId);
    await redis.del(zsetKey, rateKey);
    redis.disconnect();
  }
}

main().catch((err) => {
  console.error("❌ Suite failed:", err);
  redis.disconnect();
  process.exit(1);
});
