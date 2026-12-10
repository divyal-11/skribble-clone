import { redis } from "../lib/redis.js";
import { claimWordSelectionAtomic } from "../lib/redisScripts.js";
import { getRoom, ROOM_TTL } from "./roomService.js";
import { getRandomWords, maskWord } from "../lib/words.js";

/**
 * Generates count word options for the room and stores them in Redis (`wordOptions`)
 * so both drawer validation and auto-pick timeout use the exact offered set.
 */
export async function getWordOptionsForRoom(
  roomId: string,
  count: number = 3
): Promise<string[]> {
  const room = await getRoom(roomId);
  const wordpackKey = `room:${roomId}:wordpack`;
  const customWords = await redis.smembers(wordpackKey);
  const lang = room?.language || "English";

  let options: string[];
  if (customWords.length > 0) {
    if (room?.customWordsOnly) {
      const shuffled = [...customWords].sort(() => 0.5 - Math.random());
      options = shuffled.slice(0, count);
    } else {
      const defaultWords = getRandomWords(count, lang);
      const combined = Array.from(new Set([...customWords, ...defaultWords]));
      const shuffled = combined.sort(() => 0.5 - Math.random());
      options = shuffled.slice(0, count);
    }
  } else {
    options = getRandomWords(count, lang);
  }

  const normalized = options.map((w) => w.trim().toLowerCase()).filter(Boolean);
  const wordOptionsKey = `room:${roomId}:wordOptions`;
  const pipeline = redis.pipeline();
  pipeline.del(wordOptionsKey);
  if (normalized.length > 0) {
    pipeline.sadd(wordOptionsKey, ...normalized);
    pipeline.expire(wordOptionsKey, ROOM_TTL);
  }
  await pipeline.exec();

  return normalized;
}

/**
 * Returns previously offered word options stored in Redis (for auto-pick or drawer reconnect).
 */
export async function getSavedWordOptionsForRoom(roomId: string): Promise<string[]> {
  return redis.smembers(`room:${roomId}:wordOptions`);
}

/**
 * Validates active drawer + offered word option, and atomically transitions room 'choosing' -> 'drawing'.
 */
export async function selectWordInRoom(
  roomId: string,
  drawerId: string,
  word: string,
  roundEndsAt?: number
): Promise<{
  success: boolean;
  error?: string;
  word?: string;
  maskedWord?: string;
  roundEndsAt?: number;
  duration?: number;
  turnEpoch?: number;
}> {
  const room = await getRoom(roomId);
  if (!room) {
    return { success: false, error: "Room not found" };
  }

  const duration = Number(room.drawTime) || 80;
  const endsAt = roundEndsAt ?? Date.now() + duration * 1000;
  const cleanWord = word.trim().toLowerCase();
  const masked = maskWord(cleanWord);

  const claim = await claimWordSelectionAtomic(
    roomId,
    drawerId,
    cleanWord,
    endsAt,
    ROOM_TTL
  );

  if (claim.status !== "OK") {
    const errorMap: Record<string, string> = {
      ROOM_NOT_FOUND: "Room not found",
      NOT_DRAWER: "Only the active drawer can pick a word",
      NOT_CHOOSING: `Cannot select word in state "${claim.currentStatus || "unknown"}"`,
      INVALID_WORD: "Selected word was not among the offered options",
    };
    return { success: false, error: errorMap[claim.status] || "Word selection failed" };
  }

  return {
    success: true,
    word: cleanWord,
    maskedWord: masked,
    roundEndsAt: endsAt,
    duration,
    turnEpoch: claim.turnEpoch,
  };
}
