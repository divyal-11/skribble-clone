import { Server } from "socket.io";
import {
  ClientToServerEvents,
  ServerToClientEvents,
  SocketData,
  Player,
} from "../types/events.js";
import { getRoom, ROOM_TTL } from "./roomService.js";
import { getRoomPlayers, removePlayerFromRoom } from "./playerService.js";
import { advanceTurnInRoom } from "./turnService.js";
import { clearRoomStrokes } from "./strokeService.js";
import { maskWord } from "../lib/words.js";
import {
  getSavedWordOptionsForRoom,
  getWordOptionsForRoom,
  selectWordInRoom,
} from "./wordService.js";
import { getTeamScores } from "./teamService.js";
import { redis } from "../lib/redis.js";
import { claimRoomPauseAtomic, claimTurnEndAtomic } from "../lib/redisScripts.js";
import { cancelDeadlines, scheduleDeadline } from "./schedulerService.js";

type AppServer = Server<
  ClientToServerEvents,
  ServerToClientEvents,
  Record<string, never>,
  SocketData
>;

/**
 * Returns remaining seconds on the clock for a room (always reads authoritative Redis state)
 */
export async function getRemainingTime(roomId: string): Promise<number> {
  const endsAtRaw = await redis.hget(`room:${roomId}`, "roundEndsAt");
  if (!endsAtRaw) return 0;
  return Math.max(0, Math.round((parseInt(endsAtRaw, 10) - Date.now()) / 1000));
}

/**
 * Cancels all turn-scoped deadlines for a specific room turnEpoch across all nodes.
 */
export async function cancelTurnDeadlines(roomId: string, turnEpoch: number): Promise<void> {
  await cancelDeadlines([
    `choice|${roomId}|${turnEpoch}`,
    `hint50|${roomId}|${turnEpoch}`,
    `hint75|${roomId}|${turnEpoch}`,
    `turnEnd|${roomId}|${turnEpoch}`,
    `intermission|${roomId}|${turnEpoch}`,
  ]);
}

/**
 * Schedules a distributed 15-second word choice deadline in Redis ZSET
 */
export async function startWordChoiceTimer(
  roomId: string,
  turnEpoch: number,
  durationSeconds: number = 15
): Promise<void> {
  const dueAt = Date.now() + durationSeconds * 1000;
  await scheduleDeadline(`choice|${roomId}|${turnEpoch}`, dueAt);
  console.log(`⏱️ Word choice timer scheduled in Redis ZSET (${roomId}, epoch=${turnEpoch}, ${durationSeconds}s)`);
}

/**
 * Executes server-authoritative word choice (used by both manual selection and auto-pick timeout)
 */
export async function executeWordSelection(
  io: AppServer,
  roomId: string,
  drawerId: string,
  word: string,
  isAutoPick: boolean = false
): Promise<boolean> {
  const cleanRoomId = roomId.trim().toUpperCase();
  const result = await selectWordInRoom(cleanRoomId, drawerId, word);
  if (
    !result.success ||
    !result.maskedWord ||
    !result.word ||
    !result.roundEndsAt ||
    !result.duration ||
    result.turnEpoch === undefined
  ) {
    console.warn(`⚠️ Word selection failed: ${result.error}`);
    return false;
  }

  await cancelDeadlines([`choice|${cleanRoomId}|${result.turnEpoch}`]);

  const duration = result.duration;
  const roundEndsAt = result.roundEndsAt;
  const turnEpoch = result.turnEpoch;

  // O(1) cross-node delivery via private player:{playerId} rooms (no fetchSockets scan)
  io.to(cleanRoomId).except(`player:${drawerId}`).emit("wordChosen", {
    maskedWord: result.maskedWord,
    drawerId,
    roundEndsAt,
    duration,
  });

  io.to(`player:${drawerId}`).emit("wordChosen", {
    word: result.word,
    maskedWord: result.maskedWord,
    drawerId,
    roundEndsAt,
    duration,
  });

  const players = await getRoomPlayers(cleanRoomId);
  const drawer = players.find((p) => p.id === drawerId);
  if (drawer) {
    const text = isAutoPick
      ? `${drawer.name} took too long to pick! A word was auto-selected.`
      : `${drawer.name} is drawing now!`;
    io.to(cleanRoomId).emit("chatMessage", {
      senderId: "system",
      senderName: "System",
      text,
      type: "info",
    });
  }

  // Schedule distributed turn-end + progressive hint deadlines in Redis ZSET
  const room = await getRoom(cleanRoomId);
  const hintsCount = room?.hints ?? 2;
  const now = Date.now();
  await scheduleDeadline(`turnEnd|${cleanRoomId}|${turnEpoch}`, roundEndsAt);

  if (hintsCount >= 1 && duration > 10) {
    await scheduleDeadline(
      `hint50|${cleanRoomId}|${turnEpoch}`,
      now + Math.round(duration * 0.5) * 1000
    );
  }
  if (hintsCount >= 2 && duration > 20) {
    await scheduleDeadline(
      `hint75|${cleanRoomId}|${turnEpoch}`,
      now + Math.round(duration * 0.75) * 1000
    );
  }

  console.log(
    `📢 Word choice completed in room ${cleanRoomId} (${isAutoPick ? "AUTO" : "MANUAL"}: "${result.word}", duration: ${duration}s)`
  );
  return true;
}

