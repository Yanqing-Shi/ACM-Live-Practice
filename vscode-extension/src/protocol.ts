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
 * - "tests": sample tests as files (`run_tests`, `test_case_result`,
 *   `room_state.testRun`).
 * - "stop": stopping the room's run (`stop_run`; `stopped` on results).
 * - "stress": stress testing (`stress_start`, `stress_progress`,
 *   `room_state.stressRun`).
 * - "run_config": run settings per room (`update_run_config`,
 *   `room_state.runConfig`, `session.runOptions`).
 * - "live_output": a run's output while it runs (`run_output`; `runId` on
 *   `run_result`).
 * - "interactive": interactive problems (`run_interactive`; `transcript`
 *   and `message` on test results, `TestRun.interactorPath`).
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
  | "review"
  | "tests"
  | "stop"
  | "stress"
  | "run_config"
  | "live_output"
  | "interactive";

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
 * How the room's code is built and run. Every run, test run and stress
 * test uses the room's settings, whichever client asked for it. The defaults are what a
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

/**
 * Run the solution against the interactor next to it (`interactor.*`, in
 * any language that runs) on each sample test of its folder, or once with
 * no input when there are none. Each program's output is the other's input;
 * the interactor gets the test's input file as its first argument, and its
 * exit code decides the verdict. Results arrive as a test run. Capability
 * `interactive`.
 */
export type RunInteractiveMessage = {
  type: "run_interactive";
  /** The solution; the room's active file switches to it first, as with `run_code`. */
  activeFilePath?: string;
};

/**
 * Stop the room's run, test run or other job, whether it is running or still
 * waiting for a runner. Its result says so with `stopped`. Ignored when
 * nothing is running. Capability `stop`.
 */
export type StopRunMessage = {
  type: "stop_run";
};

/**
 * Look for an input on which the solution and a brute-force solution
 * disagree. The server runs the generator with a seed as its first argument,
 * feeds what it prints to both programs and compares their outputs, again
 * and again with the next seed, until they differ, a program fails, the time
 * budget is spent or the run is stopped. Each program runs in its own
 * folder. Capability `stress`.
 */
export type StressStartMessage = {
  type: "stress_start";
  /** The room's active file when omitted; it becomes the active file. */
  solutionPath?: string;
  /** `gen.*` next to the solution when omitted (any language that runs). */
  generatorPath?: string;
  /** `brute.*` next to the solution when omitted. */
  brutePath?: string;
  /** The first seed, an integer; a random one when omitted. */
  seed?: number;
  /** How long to look, in ms: 10 s when omitted, at most the server's maximum. */
  budgetMs?: number;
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
  | GiveControlMessage
  | UpdateFileMessage
  | SwitchFileMessage
  | RunCodeMessage
  | RunTestsMessage
  | RunInteractiveMessage
  | StopRunMessage
  | StressStartMessage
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
  | RestoreRunFileMessage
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

/**
 * What kind of job a result or history entry belongs to: "tests" for a run
 * of the sample tests, "stress" for a stress test; absent for an ordinary run.
 */
export type RunKind = "tests" | "stress";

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
  /** Absent for an ordinary run; see `RunKind`. */
  kind?: RunKind;
  /**
   * For a test run, how many tests passed, such as "3/4 passed"; for a
   * stress test, what it found, such as "difference at seed 42".
   */
  summary?: string;
  /**
   * True when the run was stopped before it ended by itself (Stop, or
   * everyone left the room). The status is then "runtime_error", or
   * "rejected" when it was stopped before it started.
   */
  stopped?: boolean;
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
 * before this test finished, for example after a sandbox failure or a stop.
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

/** One line of an interactive test's conversation. */
export type TranscriptLine = {
  /** "solution": the solution wrote it to the interactor; "interactor": the other way. */
  from: "solution" | "interactor";
  /** The line without its line break, shortened when very long. */
  text: string;
};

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
  /**
   * Why the test failed, in a sentence or two, when the verdict alone does
   * not say: in an interactive test, the interactor's error output, or that
   * both programs were waiting for each other.
   */
  message?: string;
  /**
   * An interactive test's conversation, in the order it happened; shown
   * instead of the expected and actual output. Its first lines only, when
   * long: `transcriptOmitted` says how many more there were.
   */
  transcript?: TranscriptLine[];
  transcriptOmitted?: number;
};

export type TestRunState =
  | "running"
  /** The run is over; with `stopped`, it was stopped before the last test. */
  | "finished"
  | "compile_error"
  | "system_error"
  /** The server was too busy to start it, or it was stopped before it started. */
  | "rejected";

