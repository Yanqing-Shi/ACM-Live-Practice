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
 * - `tests`: sample tests as files (`run_tests`, `test_case_result`,
 *   `room_state.testRun`).
 * - `run_config`: run settings per room (`update_run_config`,
 *   `room_state.runConfig`, `session.runOptions`).
 */
export type Capability = "tests" | "run_config";

/** Which program is connecting, for the server's log. */
export type ClientDescription = {
  /** For example "web" or "vscode". */
  app: string;
  version: string;
};

// ---------------------------------------------------------------------------
// Run settings (capability `run_config`)
// ---------------------------------------------------------------------------

export type CppStandard = "17" | "20" | "23";

/**
 * "release" compiles C and C++ with `-O2`. "debug" compiles with `-O1 -g`,
 * AddressSanitizer and UndefinedBehaviorSanitizer (and, for C++, the checked
 * standard library), so an out-of-bounds access or a signed overflow stops
 * the program with a report; such runs get more time and memory.
 */
export type BuildMode = "release" | "debug";

/**
 * "cpython" runs Python files with python3; "pypy" with PyPy, whose JIT
 * compiler is often many times faster on loops.
 */
export type PythonImpl = "cpython" | "pypy";

/**
 * How the room's code is built and run. Every run and test run uses the
 * room's settings, whichever client asked for it. The defaults are what a
 * server without run settings does. A setting added later may be missing
 * from an older server's message: read it with its default.
 */
export type RunConfig = {
  /** The `-std=c++NN` of C++ compiles. Default "17". */
  cppStandard: CppStandard;
  /** For C and C++. Default "release". */
  buildMode: BuildMode;
  /** For Python. Default "cpython". */
  pythonImpl: PythonImpl;
  /**
   * CPU time per run, in ms. Absent: the server's default
   * (`RunOptions.timeLimit.defaultMs`). A debug build gets three times as
   * much, up to the server's maximum.
   */
  timeLimitMs?: number;
};

