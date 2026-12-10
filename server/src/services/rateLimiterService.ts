import { checkRateLimitAtomic } from "../lib/redisScripts.js";

interface BucketConfig {
  capacity: number; // Maximum burst tokens
  refillRate: number; // Tokens replenished per second
}

interface BucketState {
  tokens: number;
  lastRefill: number; // Timestamp in ms
}

const LOCAL_DRAW_LIMIT: BucketConfig = {
  capacity: 500,
  refillRate: 350, // Smooth continuous strokes up to 350-500 events/sec
};

const DISTRIBUTED_LIMITS: Record<"guess" | "clearCanvas" | "joinRoom", BucketConfig> = {
  guess: { capacity: 5, refillRate: 3 }, // ~3-5 guesses/sec (stops brute-force across tabs)
  clearCanvas: { capacity: 5, refillRate: 2 }, // ~2 clears/sec
  joinRoom: { capacity: 10, refillRate: 2 }, // Prevents room join flooding
};

// playerId/socketId -> BucketState (kept in memory only for high-frequency 350Hz drawing)
const drawBuckets = new Map<string, BucketState>();

/**
 * Fast local token bucket for high-frequency drawing events (avoids 350 Redis roundtrips/sec).
 */
export function checkDrawRateLimit(key: string): boolean {
  const now = Date.now();
  let bucket = drawBuckets.get(key);

  if (!bucket) {
    drawBuckets.set(key, { tokens: LOCAL_DRAW_LIMIT.capacity - 1, lastRefill: now });
    return true;
  }

  const elapsedSec = (now - bucket.lastRefill) / 1000;
  bucket.tokens = Math.min(
    LOCAL_DRAW_LIMIT.capacity,
    bucket.tokens + elapsedSec * LOCAL_DRAW_LIMIT.refillRate
  );
  bucket.lastRefill = now;

  if (bucket.tokens >= 1) {
    bucket.tokens -= 1;
    return true;
  }

  return false;
}

/**
 * Distributed Redis-backed token bucket keyed by playerId so reconnecting or opening
 * additional browser tabs cannot reset security-sensitive rate limits.
 */
export async function checkRateLimit(
  playerId: string,
  event: "guess" | "clearCanvas" | "joinRoom"
): Promise<boolean> {
  const config = DISTRIBUTED_LIMITS[event];
  return checkRateLimitAtomic(
    `ratelimit:${event}:${playerId}`,
    config.capacity,
    config.refillRate,
    60
  );
}

/**
 * Cleans up local draw bucket memory when a socket/player disconnects
 */
export function cleanupSocketRateLimits(key: string): void {
  drawBuckets.delete(key);
}
