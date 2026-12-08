import { redis } from "./redis.js";

/**
 * Atomic Lua script: records a correct guess once per player per turn and increments
 * both guesser and drawer scores atomically via HINCRBY.
 *
 * KEYS:
 *   1 = room:{roomId}
 *   2 = room:{roomId}:players
 *   3 = room:{roomId}:scores
 *   4 = room:{roomId}:guessed
 *   5 = room:{roomId}:turnDeltas
 *
 * ARGV:
 *   1 = playerId
 *   2 = guesserScore (integer)
 *   3 = drawerBonus (integer)
 *   4 = ttlSeconds (integer)
 *
 * Returns array: [statusCode, newGuesserScore?, newDrawerScore?]
 *   statusCode in {"OK", "INVALID_STATUS", "IS_DRAWER", "PLAYER_NOT_FOUND", "ALREADY_GUESSED"}
 */
const RECORD_CORRECT_GUESS_LUA = `
local roomKey = KEYS[1]
local playersKey = KEYS[2]
local scoresKey = KEYS[3]
local guessedKey = KEYS[4]
local deltasKey = KEYS[5]

local playerId = ARGV[1]
local guesserScore = tonumber(ARGV[2]) or 0
local drawerBonus = tonumber(ARGV[3]) or 0
local ttl = tonumber(ARGV[4]) or 7200

local status = redis.call("HGET", roomKey, "status")
if status ~= "drawing" then
  return { "INVALID_STATUS" }
end

local drawerId = redis.call("HGET", roomKey, "currentDrawerId") or ""
if drawerId == playerId then
  return { "IS_DRAWER" }
end

if redis.call("HEXISTS", playersKey, playerId) == 0 then
  return { "PLAYER_NOT_FOUND" }
end

-- SADD returns 0 if the player already guessed this turn (atomic deduplication)
local added = redis.call("SADD", guessedKey, playerId)
if added == 0 then
  return { "ALREADY_GUESSED" }
end

local newGuesserScore = redis.call("HINCRBY", scoresKey, playerId, guesserScore)
redis.call("HINCRBY", deltasKey, playerId, guesserScore)

local newDrawerScore = 0
if drawerBonus > 0 and drawerId ~= "" and drawerId ~= playerId then
  newDrawerScore = redis.call("HINCRBY", scoresKey, drawerId, drawerBonus)
  redis.call("HINCRBY", deltasKey, drawerId, drawerBonus)
end

redis.call("EXPIRE", scoresKey, ttl)
redis.call("EXPIRE", guessedKey, ttl)
redis.call("EXPIRE", deltasKey, ttl)

return { "OK", tostring(newGuesserScore), tostring(newDrawerScore) }
`;

/**
 * Atomic Lua script: transitions a room from "choosing" -> "drawing" when the drawer
 * selects a word (prevents races between manual wordSelect and auto-pick timeout),
 * and resets per-turn score deltas atomically.
 *
 * KEYS: [roomKey, deltasKey]
 * ARGV: [drawerId, cleanWord, roundEndsAt, ttlSeconds]
 */
const CLAIM_WORD_SELECTION_LUA = `
local roomKey = KEYS[1]
local deltasKey = KEYS[2]
local drawerId = ARGV[1]
local cleanWord = ARGV[2]
local roundEndsAt = ARGV[3]
local ttl = tonumber(ARGV[4]) or 7200

if redis.call("EXISTS", roomKey) == 0 then
  return { "ROOM_NOT_FOUND" }
end

local currentDrawer = redis.call("HGET", roomKey, "currentDrawerId") or ""
if currentDrawer ~= drawerId then
  return { "NOT_DRAWER" }
end

local status = redis.call("HGET", roomKey, "status")
if status ~= "choosing" then
  return { "NOT_CHOOSING", status or "" }
end

redis.call("DEL", deltasKey)
redis.call("HSET", roomKey,
  "status", "drawing",
  "currentWord", cleanWord,
  "roundEndsAt", roundEndsAt
)
redis.call("EXPIRE", roomKey, ttl)

return { "OK" }
`;

