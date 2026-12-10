import { z } from "zod";

const roomIdSchema = z.string().trim().min(1).max(16);
const teamIdSchema = z.enum(["red", "blue", "green", "yellow"]);

export const roomSettingsSchema = z.object({
  maxPlayers: z.number().int().min(2).max(20),
  drawTime: z.number().int().min(15).max(240),
  rounds: z.number().int().min(1).max(10),
  hints: z.number().int().min(0).max(5),
  wordCount: z.number().int().min(1).max(5),
  language: z.enum(["English", "German", "Spanish", "French", "Korean"]),
  gameMode: z.enum(["Normal", "Team", "Hidden", "Combination"]),
  teamCount: z.number().int().min(2).max(4).optional(),
  customWords: z.string().max(20000),
  customWordsOnly: z.boolean(),
});

export const joinRoomPayloadSchema = z.object({
  roomId: roomIdSchema,
  playerName: z.string().trim().max(32),
  teamId: z.string().trim().max(16).nullish(),
  language: z.enum(["English", "German", "Spanish", "French", "Korean"]).optional(),
});

export const leaveRoomPayloadSchema = z.object({
  roomId: roomIdSchema,
});

export const startGamePayloadSchema = z.object({
  roomId: roomIdSchema,
  settings: roomSettingsSchema.optional(),
});

export const updateRoomSettingsPayloadSchema = z.object({
  roomId: roomIdSchema,
  settings: roomSettingsSchema.partial(),
});

export const switchTeamPayloadSchema = z.object({
  roomId: roomIdSchema,
  teamId: teamIdSchema,
});

export const wordSelectPayloadSchema = z.object({
  roomId: roomIdSchema,
  word: z.string().trim().min(1).max(64),
});

export const drawPayloadSchema = z.object({
  roomId: roomIdSchema,
  type: z.enum(["start", "line", "clear"]),
  x: z.number().finite().min(0).max(1),
  y: z.number().finite().min(0).max(1),
  prevX: z.number().finite().min(0).max(1).optional(),
  prevY: z.number().finite().min(0).max(1).optional(),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{3,8}$/, "Invalid hex color")
    .optional(),
  size: z.number().finite().min(1).max(32).optional(),
  sentAt: z.number().finite().positive().optional(),
});

export const clearCanvasPayloadSchema = z.object({
  roomId: roomIdSchema,
});

export const guessPayloadSchema = z.object({
  roomId: roomIdSchema,
  text: z.string().trim().min(1).max(120),
});
