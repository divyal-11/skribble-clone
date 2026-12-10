import { redis } from "../lib/redis.js";
import { joinPlayerAtomic, patchPlayerFieldAtomic } from "../lib/redisScripts.js";
import { Player } from "../types/events.js";
import { getRoom, RoomMeta, ROOM_TTL } from "./roomService.js";

/**
 * Fetches all room players and hydrates atomic scores and guessed status
 * from dedicated Redis keys (scores Hash + guessed Set) in a single pipeline.
 */
export async function getRoomPlayers(roomId: string): Promise<Player[]> {
  const pipeline = redis.pipeline();
  pipeline.hgetall(`room:${roomId}:players`);
  pipeline.hgetall(`room:${roomId}:scores`);
  pipeline.smembers(`room:${roomId}:guessed`);

  const results = await pipeline.exec();
  if (!results) return [];

  const playersRaw = (results[0]?.[1] as Record<string, string>) || {};
  const scoresRaw = (results[1]?.[1] as Record<string, string>) || {};
  const guessedList = (results[2]?.[1] as string[]) || [];
  const guessedSet = new Set(guessedList);

  return Object.values(playersRaw).map((raw) => {
    const p = JSON.parse(raw) as Player;
    return {
      ...p,
      score: parseInt(scoresRaw[p.id] || "0", 10),
      hasGuessed: guessedSet.has(p.id),
    };
  });
}

export async function addPlayerToRoom(
  roomId: string,
  player: Player,
  initialLanguage?: string
): Promise<
  | { full: true; maxPlayers: number }
  | { full: false; room: RoomMeta; players: Player[]; isReconnect: boolean }
> {
  const roomKey = `room:${roomId}`;
  const playersKey = `room:${roomId}:players`;
  const scoresKey = `room:${roomId}:scores`;
  const guessedKey = `room:${roomId}:guessed`;

  let room = await getRoom(roomId);

  if (!room) {
    const newRoom: RoomMeta = {
      hostId: player.id,
      status: "waiting",
      currentRound: 1,
      totalRounds: 3,
      drawTime: 80,
      wordCount: 3,
      hints: 2,
      customWordsOnly: false,
      language: initialLanguage || "English",
      gameMode: "Normal",
      teamCount: 2,
      maxPlayers: 8,
      turnEpoch: 0,
    };
    await redis.hset(roomKey, {
      hostId: newRoom.hostId,
      status: newRoom.status,
      currentRound: newRoom.currentRound.toString(),
      totalRounds: newRoom.totalRounds.toString(),
      drawTime: newRoom.drawTime.toString(),
      wordCount: newRoom.wordCount.toString(),
      hints: newRoom.hints.toString(),
      customWordsOnly: "false",
      language: newRoom.language || "English",
      gameMode: newRoom.gameMode || "Normal",
      teamCount: (newRoom.teamCount || 2).toString(),
      maxPlayers: (newRoom.maxPlayers || 8).toString(),
      turnEpoch: "0",
    });
    room = newRoom;
  }

  // Check if player already exists in the room (reconnection preserves profile fields)
  const existingPlayerRaw = await redis.hget(playersKey, player.id);
  let profilePlayer: Player = {
    ...player,
    score: 0,
    hasGuessed: false,
  };

  if (existingPlayerRaw) {
    const existing = JSON.parse(existingPlayerRaw) as Player;
    profilePlayer = {
      ...existing,
      connected: true,
      name: player.name || existing.name,
      teamId: player.teamId || existing.teamId,
      score: 0,
      hasGuessed: false,
    };
  }

  // The room owner/host belongs to Blue Team by default (only in Team mode)
  if (room.gameMode === "Team" && profilePlayer.id === room.hostId && !profilePlayer.teamId) {
    profilePlayer.teamId = "blue";
  }

  // Atomically enforce room.maxPlayers for brand-new joins (reconnects always allowed)
  const joinRes = await joinPlayerAtomic(
    roomId,
    player.id,
    JSON.stringify(profilePlayer),
    ROOM_TTL
  );
  if (joinRes.status === "FULL") {
    return { full: true, maxPlayers: joinRes.maxPlayers };
  }

  const ttlPipeline = redis.pipeline();
  ttlPipeline.expire(scoresKey, ROOM_TTL);
  ttlPipeline.expire(guessedKey, ROOM_TTL);
  await ttlPipeline.exec();

  const players = await getRoomPlayers(roomId);
  if (joinRes.isReconnect) {
    const reconnected = players.find((p) => p.id === player.id);
    console.log(
      `🔄 Preserved existing score (${reconnected?.score ?? 0} pts) for reconnecting player ${player.id}`
    );
  }

  return { full: false, room, players, isReconnect: joinRes.isReconnect };
}

