import { Server, Socket } from "socket.io";
import {
  ClientToServerEvents,
  ServerToClientEvents,
  SocketData,
} from "../../types/events.js";
import { startGameInRoom } from "../../services/turnService.js";
import { getRoomPlayers } from "../../services/playerService.js";
import { getWordOptionsForRoom } from "../../services/wordService.js";
import { autoBalanceTeams, getTeamScores } from "../../services/teamService.js";
import { cancelTurnDeadlines, startWordChoiceTimer } from "../../services/timeServices.js";
import { getRoom } from "../../services/roomService.js";
import { startGamePayloadSchema } from "../../lib/schemas.js";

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

export function handleStartGame(io: AppServer, socket: AppSocket) {
  const playerId = socket.data.playerId;

  socket.on("startGame", async (rawPayload) => {
    const parsed = startGamePayloadSchema.safeParse(rawPayload);
    if (!parsed.success) return;

    const cleanRoomId = parsed.data.roomId.toUpperCase();
    const settings = parsed.data.settings;
    console.log(`🎮 Start Game requested for room ${cleanRoomId} by ${playerId}`);

    const previousRoom = await getRoom(cleanRoomId);
    const result = await startGameInRoom(cleanRoomId, playerId, settings);
    if (
      !result.success ||
      !result.turnOrder ||
      !result.currentDrawerId ||
      result.turnEpoch === undefined
    ) {
      console.warn(`⚠️ Cannot start game in room ${cleanRoomId}: ${result.error}`);
      return;
    }

    if (previousRoom?.turnEpoch !== undefined) {
      await cancelTurnDeadlines(cleanRoomId, previousRoom.turnEpoch);
    }

    const players = await getRoomPlayers(cleanRoomId);

    // Immediately broadcast 0 scores so UI reflects clean state for new game / Play Again
    const resetScores: Record<string, number> = {};
    players.forEach((p) => {
      resetScores[p.id] = 0;
    });
    io.to(cleanRoomId).emit("scoreUpdate", { scores: resetScores });

    const room = await getRoom(cleanRoomId);
    const isTeamMode = (settings?.gameMode || room?.gameMode) === "Team";
    const teamCount = settings?.teamCount || room?.teamCount || 2;

    if (isTeamMode) {
      const balanced = await autoBalanceTeams(cleanRoomId, teamCount);
      balanced.forEach((p) => {
        if (p.teamId) {
          io.to(cleanRoomId).emit("teamUpdated", { playerId: p.id, teamId: p.teamId });
        }
      });
      const teamScores = await getTeamScores(cleanRoomId);
      io.to(cleanRoomId).emit("teamScoresUpdate", { scores: teamScores });
    }

    const drawer = players.find((p) => p.id === result.currentDrawerId);

    io.to(cleanRoomId).emit("gameStarted", {
      turnOrder: result.turnOrder,
      totalRounds: result.totalRounds || 3,
      currentDrawerId: result.currentDrawerId,
    });

    if (drawer) {
      io.to(cleanRoomId).emit("choosingWord", {
        drawerId: drawer.id,
        drawerName: drawer.name,
      });

      const wordOptions = await getWordOptionsForRoom(
        cleanRoomId,
        result.wordCount || 3
      );

      // Schedule deadline BEFORE sending chooseWord so fast client replies cancel cleanly
      await startWordChoiceTimer(cleanRoomId, result.turnEpoch, 15);

      // O(1) targeted emit via private player:{playerId} room
      io.to(`player:${result.currentDrawerId}`).emit("chooseWord", {
        options: wordOptions,
      });
    }
  });
}
