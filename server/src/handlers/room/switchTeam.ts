import { Server, Socket } from "socket.io";
import {
  ClientToServerEvents,
  ServerToClientEvents,
  SocketData,
  TeamId,
} from "../../types/events.js";
import { setPlayerTeam } from "../../services/teamService.js";
import { getRoom } from "../../services/roomService.js";
import { switchTeamPayloadSchema } from "../../lib/schemas.js";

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

export function handleSwitchTeam(io: AppServer, socket: AppSocket) {
  const playerId = socket.data.playerId;

  socket.on("switchTeam", async (rawPayload) => {
    const parsed = switchTeamPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) return;

    const cleanRoomId = parsed.data.roomId.toUpperCase();
    const teamId = parsed.data.teamId;
    const room = await getRoom(cleanRoomId);

    // Only allow switching teams while in lobby
    if (!room || room.status !== "waiting") return;

    const updated = await setPlayerTeam(cleanRoomId, playerId, teamId);
    if (updated) {
      io.to(cleanRoomId).emit("teamUpdated", { playerId, teamId });
      console.log(`🚩 Player ${playerId} joined team ${teamId} in ${cleanRoomId}`);
    }
  });
}