export async function setPlayerConnectionStatus(
  roomId: string,
  playerId: string,
  connected: boolean
): Promise<Player | null> {
  const updatedJson = await patchPlayerFieldAtomic(
    roomId,
    playerId,
    "connected",
    connected,
    ROOM_TTL
  );
  if (!updatedJson) return null;

  const players = await getRoomPlayers(roomId);
  return players.find((p) => p.id === playerId) || (JSON.parse(updatedJson) as Player);
}

export async function removePlayerFromRoom(
  roomId: string,
  playerId: string
): Promise<{ remainingPlayers: Player[]; newHostId?: string }> {
  const roomKey = `room:${roomId}`;
  const playersKey = `room:${roomId}:players`;
  const scoresKey = `room:${roomId}:scores`;
  const guessedKey = `room:${roomId}:guessed`;
  const socketsKey = `room:${roomId}:sockets`;

  const delPipeline = redis.pipeline();
  delPipeline.hdel(playersKey, playerId);
  delPipeline.hdel(scoresKey, playerId);
  delPipeline.srem(guessedKey, playerId);
  delPipeline.hdel(socketsKey, playerId);
  await delPipeline.exec();

  const remainingPlayers = await getRoomPlayers(roomId);

  if (remainingPlayers.length === 0) {
    await redis.del(
      roomKey,
      playersKey,
      scoresKey,
      guessedKey,
      socketsKey,
      `room:${roomId}:turnDeltas`,
      `room:${roomId}:strokes`,
      `room:${roomId}:wordpack`,
      `room:${roomId}:wordOptions`,
      `room:${roomId}:revealed`
    );
    return { remainingPlayers: [] };
  }

  const room = await getRoom(roomId);
  let newHostId: string | undefined;

  if (room && room.hostId === playerId && remainingPlayers.length > 0) {
    newHostId = remainingPlayers[0].id;
    await redis.hset(roomKey, "hostId", newHostId);
  }

  return { remainingPlayers, newHostId };
}

/**
 * Atomically increments a player's score via HINCRBY and marks them as guessed via SADD.
 */
export async function updatePlayerScore(
  roomId: string,
  playerId: string,
  addedScore: number
): Promise<{ players: Player[]; updatedScores: Record<string, number> }> {
  const scoresKey = `room:${roomId}:scores`;
  const guessedKey = `room:${roomId}:guessed`;

  const pipeline = redis.pipeline();
  pipeline.hincrby(scoresKey, playerId, addedScore);
  pipeline.sadd(guessedKey, playerId);
  pipeline.expire(scoresKey, ROOM_TTL);
  pipeline.expire(guessedKey, ROOM_TTL);
  await pipeline.exec();

  const players = await getRoomPlayers(roomId);
  const updatedScores: Record<string, number> = {};
  players.forEach((p) => {
    updatedScores[p.id] = p.score;
  });

  return { players, updatedScores };
}

/**
 * Atomically resets guessed flags for all players in the room for a new turn.
 */
export async function resetPlayerGuessed(roomId: string): Promise<Player[]> {
  await redis.del(`room:${roomId}:guessed`);
  return getRoomPlayers(roomId);
}

/**
 * Atomically resets all player scores, guessed flags, and turn deltas for a new match.
 */
export async function resetAllPlayerScores(roomId: string): Promise<Player[]> {
  await redis.del(
    `room:${roomId}:scores`,
    `room:${roomId}:guessed`,
    `room:${roomId}:turnDeltas`
  );
  await redis.expire(`room:${roomId}:players`, ROOM_TTL);
  return getRoomPlayers(roomId);
}