/**
 * Atomic Lua script: claims the transition into "roundEnd" so only ONE caller
 * (timer expiry, all-guessed early end, or drawer disconnect) can end a turn.
 *
 * KEYS: [roomKey]
 * ARGV: [allowChoosing ("1" | "0"), ttlSeconds]
 *
 * Returns: ["CLAIMED", prevStatus, currentWord, currentDrawerId, turnEpoch]
 *       or ["NOT_CLAIMED", currentStatus]
 */
const CLAIM_TURN_END_LUA = `
local roomKey = KEYS[1]
local allowChoosing = ARGV[1]
local ttl = tonumber(ARGV[2]) or 7200

if redis.call("EXISTS", roomKey) == 0 then
  return { "NOT_CLAIMED", "" }
end

local status = redis.call("HGET", roomKey, "status") or ""
local canClaim = (status == "drawing") or (allowChoosing == "1" and status == "choosing")

if not canClaim then
  return { "NOT_CLAIMED", status }
end

local currentWord = redis.call("HGET", roomKey, "currentWord") or ""
local currentDrawerId = redis.call("HGET", roomKey, "currentDrawerId") or ""
local turnEpoch = redis.call("HGET", roomKey, "turnEpoch") or "0"

redis.call("HSET", roomKey, "status", "roundEnd")
redis.call("EXPIRE", roomKey, ttl)

return { "CLAIMED", status, currentWord, currentDrawerId, turnEpoch }
`;

/**
 * Atomic Lua script: updates a single JSON field on a player inside room:{roomId}:players
 * without clobbering concurrent updates to other profile fields.
 *
 * KEYS: [playersKey]
 * ARGV: [playerId, fieldName, encodedJsonValue, ttlSeconds]
 */
const PATCH_PLAYER_JSON_FIELD_LUA = `
local playersKey = KEYS[1]
local playerId = ARGV[1]
local fieldName = ARGV[2]
local valueJson = ARGV[3]
local ttl = tonumber(ARGV[4]) or 7200

local raw = redis.call("HGET", playersKey, playerId)
if not raw then
  return nil
end

local player = cjson.decode(raw)
player[fieldName] = cjson.decode(valueJson)
local updated = cjson.encode(player)

redis.call("HSET", playersKey, playerId, updated)
redis.call("EXPIRE", playersKey, ttl)

return updated
`;

export type GuessClaimResult =
  | { status: "OK"; newGuesserScore: number; newDrawerScore: number }
  | { status: "INVALID_STATUS" | "IS_DRAWER" | "PLAYER_NOT_FOUND" | "ALREADY_GUESSED" };

export async function recordCorrectGuessAtomic(
  roomId: string,
  playerId: string,
  guesserScore: number,
  drawerBonus: number,
  ttlSeconds: number
): Promise<GuessClaimResult> {
  const res = (await redis.eval(
    RECORD_CORRECT_GUESS_LUA,
    5,
    `room:${roomId}`,
    `room:${roomId}:players`,
    `room:${roomId}:scores`,
    `room:${roomId}:guessed`,
    `room:${roomId}:turnDeltas`,
    playerId,
    guesserScore.toString(),
    drawerBonus.toString(),
    ttlSeconds.toString()
  )) as string[];

  const status = res[0];
  if (status === "OK") {
    return {
      status: "OK",
      newGuesserScore: parseInt(res[1] || "0", 10),
      newDrawerScore: parseInt(res[2] || "0", 10),
    };
  }

  return {
    status: status as Exclude<GuessClaimResult["status"], "OK">,
  };
}

export type WordSelectionClaimResult =
  | { status: "OK" }
  | { status: "ROOM_NOT_FOUND" | "NOT_DRAWER" | "NOT_CHOOSING"; currentStatus?: string };

