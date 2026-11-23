import type { WebSocket } from "ws";
import type { LiveOutput } from "./liveOutput";
import type {
  Capability,
  ContestState,
  ControlEvent,
  CursorSelection,
  FileItem,
  MemberRole,
  RunConfig,
  RunSource,
  RunSummary,
  StdinMode,
  StressRun,
  TestRun,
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
  /** Set for a coach's seat, from its creation on; it never changes. */
  role?: MemberRole;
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
  /**
   * New names are refused while this is set; members with a seat can still
   * come back. It clears when the last seat is released.
   */
  locked: boolean;
  /** How every run of the room is built and run (see `runConfig.ts`). */
  runConfig: RunConfig;
  /** Runtime only: true while a run for this room is queued or executing. */
  runInProgress?: boolean;
  /**
   * Runtime only: when the current controller last did something, in ms
   * since the epoch. It decides when control passes from an idle controller.
   */
  controllerActiveAt?: number;
  /**
   * Runtime only: when each pending control request was made, in ms since
   * the epoch. Kept in step with `controlRequests` by the idle hand-over.
   */
  controlRequestedAt?: Map<string, number>;
  /**
   * Runtime only: where the controller's cursor was last, for members who
   * join later. Never saved; forgotten when control moves.
   */
  controllerCursor?: SharedCursor;
  /** Runtime only: run details not saved yet, and recently read ones. */
  runDetails?: RunDetailsMemory;
  /**
   * Runtime only: stops the room's current job, set for as long as
   * `runInProgress` is. Aborted with a `StopReason` (see `runJob.ts`).
   */
  runStop?: AbortController;
  /**
   * Runtime only: the output of the room's ordinary run while it runs, set
   * for as long as that run is in progress (capability `live_output`).
   */
  liveOutput?: LiveOutput;
  /** Runtime only: the latest test run, for members who join after it. */
  testRun?: TestRun;
  /** Runtime only: the latest stress test, for members who join after it. */
  stressRun?: StressRun;
};

/** A member's cursor in one file, as `cursor_updated` carries it. */
export type SharedCursor = {
  userName: string;
  path: string;
  selections: CursorSelection[];
};
