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
 * - "handoff": the controller can give control to a teammate who has not
 *   asked for it (`give_control`).
 * - "lock": any member can lock the room against new names
 *   (`set_room_lock`, `room_state.locked`, error code `room_locked`).
 * - "idle": control passes by itself from a controller who stays idle while
 *   a teammate is asking for it (`control_countdown`). Listed only while the
 *   server has this hand-over turned on.
 * - "roles": a seat can be a coach's, which watches, never holds control
 *   and does not take one of the team's seats (`join_room.role`,
 *   `session.role`, `MemberState.role`).
 * - "presence": the others see the controller's cursor (`update_cursor`,
 *   `cursor_updated`), and any member can point at lines for everyone
 *   (`point`, `pointed`).
 * - "runs": room updates list runs as summaries (`room_state.runs`) instead
 *   of full records; a run's output and input come from
 *   `GET /rooms/:roomId/runs/:runId`.
 * - "restore": the server accepts `restore_run_file`.
 * - "review": the server answers `GET /rooms/:roomId/review` (`RoomReview`).
 *
 * `GET /health` lists the same features as `caps`, so a client can find out
 * before joining, for example whether to offer joining as a coach.
 */
export type Capability =
  | "handoff"
  | "lock"
  | "idle"
  | "roles"
  | "presence"
  | "runs"
  | "restore"
  | "review";

/**
 * A seat's role, when it is not a team member's. A coach watches: never
 * holds control, cannot ask for it, and has its own seats outside the team's.
 */
export type MemberRole = "coach";

// ---------------------------------------------------------------------------
// Presence: the controller's cursor, and pointing at lines
// ---------------------------------------------------------------------------

/**
 * A place in a file: a zero-based line, and a column counted in UTF-16 code
 * units from the start of that line (what VS Code reports, and Monaco's
 * column minus one).
 */
export type TextPosition = {
  line: number;
  ch: number;
};

/** One selection. `head` is where the caret is; equal to `anchor` when nothing is selected. */
export type CursorSelection = {
  anchor: TextPosition;
  head: TextPosition;
};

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
  /**
   * The role of a new seat. A seat keeps its role for good: a returning
   * member gets their own whatever this says. Send only to a server that
   * lists "roles" (in `GET /health`): older servers ignore it and would give
   * a team member's seat.
   */
  role?: MemberRole;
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

/**
 * The controller hands control to a connected teammate without waiting for a
 * request. Send only when the server listed "handoff".
 */
export type GiveControlMessage = {
  type: "give_control";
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
  /**
   * Whether the new file becomes the room's active file, which everyone's
   * editor follows. Defaults to true; uploads send false, so the room does
   * not jump to each uploaded file. Servers from before this field ignore
   * it and activate the file, which is harmless, so it needs no capability.
   */
  activate?: boolean;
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
 * Lock or unlock the room. While it is locked, only members who already
 * have a seat (and its token) can join. Any member may send it. Send only
 * when the server listed "lock".
 */
export type SetRoomLockMessage = {
  type: "set_room_lock";
  locked: boolean;
};

/**
 * Where the controller's cursor is (capability "presence"). Only the member
 * holding control may send it; anyone else's is dropped without a reply. The
 * controller sends it after the edits it refers to, so the others always have
 * that text first.
 */
export type UpdateCursorMessage = {
  type: "update_cursor";
  path: string;
  /** The primary selection first; at most 8. Empty: no cursor to show. */
  selections: CursorSelection[];
};

/**
 * Point at whole lines for everyone for a few seconds (capability
 * "presence"). Any member may send it. Nothing is saved, and it is not sent
 * back: the sender shows its own pointer.
 */
export type PointMessage = {
  type: "point";
  path: string;
  /** Zero-based and inclusive. */
  startLine: number;
  endLine: number;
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
  | GiveControlMessage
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
  | SetRoomLockMessage
  | UpdateCursorMessage
  | PointMessage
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

/**
 * Clients must expect types they do not know: servers add new ones (for
 * example "handed_over", control given without a request, and
 * "idle_transferred", control that passed from an idle controller to the
 * teammate who asked for it).
 */
export type ControlEventType =
  | "assigned"
  | "requested"
  | "approved"
  | "rejected"
  | "auto_transferred"
  | "handed_over"
  | "idle_transferred";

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
  /** Set for a coach's seat. Older servers send none. */
  role?: MemberRole;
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
  /** This seat's role, when it is not a team member's. */
  role?: MemberRole;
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
   * Whether new names are refused. Members who have a seat can always come
   * back. Older servers send none.
   */
  locked?: boolean;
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

/**
 * The controller's cursor moved (capability "presence"). Sent to the other
 * members, and to a member who joins later right after their first
 * `room_state`. Empty `selections` means the cursor is gone, for example
 * because control moved to someone else.
 */
export type CursorUpdatedMessage = {
  type: "cursor_updated";
  userName: string;
  path: string;
  selections: CursorSelection[];
};

/**
 * A member points at lines (capability "presence"). Sent to the other
 * members; show it for `ttlMs` milliseconds, then let it fade.
 */
export type PointedMessage = {
  type: "pointed";
  userName: string;
  path: string;
  /** Zero-based and inclusive, `startLine <= endLine`. */
  startLine: number;
  endLine: number;
  ttlMs: number;
};

export type ErrorCode =
  | "invalid_message"
  | "not_joined"
  | "already_joined"
  | "room_not_found"
  | "room_full"
  /**
   * A new name tried to join a locked room. Only for clients that announced
   * "lock"; others get "room_full" with the same message.
   */
  | "room_locked"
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

/**
 * When control passes to the teammate who asked for it, unless the
 * controller does something first. Only for connections that announced
 * "idle". Sent when a request starts the countdown, at most once a second
 * while the controller's activity moves the deadline, and with both fields
 * null once no countdown is running: nobody is asking any more, control has
 * moved, or a program is running (which counts as activity).
 */
export type ControlCountdownMessage = {
  type: "control_countdown";
  /** Who gets control at the deadline. */
  requester: string | null;
  /** Server time, ISO 8601: correct it with the offset from `room_state.serverTime`. */
  deadline: string | null;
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
  | RunResultMessage
  | ControlCountdownMessage
  | CursorUpdatedMessage
  | PointedMessage;