export async function claimWordSelectionAtomic(
  roomId: string,
  drawerId: string,
  cleanWord: string,
  roundEndsAt: number,
  ttlSeconds: number
): Promise<WordSelectionClaimResult> {
  const res = (await redis.eval(
    CLAIM_WORD_SELECTION_LUA,
    2,
    `room:${roomId}`,
    `room:${roomId}:turnDeltas`,
    drawerId,
    cleanWord,
    roundEndsAt.toString(),
    ttlSeconds.toString()
  )) as string[];

  if (res[0] === "OK") {
    return { status: "OK" };
  }
  return {
    status: res[0] as Exclude<WordSelectionClaimResult["status"], "OK">,
    currentStatus: res[1] || undefined,
  };
}

export type TurnEndClaimResult =
  | {
      claimed: true;
      prevStatus: string;
      currentWord: string;
      currentDrawerId: string;
      turnEpoch: number;
    }
  | { claimed: false; currentStatus: string };

export async function claimTurnEndAtomic(
  roomId: string,
  allowChoosing: boolean,
  ttlSeconds: number
): Promise<TurnEndClaimResult> {
  const res = (await redis.eval(
    CLAIM_TURN_END_LUA,
    1,
    `room:${roomId}`,
    allowChoosing ? "1" : "0",
    ttlSeconds.toString()
  )) as string[];

  if (res[0] === "CLAIMED") {
    return {
      claimed: true,
      prevStatus: res[1] || "drawing",
      currentWord: res[2] || "",
      currentDrawerId: res[3] || "",
      turnEpoch: parseInt(res[4] || "0", 10),
    };
  }

  return {
    claimed: false,
    currentStatus: res[1] || "",
  };
}

export async function patchPlayerFieldAtomic<T>(
  roomId: string,
  playerId: string,
  field: string,
  value: T,
  ttlSeconds: number
): Promise<string | null> {
  const result = await redis.eval(
    PATCH_PLAYER_JSON_FIELD_LUA,
    1,
    `room:${roomId}:players`,
    playerId,
    field,
    JSON.stringify(value),
    ttlSeconds.toString()
  );
  return typeof result === "string" ? result : null;
}

/**
 * Atomic Lua script: claims game start from "waiting" or "gameEnd" -> "choosing",
 * preventing double-click start/play-again races, and wipes previous match scores/deltas.
 *
 * KEYS: [roomKey, scoresKey, guessedKey, deltasKey]
 * ARGV: [hostId, totalRounds, drawTime, wordCount, hints, language, gameMode, teamCount, customWordsOnly, turnOrderJson, currentDrawerId, ttlSeconds]
 */
const CLAIM_GAME_START_LUA = `
local roomKey = KEYS[1]
local scoresKey = KEYS[2]
local guessedKey = KEYS[3]
local deltasKey = KEYS[4]

local callerId = ARGV[1]
if redis.call("EXISTS", roomKey) == 0 then
  return { "ROOM_NOT_FOUND" }
end

local actualHost = redis.call("HGET", roomKey, "hostId") or ""
if actualHost ~= callerId then
  return { "NOT_HOST" }
end

local status = redis.call("HGET", roomKey, "status") or ""
if status ~= "waiting" and status ~= "gameEnd" then
  return { "ALREADY_STARTED", status }
end

redis.call("DEL", scoresKey, guessedKey, deltasKey)

local ttl = tonumber(ARGV[12]) or 7200
redis.call("HSET", roomKey,
  "status", "choosing",
  "currentRound", "1",
  "totalRounds", ARGV[2],
  "drawTime", ARGV[3],
  "wordCount", ARGV[4],
  "hints", ARGV[5],
  "language", ARGV[6],
  "gameMode", ARGV[7],
  "teamCount", ARGV[8],
  "customWordsOnly", ARGV[9],
  "turnOrder", ARGV[10],
  "turnIndex", "0",
  "currentDrawerId", ARGV[11],
  "currentWord", ""
)
redis.call("HINCRBY", roomKey, "turnEpoch", 1)
redis.call("EXPIRE", roomKey, ttl)

return { "OK" }
`;

