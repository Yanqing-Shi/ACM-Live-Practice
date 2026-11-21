import type { WebSocket } from "ws";
import type {
  Capability,
  ContestState,
  ControlEvent,
  FileItem,
  RunSource,
  RunSummary,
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

/**
 * What a run printed and read, and the file it ran: one line of the room's
 * run details file (`rooms/<code>.runs.jsonl`).
 */
export type StoredRunDetails = {
  id: string;
  output: string;
  stdout: string;
  stderr: string;
  stdinContent: string;
  /** Missing for runs recorded before sources were kept. */
  source?: RunSource;
};

/** Runtime only: what a loaded room holds of its runs' details. */
export type RunDetailsMemory = {
  /** Not in the details file yet; written with the room's next save. */
  unsaved: StoredRunDetails[];
  /**
   * The file holds only runs that are gone (a snapshot replaced them), so
   * the next save writes it anew instead of adding to it.
   */
  replaceFile: boolean;
  /** Details read or written lately, the least recently used first. */
  recent: Map<string, StoredRunDetails>;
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
  /**
   * The room's runs, oldest first, up to 500. Their output, input and
   * source are kept apart, in the run details file (see runDetails.ts).
   */
  runHistory: RunSummary[];
  /** Who held control and when, oldest first; the latest 1,000 events. */
  controlTimeline: ControlEvent[];
  contest: ContestState;
  /** Runtime only: true while a run for this room is queued or executing. */
  runInProgress?: boolean;
  /** Runtime only: run details not saved yet, and recently read ones. */
  runDetails?: RunDetailsMemory;
};
