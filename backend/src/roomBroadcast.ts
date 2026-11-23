import { WebSocket } from "ws";
import { latestRunRecords, ROOM_STATE_RUNS } from "./runDetails";
import type {
  Capability,
  ClientInfo,
  MemberState,
  Room,
  RoomStateMessage,
  ServerMessage,
} from "./types";

/**
 * Control events in a room update. The room keeps more, for the review;
 * clients show recent activity.
 */
export const ROOM_STATE_CONTROL_EVENTS = 100;

/**
 * How a room update lists the run history: full records, as every client
 * understands, or summaries for connections that announced "runs".
 */
export type RunHistoryShape = "records" | "summaries";

function runHistoryShape(client: ClientInfo): RunHistoryShape {
  return client.caps?.has("runs") ? "summaries" : "records";
}

function buildMemberStates(room: Room): MemberState[] {
  const connected = new Set(room.clients.map((client) => client.userName));
  const states: MemberState[] = room.members.map((member) => ({
    name: member.name,
    connected: connected.has(member.name),
    // A field older clients ignore, so it goes to everyone.
    ...(member.role ? { role: member.role } : {}),
  }));
  const seated = new Set(states.map((state) => state.name));

  for (const name of connected) {
    if (!seated.has(name)) {
      states.push({ name, connected: true });
    }
  }

  return states;
}

export function buildRoomStateMessage(
  roomId: string,
  room: Room,
  shape: RunHistoryShape = "records"
): RoomStateMessage {
  return {
    type: "room_state",
    roomId,
    members: room.clients.map((client) => client.userName),
    memberStates: buildMemberStates(room),
    currentController: room.currentController,
    controlRequests: room.controlRequests,
    files: room.files,
    folders: room.folders,
    activeFilePath: room.activeFilePath,
    consoleInput: room.consoleInput,
    stdinMode: room.stdinMode,
    // Outputs and inputs are most of a full history's size (up to about
    // 4 MB), so clients that can fetch them on demand get summaries.
    ...(shape === "summaries"
      ? { runHistory: [], runs: room.runHistory.slice(-ROOM_STATE_RUNS) }
      : { runHistory: latestRunRecords(roomId, room) }),
    controlTimeline: room.controlTimeline.slice(-ROOM_STATE_CONTROL_EVENTS),
    contest: room.contest,
    running: room.runInProgress === true,
    serverTime: new Date().toISOString(),
    // A field older clients ignore, so it goes to everyone.
    locked: room.locked,
    ...(room.testRun ? { testRun: room.testRun } : {}),
    ...(room.stressRun ? { stressRun: room.stressRun } : {}),
    runConfig: room.runConfig,
  };
}

export type SendOptions = {
  /** Skip this connection, usually the one the message came from. */
  except?: WebSocket;
  /** Only connections that announced this optional feature. */
  cap?: Capability;
};

/** Send one message to every connected member, or the ones `options` select. */
export function sendToRoom(
  room: Room,
  message: ServerMessage,
  options: SendOptions = {}
): void {
  const serialized = JSON.stringify(message);

  for (const client of room.clients) {
    if (client.socket === options.except) continue;
    if (options.cap !== undefined && !client.caps?.has(options.cap)) continue;

    if (client.socket.readyState === WebSocket.OPEN) {
      client.socket.send(serialized);
    }
  }
}

export function broadcastRoomStateMessage(
  roomId: string,
  room: Room
): void {
  // The state is serialised at most once per shape, and only for shapes
  // some connection needs. Only the per-connection acknowledgement differs
  // between recipients of one shape, so it is appended to the shared text.
  const shared = new Map<RunHistoryShape, string>();

  for (const client of room.clients) {
    if (client.socket.readyState !== WebSocket.OPEN) continue;

    const shape = runHistoryShape(client);
    let text = shared.get(shape);

    if (text === undefined) {
      text = JSON.stringify(buildRoomStateMessage(roomId, room, shape)).slice(0, -1);
      shared.set(shape, text);
    }

    client.socket.send(`${text},"ackSeq":${client.editSeq ?? 0}}`);
  }
}