/**
 * Resets a game to waiting lobby when connected players drop below 2
 */
export async function pauseRoomDueToInsufficientPlayers(
  io: AppServer,
  roomId: string,
  reason: string = "Not enough players to continue"
): Promise<void> {
  const claim = await claimRoomPauseAtomic(roomId, ROOM_TTL);
  if (!claim.claimed) return;

  console.log(`⏸️ Room ${roomId} paused: ${reason}`);

  await cancelTurnDeadlines(roomId, claim.prevTurnEpoch);

  await clearRoomStrokes(roomId);
  io.to(roomId).emit("drawData", { type: "clear", x: 0, y: 0 });

  io.to(roomId).emit("roomPaused", { reason });
  io.to(roomId).emit("chatMessage", {
    senderId: "system",
    senderName: "System",
    text: `Game paused: ${reason}. Waiting for players to join...`,
    type: "system",
  });

  const room = await getRoom(roomId);
  const players = await getRoomPlayers(roomId);
  io.to(roomId).emit("joinedRoom", {
    roomId,
    players,
    status: "waiting",
    hostId: room?.hostId || players[0]?.id || "",
  });
}

/**
 * Picks a random unrevealed letter (persisted in Redis) and emits updated mask excluding drawer
 */
async function revealRandomHint(
  io: AppServer,
  roomId: string,
  expectedEpoch: number
): Promise<void> {
  const room = await getRoom(roomId);
  if (
    !room ||
    !room.currentWord ||
    room.status !== "drawing" ||
    room.turnEpoch !== expectedEpoch
  ) {
    return;
  }

  const word = room.currentWord;
  const revealedKey = `room:${roomId}:revealed`;
  const revealedRaw = await redis.smembers(revealedKey);
  const revealedIndices = revealedRaw.map((v) => parseInt(v, 10)).filter((n) => !Number.isNaN(n));

  const unrevealedIndices: number[] = [];
  for (let i = 0; i < word.length; i++) {
    const char = word[i];
    if (char !== " " && char !== "-" && !revealedIndices.includes(i)) {
      unrevealedIndices.push(i);
    }
  }

  if (unrevealedIndices.length <= 1) return; // Leave at least 1 letter to guess

  const randomIndex =
    unrevealedIndices[Math.floor(Math.random() * unrevealedIndices.length)];
  revealedIndices.push(randomIndex);

  await redis.sadd(revealedKey, randomIndex.toString());
  await redis.expire(revealedKey, ROOM_TTL);

  const maskedWord = maskWord(word, revealedIndices);
  if (room.currentDrawerId) {
    io.to(roomId).except(`player:${room.currentDrawerId}`).emit("hintRevealed", { maskedWord });
  } else {
    io.to(roomId).emit("hintRevealed", { maskedWord });
  }

  console.log(`💡 Random hint revealed in ${roomId}: "${maskedWord}"`);
}

/**
 * Ends turn early (called when all guessers find the secret word)
 */
export async function triggerTurnEndEarly(
  io: AppServer,
  roomId: string
): Promise<void> {
  console.log(`⚡ All players guessed in ${roomId}! Triggering early turn end.`);
  await handleTurnEnd(io, roomId);
}

/**
 * Advances to the next turn or ends the match after intermission
 */
