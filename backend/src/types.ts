import type { WebSocket } from "ws";
import type {
  Capability,
  ContestState,
  ControlEvent,
  FileItem,
  RunRecord,
  StdinMode,
} from "./protocol";

export * from "./protocol";

export type ClientInfo = {
  socket: WebSocket;
  userName: string;
  /** Last edit sequence number applied from this connection. */
  editSeq?: number;
  /** Optional features this connection announced and the server knows. */
  caps?: ReadonlySet<Capability>;
};

/** A seat in a room. The token itself is never stored, only its hash. */
export type RoomMember = {
  name: string;
  tokenHash: string;
  joinedAt: string;
  lastSeenAt: string;
};

export type Room = {
  clients: ClientInfo[];
  members: RoomMember[];
  currentController: string | null;
  controlRequests: string[];
  files: FileItem[];
  folders: string[];
  activeFilePath: string;
  consoleInput: string;
  stdinMode: StdinMode;
  runHistory: RunRecord[];
  /** Who held control and when, oldest first; the latest 1,000 events. */
  controlTimeline: ControlEvent[];
  contest: ContestState;
  /** Runtime only: true while a run for this room is queued or executing. */
  runInProgress?: boolean;
};
