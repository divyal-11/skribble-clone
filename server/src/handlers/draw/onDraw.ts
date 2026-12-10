import { Socket } from "socket.io";
import {
  ClientToServerEvents,
  ServerToClientEvents,
  SocketData,
  DrawStroke,
} from "../../types/events.js";
import { addStrokeToRoom } from "../../services/strokeService.js";
import { checkDrawRateLimit } from "../../services/rateLimiterService.js";
import { drawPayloadSchema } from "../../lib/schemas.js";

type AppSocket = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  Record<string, never>,
  SocketData
>;

export function handleDraw(socket: AppSocket) {
  const playerId = socket.data.playerId;

  socket.on("draw", async (rawPayload) => {
    // Drop flood events silently using per-playerId token bucket
    if (!checkDrawRateLimit(playerId)) {
      return;
    }

    const parsed = drawPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return;
    }

    const { roomId, type, x, y, prevX, prevY, color, size, sentAt } = parsed.data;
    const cleanRoomId = roomId.toUpperCase();
    const stroke: DrawStroke = { type, x, y, prevX, prevY, color, size };

    // Single atomic Redis Lua check (status == "drawing" && currentDrawerId == playerId && LLEN < 5000) + RPUSH + EXPIRE
    const appendStatus = await addStrokeToRoom(cleanRoomId, playerId, stroke);
    if (appendStatus !== "OK") {
      return;
    }

    // Preserve sentAt when present (used by loadTest benchmark) without polluting Redis stroke history
    const outboundStroke = sentAt !== undefined ? { ...stroke, sentAt } : stroke;
    socket.to(cleanRoomId).emit("drawData", outboundStroke as DrawStroke);
  });
}
