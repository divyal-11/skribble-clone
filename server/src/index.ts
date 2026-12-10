import express from "express";
import { createServer } from "http";
import { Server } from "socket.io";
import cors from "cors";
import dotenv from "dotenv";
import { redis } from "./lib/redis.js";
import { generateRoomCode } from "./services/roomService.js";
import {
  ClientToServerEvents,
  ServerToClientEvents,
  SocketData,
} from "./types/events.js";
import { registerRoomHandlers } from "./handlers/room/index.js";
import { registerGameHandlers } from "./handlers/game/index.js";
import { registerDrawHandlers } from "./handlers/draw/index.js";
import { registerChatHandlers } from "./handlers/chat/index.js";
import { createAdapter } from "@socket.io/redis-adapter";
import {
  startDeadlineScheduler,
  stopDeadlineScheduler,
} from "./services/schedulerService.js";
import { processScheduledDeadline } from "./services/timeServices.js";
import { checkRateLimitAtomic } from "./lib/redisScripts.js";

dotenv.config();

const CORS_ORIGIN = process.env.CLIENT_URL || "*";

const app = express();
app.use(cors({ origin: CORS_ORIGIN }));
app.use(express.json());

const httpServer = createServer(app);

const io = new Server<
  ClientToServerEvents,
  ServerToClientEvents,
  Record<string, never>,
  SocketData
>(httpServer, {
  cors: {
    origin: CORS_ORIGIN,
    methods: ["GET", "POST"],
  },
});

// Connect Redis Pub/Sub adapter for horizontal clustering
const pubClient = redis.duplicate();
const subClient = redis.duplicate();

pubClient.on("error", (err) => console.error("Redis PubClient error:", err));
subClient.on("error", (err) => console.error("Redis SubClient error:", err));

io.adapter(createAdapter(pubClient, subClient));

app.get("/health", async (_req, res) => {
  try {
    const pong = await Promise.race([
      redis.ping(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Redis ping timeout")), 1500)
      ),
    ]);
    res.json({ status: "ok", redis: pong, timestamp: new Date().toISOString() });
  } catch (err) {
    res.status(503).json({
      status: "degraded",
      error: err instanceof Error ? err.message : "Redis unavailable",
      timestamp: new Date().toISOString(),
    });
  }
});

app.get("/api/create-room", async (req, res) => {
  const clientIp =
    (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() ||
    req.socket.remoteAddress ||
    "unknown";

  try {
    const allowed = await checkRateLimitAtomic(`ratelimit:createRoom:${clientIp}`, 10, 1, 60);
    if (!allowed) {
      res.status(429).json({ error: "Too many room creation requests. Please wait." });
      return;
    }
  } catch {
    // Allow fallback if Redis check transiently errors
  }

  const roomId = generateRoomCode();
  res.json({ roomId });
});

io.on("connection", (socket) => {
  const rawAuthId = socket.handshake.auth?.playerId;
  const playerId =
    typeof rawAuthId === "string" && rawAuthId.trim().length > 0 && rawAuthId.length <= 64
      ? rawAuthId.trim()
      : socket.id;
  socket.data.playerId = playerId;

  // Join private per-player room for O(1) cross-node emits without fetchSockets()
  socket.join(`player:${playerId}`);

  console.log(`Connected: socket_id=${socket.id} | player_id=${playerId}`);

  // Register domain handlers
  registerRoomHandlers(io, socket);
  registerGameHandlers(io, socket);
  registerDrawHandlers(io, socket);
  registerChatHandlers(io, socket);
});

const PORT = process.env.PORT || 4000;

httpServer.listen(PORT, async () => {
  console.log(`Server running on port: ${PORT}`);

  try {
    const pong = await redis.ping();
    console.log(`Redis is ready and responding: ${pong}`);
    startDeadlineScheduler((jobKey) => processScheduledDeadline(io, jobKey), 500);
  } catch {
    console.error("Failed to connect to redis");
  }
});

let shuttingDown = false;
async function gracefulShutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n🛑 Received ${signal}. Shutting down gracefully...`);

  stopDeadlineScheduler();

  await new Promise<void>((resolve) => {
    io.close(() => resolve());
    setTimeout(resolve, 3000);
  });

  await Promise.allSettled([redis.quit(), pubClient.quit(), subClient.quit()]);
  httpServer.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 2000);
}

process.on("SIGINT", () => void gracefulShutdown("SIGINT"));
process.on("SIGTERM", () => void gracefulShutdown("SIGTERM"));
