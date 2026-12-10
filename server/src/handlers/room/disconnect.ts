import { Server, Socket } from "socket.io";
import {
  ClientToServerEvents,
  ServerToClientEvents,
  SocketData,
} from "../../types/events.js";
import {
  getRoomPlayers,
  removePlayerFromRoom,
  setPlayerConnectionStatus,
} from "../../services/playerService.js";
import { getRoom } from "../../services/roomService.js";
import { cleanupSocketRateLimits } from "../../services/rateLimiterService.js";
import { pauseRoomDueToInsufficientPlayers } from "../../services/timeServices.js";
import { cancelDeadlines, scheduleDeadline } from "../../services/schedulerService.js";
import { redis } from "../../lib/redis.js";

type AppServer = Server<
  ClientToServerEvents,
  ServerToClientEvents,
  Record<string, never>,
  SocketData
>;
type AppSocket = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  Record<string, never>,
  SocketData
>;

export async function cancelDisconnectGracePeriod(
  roomId: string,
  playerId: string
): Promise<void> {
  await cancelDeadlines([`grace|${roomId}|${playerId}`]);
}

export function handleDisconnect(io: AppServer, socket: AppSocket) {
  const playerId = socket.data.playerId;

  socket.on("disconnect", async (reason) => {
    cleanupSocketRateLimits(playerId);

    const currentRoomId = socket.data.roomId;
    console.log(`❌ Disconnected: socket=${socket.id} (Reason: ${reason})`);
    if (!currentRoomId) return;

    // Guard against fast browser refresh race: if player already opened a newer socket, ignore old disconnect
    const activeSocketId = await redis.hget(`room:${currentRoomId}:sockets`, playerId);
    if (activeSocketId && activeSocketId !== socket.id) {
      console.log(
        `⏭️ Ignoring stale disconnect from socket=${socket.id}; player ${playerId} already active on socket=${activeSocketId}`
      );
      return;
    }

    const room = await getRoom(currentRoomId);

    // If still in lobby ("waiting"), remove immediately
    if (!room || room.status === "waiting") {
      const { newHostId } = await removePlayerFromRoom(currentRoomId, playerId);
      socket.to(currentRoomId).emit("playerLeft", { playerId, newHostId });
      return;
    }

    // Mid-game: mark offline and schedule 20s grace period in shared Redis ZSET
    await setPlayerConnectionStatus(currentRoomId, playerId, false);

    const players = await getRoomPlayers(currentRoomId);
    const connectedPlayers = players.filter((p) => p.connected);
    if (connectedPlayers.length < 2) {
      console.log(
        `⚠️ Room ${currentRoomId} dropped below 2 connected players on disconnect of ${playerId}.`
      );
      await pauseRoomDueToInsufficientPlayers(
        io,
        currentRoomId,
        "Not enough connected players"
      );
      return;
    }

    await scheduleDeadline(`grace|${currentRoomId}|${playerId}`, Date.now() + 20_000);
    console.log(`⏱️ Scheduled 20s Redis disconnect grace period for ${playerId} in ${currentRoomId}`);
  });
}
