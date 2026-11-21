// COPY of backend/src/protocol.ts. Do not edit here: change the backend file
// and copy it over. A test fails when the two drift apart.

// Wire protocol shared by the backend, the web app and the VS Code extension.
// This file must not import anything from Node so the web app can type-import it.

export type StdinMode = "console" | "file";

export type FileItem = {
  path: string;
  content: string;
};

// ---------------------------------------------------------------------------
// Contest clock
// ---------------------------------------------------------------------------

/**
 * A shared countdown for the room. Tasks and judging live on the external
 * judge; the room only keeps time.
 */
export type ContestState = {
  durationMinutes: number;
  startedAt: string | null;
  endedAt: string | null;
};

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

/**
 * Names of optional protocol features, so that clients and servers of
 * different versions can work together. A client lists the features it
 * understands in `join_room.caps`; the server lists the ones it supports in
 * `session.caps`. A client sends a feature's messages only when the server
 * listed it, and the server sends a feature's messages only to connections
 * that listed it. Names the other side does not know are ignored.
 *
 * Each optional feature adds its name here:
 * - "runs": room updates list runs as summaries (`room_state.runs`) instead
 *   of full records; a run's output and input come from
 *   `GET /rooms/:roomId/runs/:runId`.
 * - "restore": the server accepts `restore_run_file`.
 * - "review": the server answers `GET /rooms/:roomId/review` (`RoomReview`).
 */
export type Capability = "runs" | "restore" | "review";

/** Which program is connecting, for the server's log. */
export type ClientDescription = {
  /** For example "web" or "vscode". */
  app: string;
  version: string;
};

// ---------------------------------------------------------------------------
// Client -> server
// ---------------------------------------------------------------------------

export type JoinRoomMessage = {
  type: "join_room";
  roomId: string;
  userName: string;
  /** Token from an earlier `session` message; required to reuse a name. */
  sessionToken?: string;
  /** Optional features this client understands. Older clients send none. */
  caps?: Capability[];
  /** Older clients send none. */
  client?: ClientDescription;
};

export type LeaveRoomMessage = {
  type: "leave_room";
};

export type RequestControlMessage = {
  type: "request_control";
};

export type ApproveControlMessage = {
  type: "approve_control";
  targetUserName: string;
};

export type RejectControlMessage = {
  type: "reject_control";
  targetUserName: string;
};

export type UpdateFileMessage = {
  type: "update_file";
  /** Defaults to the room's active file when omitted (legacy clients). */
  path?: string;
  content: string;
  /**
   * Counter chosen by the sender, increasing with every edit it sends on this
   * connection. The server reports the last one it applied as `ackSeq`.
   */
  seq?: number;
};

export type SwitchFileMessage = {
  type: "switch_file";
  path: string;
};

export type CreateFileMessage = {
  type: "create_file";
  path: string;
  content?: string;
};

export type CreateFolderMessage = {
  type: "create_folder";
  path: string;
};

export type RenameItemMessage = {
  type: "rename_item";
  itemType: "file" | "folder";
  oldPath: string;
  newPath: string;
};

export type DeleteItemMessage = {
  type: "delete_item";
  itemType: "file" | "folder";
  path: string;
};

export type RunCodeMessage = {
  type: "run_code";
  stdinMode?: StdinMode;
  consoleInput?: string;
  activeFilePath?: string;
  activeFileContent?: string;
};

export type UpdateConsoleInputMessage = {
  type: "update_console_input";
  consoleInput: string;
  /** Shares one counter with `update_file.seq`. */
  seq?: number;
};

export type UpdateStdinModeMessage = {
  type: "update_stdin_mode";
  stdinMode: StdinMode;
};

export type ContestConfigureMessage = {
  type: "contest_configure";
  /** Any whole number of minutes from 1 up to 30 days. */
  durationMinutes: number;
};

export type ContestStartMessage = {
  type: "contest_start";
};

export type ContestEndMessage = {
  type: "contest_end";
};

export type ContestResetMessage = {
  type: "contest_reset";
};

/**
 * Put a run's file back as it was when the run started, creating it again
 * if it was deleted. Only sent when the server listed "restore".
 */
export type RestoreRunFileMessage = {
  type: "restore_run_file";
  runId: string;
  /** Write it next to the file under a new name instead of over it. */
  asCopy?: boolean;
};

export type ClientMessage =
  | JoinRoomMessage
  | LeaveRoomMessage
  | RequestControlMessage
  | ApproveControlMessage
  | RejectControlMessage
  | UpdateFileMessage
  | SwitchFileMessage
  | RunCodeMessage
  | CreateFileMessage
  | CreateFolderMessage
  | RenameItemMessage
  | DeleteItemMessage
  | UpdateConsoleInputMessage
  | UpdateStdinModeMessage
  | ContestConfigureMessage
  | ContestStartMessage
  | ContestEndMessage
  | ContestResetMessage
  | RestoreRunFileMessage;

// ---------------------------------------------------------------------------
// Server -> client
// ---------------------------------------------------------------------------

export type RunStatus =
  | "queued"
  | "running"
  | "ok"
  | "compile_error"
  | "runtime_error"
  | "time_limit"
  | "memory_limit"
  | "output_limit"
  | "rejected"
  | "system_error";

