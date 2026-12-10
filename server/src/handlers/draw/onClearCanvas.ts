import { Socket } from "socket.io";
import {
  ClientToServerEvents,
  ServerToClientEvents,
  SocketData,
} from "../../types/events.js";
import { clearRoomStrokes } from "../../services/strokeService.js";
import { getRoom } from "../../services/roomService.js";
import { checkRateLimit } from "../../services/rateLimiterService.js";
import { clearCanvasPayloadSchema } from "../../lib/schemas.js";

type AppSocket = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  Record<string, never>,
  SocketData
>;

export function handleClearCanvas(socket: AppSocket) {
  const playerId = socket.data.playerId;

  socket.on("clearCanvas", async (rawPayload) => {
    const parsed = clearCanvasPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) return;

    // Distributed Redis rate limit keyed by playerId
    if (!(await checkRateLimit(playerId, "clearCanvas"))) {
      return;
    }

    const cleanRoomId = parsed.data.roomId.toUpperCase();

    // Only active drawer can clear canvas during 'drawing'
    const room = await getRoom(cleanRoomId);
    if (!room || room.status !== "drawing" || room.currentDrawerId !== playerId) {
      return;
    }

    await clearRoomStrokes(cleanRoomId);

    socket.to(cleanRoomId).emit("drawData", {
      type: "clear",
      x: 0,
      y: 0,
    });
  });
}
