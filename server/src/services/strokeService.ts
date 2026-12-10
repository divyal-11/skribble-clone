import { redis } from "../lib/redis.js";
import { appendStrokeAtomic } from "../lib/redisScripts.js";
import { DrawStroke } from "../types/events.js";
import { ROOM_TTL } from "./roomService.js";

export const MAX_STROKES_PER_TURN = 5000;

/**
 * Atomically verifies active drawer & 'drawing' state, caps stroke count,
 * appends the stroke JSON to Redis, and refreshes TTL in a single roundtrip.
 */
export async function addStrokeToRoom(
  roomId: string,
  playerId: string,
  stroke: DrawStroke
): Promise<"OK" | "INVALID_STATUS" | "NOT_DRAWER" | "MAX_STROKES"> {
  return appendStrokeAtomic(
    roomId,
    playerId,
    JSON.stringify(stroke),
    MAX_STROKES_PER_TURN,
    ROOM_TTL
  );
}

// Retrieve all strokes for a room (used for canvasSync on join/reconnect)
export async function getRoomStrokes(roomId: string): Promise<DrawStroke[]> {
  const strokesKey = `room:${roomId}:strokes`;
  const rawStrokes = await redis.lrange(strokesKey, 0, -1);
  if (!rawStrokes || rawStrokes.length === 0) {
    return [];
  }
  return rawStrokes.map((s) => JSON.parse(s) as DrawStroke);
}

// Clear drawing history (called when drawer clears canvas or when turn ends)
export async function clearRoomStrokes(roomId: string): Promise<void> {
  await redis.del(`room:${roomId}:strokes`);
}