export type RunRecord = {
  id: string;
  runner: string;
  filePath: string;
  language: string;
  startedAt: string;
  finishedAt: string;
  output: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  stdinMode: StdinMode;
  stdinContent: string;
  status?: RunStatus;
  cpuTimeMs?: number;
  wallTimeMs?: number;
  memoryKb?: number;
  outputTruncated?: boolean;
};

/**
 * A run record without the program's output and input, as `room_state.runs`
 * lists it. The full record comes from `GET /rooms/:roomId/runs/:runId`
 * (member token required) and never changes once the run has finished.
 */
export type RunSummary = Omit<
  RunRecord,
  "output" | "stdout" | "stderr" | "stdinContent" | "status"
> & {
  /** Always set, also for runs recorded before verdicts existed. */
  status: RunStatus;
};

/** The file a run executed, as it was when the run started. */
export type RunSource = {
  path: string;
  content: string;
};

/** One run in full, as `GET /rooms/:roomId/runs/:runId` returns it. */
export type RunDetails = RunRecord & {
  /** Missing for runs recorded before sources were kept. */
  source?: RunSource;
};

export type ControlEventType =
  | "assigned"
  | "requested"
  | "approved"
  | "rejected"
  | "auto_transferred";

export type ControlEvent = {
  id: string;
  type: ControlEventType;
  createdAt: string;
  actor: string;
  targetUserName?: string;
  previousController?: string | null;
  nextController?: string | null;
  note?: string;
};

export type MemberState = {
  name: string;
  connected: boolean;
};

// ---------------------------------------------------------------------------
// Review (GET /rooms/:roomId/review, member token required)
// ---------------------------------------------------------------------------

/** A stretch of time during which one member held control. */
export type KeyboardInterval = {
  start: string;
  end: string;
};

export type MemberKeyboardTime = {
  name: string;
  /** Time holding control inside the review's window, in milliseconds. */
  keyboardMs: number;
  intervals: KeyboardInterval[];
};

/** Who had the keyboard and for how long, and the runs over time. */
export type RoomReview = {
  generatedAt: string;
  /**
   * The span covered: the contest once it has started, otherwise everything
   * on record. Null when there is nothing to review yet.
   */
  window: { start: string; end: string; contest: boolean } | null;
  /** Every seat, most keyboard time first. */
  members: MemberKeyboardTime[];
  /** Runs started inside the window, oldest first. */
  runs: RunSummary[];
};

/** Sent once after a successful join. The client keeps the token to rejoin. */
export type SessionMessage = {
  type: "session";
  roomId: string;
  userName: string;
  sessionToken: string;
  /** Optional features this server supports. Older servers send none. */
  caps?: Capability[];
};

export type RoomStateMessage = {
  type: "room_state";
  roomId: string;
  /** Names of members that are connected right now. */
  members: string[];
  /** Every seat in the room, including members that are offline. */
  memberStates: MemberState[];
  currentController: string | null;
  controlRequests: string[];
  files: FileItem[];
  folders: string[];
  activeFilePath: string;
  consoleInput: string;
  stdinMode: StdinMode;
  /**
   * The latest 50 runs as full records, oldest first. Empty for connections
   * that announced "runs": they get `runs` instead.
   */
  runHistory: RunRecord[];
  /**
   * The latest 50 runs, oldest first, without output and input. Sent only
   * to connections that announced "runs". The room keeps more runs, which
   * the review lists (`GET /rooms/:roomId/review`); each one comes from
   * `GET /rooms/:roomId/runs/:runId`.
   */
  runs?: RunSummary[];
  controlTimeline: ControlEvent[];
  contest: ContestState;
  running: boolean;
  serverTime: string;
  /**
   * The highest edit `seq` from the receiving connection that this state
   * already includes. An editor that has sent newer edits knows the file
   * contents here are behind its own and must not replace them.
   */
  ackSeq?: number;
};

/** Sent to everyone except the editor after an `update_file`. */
export type FileUpdatedMessage = {
  type: "file_updated";
  path: string;
  content: string;
  updatedBy: string;
};

/** Sent to everyone except the editor after an `update_console_input`. */
export type ConsoleInputUpdatedMessage = {
  type: "console_input_updated";
  consoleInput: string;
  updatedBy: string;
};

export type ErrorCode =
  | "invalid_message"
  | "not_joined"
  | "already_joined"
  | "room_not_found"
  | "room_full"
  | "name_taken"
  | "rate_limited"
  | "not_controller"
  | "session_replaced"
  | "action_failed";

export type ErrorMessage = {
  type: "error";
  message: string;
  code?: ErrorCode;
};

export type RunResultMessage = {
  type: "run_result";
  output: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  runner: string;
  status?: RunStatus;
  cpuTimeMs?: number;
  wallTimeMs?: number;
  memoryKb?: number;
  outputTruncated?: boolean;
};

export type ServerMessage =
  | SessionMessage
  | RoomStateMessage
  | FileUpdatedMessage
  | ConsoleInputUpdatedMessage
  | ErrorMessage
  | RunResultMessage;