/**
 * The room's latest test run, kept in memory only. Outputs here are
 * shortened (stdout to about 2 KiB, stderr to about 1 KiB, a transcript to
 * its first 40 lines) because the room state is sent often;
 * `test_case_result` carries them in full (a transcript up to 500 lines).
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
  /**
   * Why the run failed, was refused or was stopped, with "system_error",
   * "rejected" and `stopped`.
   */
  message?: string;
  /**
   * True when the run was stopped (capability `stop`): the tests it did not
   * finish are "not_run". The state is "finished", or "rejected" when it was
   * stopped before it started.
   */
  stopped?: boolean;
  /** Tests accepted so far. */
  passed: number;
  /** Tests this run covers. */
  total: number;
  /** Tests in the folder beyond the limit that were left out. */
  omitted?: number;
  /** As in `RunRecord`. */
  compileCached?: boolean;
  /**
   * Set for an interactive run (capability `interactive`): the interactor
   * the solution talked to. Its tests have transcripts instead of outputs to
   * compare, and a test without input files is named "no input".
   */
  interactorPath?: string;
  /**
   * In test order, as far as the run got; every test once it has ended
   * (tests it did not get to are "not_run").
   */
  cases: TestCaseResult[];
};

// ---------------------------------------------------------------------------
// Stress testing (capability `stress`)
// ---------------------------------------------------------------------------

/**
 * How a stress test went. "difference": the outputs differed. The program
 * outcomes say which program failed (crashed or hit a limit) on the seed:
 * the solution's failure is a finding like a difference, the generator's and
 * the brute force's are not. "no_difference": the time budget ran out first.
 * "rejected": the server was too busy to start it. "system_error": the
 * sandbox failed.
 */
export type StressOutcome =
  | "running"
  | "no_difference"
  | "difference"
  | "solution_failed"
  | "generator_failed"
  | "brute_failed"
  | "compile_error"
  | "stopped"
  | "rejected"
  | "system_error";

/** The room's latest stress test, kept in memory only. */
export type StressRun = {
  id: string;
  runner: string;
  /** The three programs, as used. */
  solutionPath: string;
  generatorPath: string;
  brutePath: string;
  startedAt: string;
  finishedAt?: string;
  outcome: StressOutcome;
  /** The first seed; iteration n gets seed + n. */
  seed: number;
  /** Iterations so far: each ran the generator, then both programs, and compared. */
  iterations: number;
  /** Time spent on iterations so far, without waiting for a runner or compiling. */
  elapsedMs: number;
  budgetMs: number;
  /** The seed of the iteration that found the difference or failed. */
  failingSeed?: number;
  /**
   * Where the failing case was saved, next to the solution: `stress.in` (the
   * input), `stress.ans` (the brute force's output) and `stress.out` (the
   * solution's output). Together the first two are a sample test.
   */
  savedPaths?: string[];
  /** One or two sentences: the difference, how a program failed, why nothing was saved. */
  detail?: string;
  /** Something that looks wrong, such as a generator that ignores its seed. */
  warning?: string;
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
  /** The latest test run since the room was loaded. Capability `tests`. */
  testRun?: TestRun;
  /** The latest stress test since the room was loaded. Capability `stress`. */
  stressRun?: StressRun;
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
  /** As in `RunRecord`. */
  compileCached?: boolean;
  /**
   * "tests" or "stress" on every result of such a job, including its
   * progress (see `RunKind`). Its `output` then summarises the job for
   * clients without the feature.
   */
  kind?: RunKind;
  /** As in `RunRecord`; the output then starts with "[Stopped by <name>]". */
  stopped?: boolean;
  /** As in `RunRecord`. Absent from "queued", "running" and "rejected" results. */
  profile?: string;
  /** As in `RunRecord`. */
  timeLimitMs?: number;
  /**
   * Names the run on every result of an ordinary run, from "queued" to the
   * final one, and on its `run_output` messages. The final result replaces
   * whatever arrived live: it is the whole, authoritative output. A run
   * that ran is listed under the same id in the history (`room_state.runs`,
   * `GET /rooms/:roomId/runs/:runId`).
   */
  runId?: string;
};

/**
 * What a running program printed since the last message, a few times a
 * second (at most every 100 ms), for ordinary runs. Sent only to connections
 * that announced capability `live_output`, and never more per stream than
 * the run output limit. A program's stdout to a pipe is block-buffered, so
 * what it does not flush arrives only with the final `run_result`.
 */
export type RunOutputMessage = {
  type: "run_output";
  /** `RunResultMessage.runId`. */
  runId: string;
  stream: "stdout" | "stderr";
  data: string;
  /**
   * `data` is everything the run printed to this stream so far and replaces
   * what was received for it before. A member who joins while a program runs
   * gets the output so far this way, after the run's latest "running" result.
   */
  reset?: boolean;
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

/**
 * How far the room's stress test has got, a few times a second while it
 * runs. Sent only to connections that announced capability `stress`.
 */
export type StressProgressMessage = {
  type: "stress_progress";
  /** `StressRun.id`. */
  runId: string;
  iterations: number;
  elapsedMs: number;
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
  | PointedMessage
  | RunOutputMessage
  | TestCaseResultMessage
  | StressProgressMessage;