async function transitionToNextTurn(
  io: AppServer,
  roomId: string,
  expectedTurnEpoch?: number
): Promise<void> {
  const nextTurn = await advanceTurnInRoom(roomId, expectedTurnEpoch);
  if (nextTurn.stale) {
    console.log(`⏭️ Ignored stale turn transition for room ${roomId}`);
    return;
  }

  if (nextTurn.gameOver) {
    const finalPlayers = await getRoomPlayers(roomId);
    const finalScores: Record<string, number> = {};
    finalPlayers.forEach((p) => {
      finalScores[p.id] = p.score;
    });
    const teamScores = await getTeamScores(roomId);

    const playersByTeam: Record<string, Player[]> = {};
    finalPlayers.forEach((p) => {
      const key = p.teamId || "unassigned";
      if (!playersByTeam[key]) playersByTeam[key] = [];
      playersByTeam[key].push(p);
    });
    for (const team of Object.keys(playersByTeam)) {
      playersByTeam[team].sort((a, b) => b.score - a.score);
    }

    io.to(roomId).emit("gameEnded", { finalScores, teamScores, playersByTeam });
    console.log(`🏆 Game ended in room ${roomId}! Final scores:`, finalScores, "Team scores:", teamScores);
    return;
  }

  const players = await getRoomPlayers(roomId);
  const nextDrawer = players.find((p) => p.id === nextTurn.currentDrawerId);

  if (nextDrawer && nextDrawer.connected && nextTurn.turnEpoch !== undefined) {
    io.to(roomId).emit("choosingWord", {
      drawerId: nextDrawer.id,
      drawerName: nextDrawer.name,
    });

    const room = await getRoom(roomId);
    const wordOptions = await getWordOptionsForRoom(roomId, room?.wordCount || 3);

    // Schedule deadline BEFORE sending chooseWord so fast client replies cancel cleanly
    await startWordChoiceTimer(roomId, nextTurn.turnEpoch, 15);

    // O(1) targeted emit via player:{drawerId} room
    io.to(`player:${nextDrawer.id}`).emit("chooseWord", { options: wordOptions });

    console.log(
      `🎨 Next turn in ${roomId}: ${nextDrawer.name} (Round ${nextTurn.currentRound}/${nextTurn.totalRounds})`
    );
  } else {
    console.warn(
      `⚠️ Next drawer ${nextTurn.currentDrawerId} unavailable in room ${roomId}. Advancing turn.`
    );
    const connected = players.filter((p) => p.connected);
    if (connected.length < 2) {
      await pauseRoomDueToInsufficientPlayers(io, roomId);
    } else {
      await transitionToNextTurn(io, roomId, nextTurn.turnEpoch);
    }
  }
}

/**
 * Atomically claims turn wrap-up (preventing double turn-end races),
 * clears strokes, broadcasts scores, and schedules 5s intermission in Redis ZSET.
 */
export async function handleTurnEnd(
  io: AppServer,
  roomId: string,
  reasonOverride?: string,
  options?: { allowChoosing?: boolean }
): Promise<void> {
  const claim = await claimTurnEndAtomic(
    roomId,
    Boolean(options?.allowChoosing),
    ROOM_TTL
  );
  if (!claim.claimed) {
    console.log(
      `⏭️ Turn end already claimed or invalid state in ${roomId} (current status: "${claim.currentStatus}")`
    );
    return;
  }

  await cancelTurnDeadlines(roomId, claim.turnEpoch);
  await redis.del(`room:${roomId}:wordOptions`, `room:${roomId}:revealed`);

  const players = await getRoomPlayers(roomId);
  const rawDeltas = await redis.hgetall(`room:${roomId}:turnDeltas`);
  const scoreDeltas: Record<string, number> = {};
  for (const [pId, val] of Object.entries(rawDeltas || {})) {
    const pts = parseInt(val, 10);
    if (pts > 0) scoreDeltas[pId] = pts;
  }

  const scores: Record<string, number> = {};
  players.forEach((p) => {
    scores[p.id] = p.score;
  });

  const revealedWord = claim.currentWord;

  const nonDrawers = players.filter((p) => p.id !== claim.currentDrawerId);
  const guessedCount = nonDrawers.filter((p) => p.hasGuessed).length;
  let reason = reasonOverride;
  if (!reason) {
    if (nonDrawers.length > 0 && guessedCount === nonDrawers.length) {
      reason = "Everyone guessed the word!";
    } else if (guessedCount === 0) {
      reason = "Nobody guessed the word!";
    } else {
      reason = "Time's up!";
    }
  }

  io.to(roomId).emit("turnEnded", {
    word: revealedWord,
    scores,
    scoreDeltas,
    reason,
  });
  console.log(`🏁 Turn ended in ${roomId}. Word was: "${revealedWord}" (${reason})`);

  if (revealedWord) {
    io.to(roomId).emit("chatMessage", {
      senderId: "system",
      senderName: "System",
      text: `The word was '${revealedWord}'`,
      type: "system",
    });
  }

  await clearRoomStrokes(roomId);
  io.to(roomId).emit("drawData", { type: "clear", x: 0, y: 0 });

  // 5s scorecard intermission scheduled in Redis ZSET
  await scheduleDeadline(`intermission|${roomId}|${claim.turnEpoch}`, Date.now() + 5000);
}