/**
 * Atomic Lua script: commits turn advancement (to next "choosing" turn or "gameEnd"/"waiting")
 * only if the room is still in "roundEnd" (or "choosing" when skipping an absent drawer)
 * and matches expectedTurnEpoch when provided.
 *
 * KEYS: [roomKey, guessedKey]
 * ARGV: [expectedTurnEpoch ("" to skip check), nextStatus, currentRound, turnIndex, currentDrawerId, ttlSeconds]
 */
const COMMIT_NEXT_TURN_LUA = `
local roomKey = KEYS[1]
local guessedKey = KEYS[2]

local expectedEpoch = ARGV[1]
local nextStatus = ARGV[2]
local currentRound = ARGV[3]
local turnIndex = ARGV[4]
local currentDrawerId = ARGV[5]
local ttl = tonumber(ARGV[6]) or 7200

if redis.call("EXISTS", roomKey) == 0 then
  return { "ROOM_NOT_FOUND" }
end

local status = redis.call("HGET", roomKey, "status") or ""
if status ~= "roundEnd" and status ~= "choosing" then
  return { "STALE_STATE", status }
end

if expectedEpoch ~= "" then
  local actualEpoch = redis.call("HGET", roomKey, "turnEpoch") or "0"
  if actualEpoch ~= expectedEpoch then
    return { "STALE_EPOCH", actualEpoch }
  end
end

redis.call("DEL", guessedKey)
if nextStatus == "choosing" then
  redis.call("HSET", roomKey,
    "status", "choosing",
    "currentRound", currentRound,
    "turnIndex", turnIndex,
    "currentDrawerId", currentDrawerId,
    "currentWord", ""
  )
else
  redis.call("HSET", roomKey, "status", nextStatus, "currentWord", "")
end

redis.call("HINCRBY", roomKey, "turnEpoch", 1)
redis.call("EXPIRE", roomKey, ttl)

return { "OK" }
`;

export type GameStartClaimResult =
  | { status: "OK" }
  | { status: "ROOM_NOT_FOUND" | "NOT_HOST" | "ALREADY_STARTED"; currentStatus?: string };

export async function claimGameStartAtomic(
  roomId: string,
  params: {
    hostId: string;
    totalRounds: number;
    drawTime: number;
    wordCount: number;
    hints: number;
    language: string;
    gameMode: string;
    teamCount: number;
    customWordsOnly: boolean;
    turnOrder: string[];
    currentDrawerId: string;
    ttlSeconds: number;
  }
): Promise<GameStartClaimResult> {
  const res = (await redis.eval(
    CLAIM_GAME_START_LUA,
    4,
    `room:${roomId}`,
    `room:${roomId}:scores`,
    `room:${roomId}:guessed`,
    `room:${roomId}:turnDeltas`,
    params.hostId,
    params.totalRounds.toString(),
    params.drawTime.toString(),
    params.wordCount.toString(),
    params.hints.toString(),
    params.language,
    params.gameMode,
    params.teamCount.toString(),
    params.customWordsOnly ? "true" : "false",
    JSON.stringify(params.turnOrder),
    params.currentDrawerId,
    params.ttlSeconds.toString()
  )) as string[];

  if (res[0] === "OK") {
    return { status: "OK" };
  }
  return {
    status: res[0] as Exclude<GameStartClaimResult["status"], "OK">,
    currentStatus: res[1] || undefined,
  };
}

export async function commitNextTurnAtomic(
  roomId: string,
  params: {
    expectedTurnEpoch?: number;
    nextStatus: "choosing" | "gameEnd" | "waiting";
    currentRound?: number;
    turnIndex?: number;
    currentDrawerId?: string;
    ttlSeconds: number;
  }
): Promise<boolean> {
  const res = (await redis.eval(
    COMMIT_NEXT_TURN_LUA,
    2,
    `room:${roomId}`,
    `room:${roomId}:guessed`,
    params.expectedTurnEpoch !== undefined ? params.expectedTurnEpoch.toString() : "",
    params.nextStatus,
    (params.currentRound ?? 1).toString(),
    (params.turnIndex ?? 0).toString(),
    params.currentDrawerId ?? "",
    params.ttlSeconds.toString()
  )) as string[];

  return res[0] === "OK";
}
