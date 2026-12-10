import { Socket } from "socket.io";
import {
  ClientToServerEvents,
  ServerToClientEvents,
  SocketData,
  Player,
  TeamId,
} from "../../types/events.js";
import { addPlayerToRoom } from "../../services/playerService.js";
import { getRoomStrokes } from "../../services/strokeService.js";
import { getSavedWordOptionsForRoom } from "../../services/wordService.js";
import { maskWord } from "../../lib/words.js";
import { cancelDisconnectGracePeriod } from "./disconnect.js";
import { ROOM_TTL } from "../../services/roomService.js";
import { redis } from "../../lib/redis.js";
import { checkRateLimit } from "../../services/rateLimiterService.js";
import { joinRoomPayloadSchema } from "../../lib/schemas.js";

type AppSocket = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  Record<string, never>,
  SocketData
>;

const VALID_TEAMS: TeamId[] = ["red", "blue", "green", "yellow"];

export function handleJoinRoom(socket: AppSocket) {
  const playerId = socket.data.playerId;

  socket.on("joinRoom", async (rawPayload) => {
    const parsed = joinRoomPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      socket.emit("joinError", { message: "Invalid room join payload" });
      return;
    }

    if (!(await checkRateLimit(playerId, "joinRoom"))) {
      socket.emit("joinError", { message: "Too many join requests. Please wait a moment." });
      return;
    }

    const cleanRoomId = parsed.data.roomId.toUpperCase();
    const cleanPlayerName = parsed.data.playerName || "Anonymous";
    const { teamId, language } = parsed.data;

    // 1. Cancel any disconnect grace period across ALL nodes via Redis ZREM
    await cancelDisconnectGracePeriod(cleanRoomId, playerId);

    const cleanTeamId =
      teamId && VALID_TEAMS.includes(teamId.toLowerCase() as TeamId)
        ? (teamId.toLowerCase() as TeamId)
        : undefined;

    const player: Player = {
      id: playerId,
      name: cleanPlayerName,
      score: 0,
      hasGuessed: false,
      connected: true,
      teamId: cleanTeamId,
    };

    const joinOutcome = await addPlayerToRoom(cleanRoomId, player, language);
    if (joinOutcome.full) {
      socket.emit("joinError", {
        message: `Room is full (max ${joinOutcome.maxPlayers} players)`,
      });
      return;
    }

    const { room, players, isReconnect } = joinOutcome;

    // Track active socket.id per player in Redis to guard against stale disconnect races
    await redis.hset(`room:${cleanRoomId}:sockets`, playerId, socket.id);
    await redis.expire(`room:${cleanRoomId}:sockets`, ROOM_TTL);

    socket.join(cleanRoomId);
    socket.data.roomId = cleanRoomId;

    console.log(`👤 ${player.name} (${player.id}) joined room ${cleanRoomId}`);

    const revealedRaw = await redis.smembers(`room:${cleanRoomId}:revealed`);
    const revealedIndices = revealedRaw
      .map((v) => parseInt(v, 10))
      .filter((n) => !Number.isNaN(n));
    const masked = room.currentWord ? maskWord(room.currentWord, revealedIndices) : undefined;
    const isDrawer = room.currentDrawerId === playerId;
    const roundEndsAt = room.roundEndsAt;

    // 2. Send complete room snapshot with settings
    socket.emit("joinedRoom", {
      roomId: cleanRoomId,
      players,
      status: room.status,
      hostId: room.hostId,
      settings: {
        maxPlayers: room.maxPlayers || 8,
        drawTime: room.drawTime || 80,
        rounds: room.totalRounds || 3,
        hints: room.hints || 2,
        wordCount: room.wordCount || 3,
        language: room.language || "English",
        gameMode: room.gameMode || "Normal",
        teamCount: room.teamCount || 2,
        customWords: "",
        customWordsOnly: room.customWordsOnly || false,
      },
      currentDrawerId: room.currentDrawerId,
      maskedWord: masked,
      word: isDrawer ? room.currentWord : undefined,
    });

    // 3. Restore state if reconnecting mid-choosing or mid-drawing (reads authoritative Redis state)
    if (room.status === "choosing" && room.currentDrawerId) {
      const drawer = players.find((p) => p.id === room.currentDrawerId);
      if (drawer) {
        socket.emit("choosingWord", {
          drawerId: drawer.id,
          drawerName: drawer.name,
        });
      }
      if (isDrawer) {
        const options = await getSavedWordOptionsForRoom(cleanRoomId);
        if (options.length > 0) {
          socket.emit("chooseWord", { options });
        }
      }
    } else if (room.status === "drawing" && roundEndsAt && roundEndsAt > Date.now()) {
      socket.emit("wordChosen", {
        maskedWord: masked || "",
        drawerId: room.currentDrawerId || "",
        word: isDrawer ? room.currentWord : undefined,
        roundEndsAt,
        duration: Math.max(1, Math.round((roundEndsAt - Date.now()) / 1000)),
      });
    }

    // 4. Replay existing strokes to the joining/reconnecting player
    const strokes = await getRoomStrokes(cleanRoomId);
    if (strokes.length > 0) {
      socket.emit("canvasSync", { strokes });
    }

    // Only notify room if brand new player
    if (!isReconnect) {
      socket.to(cleanRoomId).emit("playerJoined", { player });
    }
  });
}