/**
 * Handles a 15-second word choice timeout popped from the distributed ZSET scheduler
 */
async function handleWordChoiceTimeout(
  io: AppServer,
  roomId: string,
  expectedEpoch: number
): Promise<void> {
  const room = await getRoom(roomId);
  if (!room || room.status !== "choosing" || room.turnEpoch !== expectedEpoch) return;

  const drawerId = room.currentDrawerId;
  if (!drawerId) return;

  const players = await getRoomPlayers(roomId);
  const drawer = players.find((p) => p.id === drawerId);

  if (!drawer || !drawer.connected) {
    console.log(
      `⏱️ Word choice timer expired, but drawer ${drawerId} is disconnected/absent. Advancing turn.`
    );
    await transitionToNextTurn(io, roomId, expectedEpoch);
    return;
  }

  const savedOptions = await getSavedWordOptionsForRoom(roomId);
  const wordOptions =
    savedOptions.length > 0
      ? savedOptions
      : await getWordOptionsForRoom(roomId, room.wordCount || 3);
  const pickedWord =
    wordOptions[Math.floor(Math.random() * wordOptions.length)] || "star";

  console.log(
    `⏱️ Word choice deadline passed in room ${roomId}. Auto-selecting "${pickedWord}" for ${drawer.name}`
  );
  await executeWordSelection(io, roomId, drawerId, pickedWord, true);
}

/**
 * Handles an expired 20-second disconnect grace timer popped from Redis ZSET
 */
async function handleGraceDeadlineExpired(
  io: AppServer,
  roomId: string,
  playerId: string
): Promise<void> {
  const players = await getRoomPlayers(roomId);
  const target = players.find((p) => p.id === playerId);
  if (!target || target.connected) {
    // Player already reconnected or already removed
    return;
  }

  console.log(`⌛ Grace period expired for ${playerId} in ${roomId}`);
  const currentRoom = await getRoom(roomId);
  const { newHostId } = await removePlayerFromRoom(roomId, playerId);
  io.to(roomId).emit("playerLeft", { playerId, newHostId });

  const currentPlayers = await getRoomPlayers(roomId);
  const currentConnected = currentPlayers.filter((p) => p.connected);

  if (currentConnected.length < 2) {
    await pauseRoomDueToInsufficientPlayers(
      io,
      roomId,
      "Not enough connected players"
    );
    return;
  }

  if (currentRoom && playerId === currentRoom.currentDrawerId) {
    if (currentRoom.status === "choosing") {
      await handleTurnEnd(io, roomId, "Drawer disconnected!", {
        allowChoosing: true,
      });
    } else if (currentRoom.status === "drawing") {
      await handleTurnEnd(io, roomId, "Drawer disconnected!");
    }
  }
}

/**
 * Central dispatcher called by the Redis ZSET scheduler whenever any deadline expires
 */
export async function processScheduledDeadline(io: AppServer, jobKey: string): Promise<void> {
  const parts = jobKey.split("|");
  const kind = parts[0];
  const roomId = parts[1];
  const arg = parts[2];

  if (!kind || !roomId || arg === undefined) return;

  switch (kind) {
    case "choice":
      await handleWordChoiceTimeout(io, roomId, parseInt(arg, 10));
      break;
    case "hint50":
    case "hint75":
      await revealRandomHint(io, roomId, parseInt(arg, 10));
      break;
    case "turnEnd": {
      const expectedEpoch = parseInt(arg, 10);
      const room = await getRoom(roomId);
      if (room && room.status === "drawing" && room.turnEpoch === expectedEpoch) {
        await handleTurnEnd(io, roomId);
      }
      break;
    }
    case "intermission":
      await transitionToNextTurn(io, roomId, parseInt(arg, 10));
      break;
    case "grace":
      await handleGraceDeadlineExpired(io, roomId, arg);
      break;
  }
}