/** The run settings this server lets a room choose. */
export type RunOptions = {
  /** The C++ standards its compiler is used with, oldest first. */
  cppStandards: CppStandard[];
  /** Whether "debug" builds work here (the sanitizer runtime is installed). Absent: no. */
  debugBuild?: boolean;
  /** Whether PyPy is installed here. Absent: no. */
  pypy?: boolean;
  /** The time limits a room may choose, in ms. Absent: only the server's own. */
  timeLimit?: { defaultMs: number; minMs: number; maxMs: number };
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

/**
 * Run the solution against every sample test next to it: each `<name>.in`
 * in its folder is a test, and `<name>.ans` there its expected output.
 * Capability `tests`.
 */
export type RunTestsMessage = {
  type: "run_tests";
  /** The solution; the room's active file switches to it first, as with `run_code`. */
  activeFilePath?: string;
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
 * Change some of the room's run settings; the others stay as they are.
 * Refused unless every value is one `session.runOptions` offers.
 * Capability `run_config`.
 */
export type UpdateRunConfigMessage = {
  type: "update_run_config";
  config: Partial<RunConfig>;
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
  | RunTestsMessage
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
  | UpdateRunConfigMessage;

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
  /**
   * True when the compile was skipped because the room's previous build of
   * the same code was reused; false when it compiled. Absent for languages
   * without a compile step and from older servers.
   */
  compileCached?: boolean;
  /** "tests" for a run of the sample tests; absent for an ordinary run. */
  kind?: "tests";
  /** For a test run, how many tests passed, such as "3/4 passed". */
  summary?: string;
  /**
   * The language and run settings the program was built and run with, as
   * the output shows them, such as "C++20, debug". Absent from older servers.
   */
  profile?: string;
  /**
   * The CPU time limit the program ran with, in ms (a debug build's is
   * higher). Absent when it did not get to run, and from older servers.
   */
  timeLimitMs?: number;
};

// ---------------------------------------------------------------------------
// Sample tests (capability `tests`)
// ---------------------------------------------------------------------------

/**
 * The outcome of one test. "accepted" and "wrong_answer" compare the output
 * with the `.ans` file; "no_answer" means the program finished normally but
 * there is no `.ans` file to compare with; "not_run" means the run ended
 * before this test, for example after a sandbox failure.
 */
export type TestVerdict =
  | "accepted"
  | "wrong_answer"
  | "no_answer"
  | "runtime_error"
  | "time_limit"
  | "memory_limit"
  | "output_limit"
  | "not_run";

/** Where the program's output first parts from the expected output. */
export type TestDifference = {
  /**
   * "different": a token differs. "missing": the output ends where the
   * answer goes on. "extra": the output goes on after the answer ends.
   */
  kind: "different" | "missing" | "extra";
  /**
   * 1-based line in the program's output: of the differing or extra token,
   * or of the last token printed when output is missing (1 if none).
   */
  line: number;
  /** The same place in the `.ans` file, as a 1-based line. */
  expectedLine: number;
  /** The answer's token there; absent for extra output. Long tokens are shortened. */
  expected?: string;
  /** The program's token there; absent when output is missing. */
  actual?: string;
};

export type TestCaseResult = {
  /** The test's name: its input file's name without `.in`, such as "1". */
  name: string;
  inputPath: string;
  /** The expected output's path, when the `.ans` file exists. */
  answerPath?: string;
  verdict: TestVerdict;
  /** Accepted only after ignoring letter case or a numeric difference up to 1e-6. */
  approximate?: boolean;
  cpuTimeMs?: number;
  wallTimeMs?: number;
  memoryKb?: number;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** Set with "wrong_answer". */
  firstDifference?: TestDifference;
};

export type TestRunState =
  | "running"
  | "finished"
  | "compile_error"
  | "system_error"
  /** The server was too busy to start it. */
  | "rejected";

/**
 * The room's latest test run, kept in memory only. Outputs here are
 * shortened (stdout to about 2 KiB, stderr to about 1 KiB) because the room
 * state is sent often; `test_case_result` carries them in full.
 */
export type TestRun = {
  id: string;
  runner: string;
  solutionPath: string;
  startedAt: string;
  finishedAt?: string;
  state: TestRunState;
  /** The compiler's output, with "compile_error". */
  compileOutput?: string;
  /** Why the run failed or was refused, with "system_error" and "rejected". */
  message?: string;
  /** Tests accepted so far. */
  passed: number;
  /** Tests this run covers. */
  total: number;
  /** Tests in the folder beyond the limit that were left out. */
  omitted?: number;
  /** As in `RunRecord`. */
  compileCached?: boolean;
  /**
   * In test order, as far as the run got; every test once it has ended
   * (tests it did not get to are "not_run").
   */
  cases: TestCaseResult[];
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

/** Sent once after a successful join. The client keeps the token to rejoin. */
export type SessionMessage = {
  type: "session";
  roomId: string;
  userName: string;
  sessionToken: string;
  /** Optional features this server supports. Older servers send none. */
  caps?: Capability[];
  /**
   * The run settings this server allows. Capability `run_config`: sent only
   * to connections that announced it.
   */
  runOptions?: RunOptions;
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
  runHistory: RunRecord[];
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
  /** The latest test run since the room was loaded. Capability `tests`. */
  testRun?: TestRun;
  /** The room's run settings. Capability `run_config`. */
  runConfig?: RunConfig;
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
  /** As in `RunRecord`. */
  compileCached?: boolean;
  /**
   * "tests" on every result of a test run, including its progress. Its
   * `output` then summarises all tests for clients without the feature.
   */
  kind?: "tests";
  /** As in `RunRecord`. Absent from "queued", "running" and "rejected" results. */
  profile?: string;
  /** As in `RunRecord`. */
  timeLimitMs?: number;
};

/**
 * One test of a test run has finished. Sent, in test order, only to
 * connections that announced capability `tests`, with stdout and stderr up
 * to the run output limit.
 */
export type TestCaseResultMessage = {
  type: "test_case_result";
  /** `TestRun.id`. */
  runId: string;
  /** 0-based position of this test in the run. */
  index: number;
  total: number;
  case: TestCaseResult;
};

export type ServerMessage =
  | SessionMessage
  | RoomStateMessage
  | FileUpdatedMessage
  | ConsoleInputUpdatedMessage
  | ErrorMessage
  | RunResultMessage
  | TestCaseResultMessage;
