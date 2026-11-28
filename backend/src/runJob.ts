// A job: everything one press of Run (or Run tests) needs from the runner.
// It owns the room's files as they were when it started, one workspace
// directory on disk, and one slot of the run queue for its whole length, so
// a recipe can build once and execute many times. Recipes (`runCodeInRoom`,
// the test run) decide what to build, what to execute and what to report.
import fs from "fs";
import os from "os";
import path from "path";
import { ROOM_LIMITS } from "./limits";
import { createRunId, recordRun } from "./runDetails";
import { getDefaultExecutor, isKotlinEnabled } from "./sandbox";
import { buildProgram, type BuildOutcome, type BuiltProgram } from "./sandbox/build";
import {
  dropRoomFromDefaultCache,
  getDefaultBuildCache,
  type BuildCache,
} from "./sandbox/buildCache";
import type {
  ExecRequest,
  ExecResult,
  Executor,
  OutputListener,
  StartedProcess,
} from "./sandbox/executor";
import {
  DEFAULT_RUN_CONFIG,
  getLanguageFromPath,
  type SupportedLanguage,
} from "./sandbox/languages";
import { loadRunnerLimits, type RunnerLimits, type StepLimits } from "./sandbox/limits";
import {
  createRunQueue,
  RunQueueAbortedError,
  RunQueueFullError,
  RunQueueTimeoutError,
  type RunQueue,
} from "./sandbox/runQueue";
import { finishedProcess, stoppedBeforeStart } from "./sandbox/supervise";
import type {
  FileItem,
  Room,
  RunConfig,
  RunKind,
  RunRecord,
  RunResultMessage,
  RunSource,
} from "./types";
import {
  mergeSyncedFilesIntoRoom,
  scanWorkspace,
  workspacePathToDiskPath,
  writeWorkspaceToDisk,
} from "./workspace";

export type RunnerDeps = {
  executor?: Executor;
  limits?: RunnerLimits;
  queue?: RunQueue;
  /** Parent directory for per-job scratch directories. */
  workDir?: string;
  /**
   * Keeps compiled programs between runs of a room. Defaults to the
   * process-wide cache; `null` compiles every time.
   */
  buildCache?: BuildCache | null;
  /** Optional parts of the toolchain, for tests; looked for on this machine when omitted. */
  features?: { debugBuild?: boolean; pypy?: boolean };
};

/** `RunnerDeps` with every default filled in. */
export type Runner = {
  executor: Executor;
  limits: RunnerLimits;
  queue: RunQueue;
  workDir: string;
  buildCache: BuildCache | null;
};

let defaultLimits: RunnerLimits | null = null;
let defaultQueue: RunQueue | null = null;

/** The process-wide limits, from the environment. */
export function getDefaultLimits(): RunnerLimits {
  if (!defaultLimits) {
    defaultLimits = loadRunnerLimits();
  }

  return defaultLimits;
}

function getDefaultQueue(limits: RunnerLimits): RunQueue {
  if (!defaultQueue) {
    defaultQueue = createRunQueue(limits);
  }

  return defaultQueue;
}

/** The limits a runner built from `deps` uses. */
export function runnerLimits(deps: RunnerDeps = {}): RunnerLimits {
  return deps.limits || getDefaultLimits();
}

export function resolveRunner(deps: RunnerDeps = {}): Runner {
  const limits = runnerLimits(deps);

  return {
    executor: deps.executor || getDefaultExecutor(),
    limits,
    queue: deps.queue || getDefaultQueue(limits),
    workDir: deps.workDir || process.env.RUNNER_WORK_DIR || os.tmpdir(),
    buildCache: deps.buildCache === undefined ? getDefaultBuildCache() : deps.buildCache,
  };
}

/** Delete the compiled programs kept for a room. Call when the room unloads. */
export function forgetRoomBuilds(room: Room, deps: RunnerDeps = {}): void {
  if (deps.buildCache === undefined) {
    dropRoomFromDefaultCache(room);
  } else {
    deps.buildCache?.dropRoom(room);
  }
}

/** The language `sourcePath` is built with, or an error to show the person. */
export function languageFor(sourcePath: string, executor: Executor): SupportedLanguage {
  const language = getLanguageFromPath(sourcePath);

  if (!language) {
    throw new Error(
      "Only C, C++, Python, Java, Kotlin, JavaScript, Perl, Ruby, PHP, Pike, Pascal, Rust and Go files can be run"
    );
  }

  if (language === "kotlin" && !isKotlinEnabled(executor)) {
    throw new Error("Kotlin is not enabled on this server");
  }

  return language;
}

export function createId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

/** A copy of the room's files, to work on while the room moves on. */
export function snapshotFiles(room: Room): FileItem[] {
  return room.files.map((file) => ({ ...file }));
}

function clipForHistory(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }

  return `${value.slice(0, maxLength)}\n[... truncated for history]\n`;
}

/**
 * The file a job ran, from the files it started with, kept with the run so
 * it can be restored as it was run. For a test run or a stress test it is
 * the solution.
 */
export function runSource(files: readonly FileItem[], filePath: string): RunSource | undefined {
  const file = files.find((item) => item.path === filePath);

  return file ? { path: file.path, content: file.content } : undefined;
}

/**
 * Add a finished job to the room's runs: its summary to the room, its
 * output, input and source to the details file with the next save. `id`
 * is the one its live output was sent under, when it had any.
 */
export function appendRunRecord(
  room: Room,
  record: Omit<RunRecord, "id">,
  source: RunSource | undefined,
  id = createRunId()
): void {
  const keep = ROOM_LIMITS.storedRunOutputSize;

  // The history keeps a shorter copy of the output than the live result
  // that was just shown; older clients still get it with room updates.
  recordRun(
    room,
    {
      id,
      ...record,
      output: clipForHistory(record.output, keep * 2),
      stdout: clipForHistory(record.stdout, keep),
      stderr: clipForHistory(record.stderr, keep),
      stdinContent: clipForHistory(record.stdinContent, keep),
    },
    source
  );
}

/** A `run_result` for a job that is waiting or working; it has no outcome yet. */
export function progressResult(
  userName: string,
  status: "queued" | "running",
  output: string,
  kind?: RunKind
): RunResultMessage {
  return {
    type: "run_result",
    output,
    stdout: "",
    stderr: "",
    exitCode: null,
    timedOut: false,
    runner: userName,
    status,
    ...(kind ? { kind } : {}),
  };
}

export function rejectedResult(
  userName: string,
  reason: string,
  kind?: RunKind
): RunResultMessage {
  return {
    type: "run_result",
    output: `[Run rejected]\n${reason}\n`,
    stdout: "",
    stderr: "",
    exitCode: null,
    timedOut: false,
    runner: userName,
    status: "rejected",
    ...(kind ? { kind } : {}),
  };
}

/**
 * Why a job was stopped, as passed to `AbortController.abort`: a member
 * pressed Stop, or the last member left the room.
 */
export type StopReason = { stoppedBy: string } | { roomEmptied: true };

/** "Stopped by Alice": who or what stopped a job, from its signal's reason. */
export function stopLabel(signal: AbortSignal): string {
  const reason = signal.reason as { stoppedBy?: unknown; roomEmptied?: unknown } | undefined;

  if (reason && typeof reason === "object") {
    if (typeof reason.stoppedBy === "string") return `Stopped by ${reason.stoppedBy}`;
    if (reason.roomEmptied === true) return "Stopped because everyone left the room";
  }

  return "Stopped";
}

/**
 * The result of a job that never got a runner: the queue refused it, or it
 * was stopped while it waited. Neither goes into the run history.
 */
export function notStartedResult(
  userName: string,
  outcome: { reason: string; stopped?: boolean },
  kind?: RunKind
): RunResultMessage {
  if (!outcome.stopped) return rejectedResult(userName, outcome.reason, kind);

  return {
    ...rejectedResult(userName, outcome.reason, kind),
    output: `[${outcome.reason}]\nThe run was stopped while it waited for a free runner.\n`,
    stopped: true,
  };
}

export type Job = {
  readonly room: Room;
  readonly userName: string;
  readonly executor: Executor;
  readonly limits: RunnerLimits;
  /** The room's files when the job was started. Every step works on these. */
  readonly files: readonly FileItem[];
  /** The run settings every build of the job uses. */
  readonly config: RunConfig;
  /** When the job got its queue slot. */
  readonly startedAt: string;
  /**
   * Fires when the job is stopped (`StopReason`). The compile or execution
   * in progress is killed and returns with `stopped`; later ones return
   * `stopped` at once without starting anything. Recipes check `stopped` on
   * each result and report the stop (`stopLabel`).
   */
  readonly signal: AbortSignal;
  /** Tell everyone how the job is getting on, as a "running" `run_result`. */
  progress(output: string): void;
  /**
   * Compile a source file, or reuse the room's kept build of it. Programs
   * built here are released when the job ends. A compile that was stopped
   * comes back as a failed build whose result has `stopped`.
   */
  build(sourcePath: string, language: SupportedLanguage): Promise<BuildOutcome>;
  /**
   * Run a built program once, in the job's workspace, with the workspace
   * folder `dir` ("" or "." for the top) as its working directory. `args`
   * follow the program's command line; `limits` default to the program's
   * own (`BuiltProgram.limits`: the room's time limit, more for a debug build).
   * `onOutput` receives what the program prints while it runs.
   */
  execute(
    program: BuiltProgram,
    options: {
      dir: string;
      stdin: string;
      args?: readonly string[];
      limits?: StepLimits;
      onOutput?: OutputListener;
    }
  ): Promise<ExecResult>;
  /**
   * Start a built program without waiting for it, as `execute` would run
   * it: the caller connects its input and output (see `StartedProcess`).
   * Several may run at once on the job's one slot. Throws when the
   * executor cannot start programs this way (`Executor.start`).
   */
  start(
    program: BuiltProgram,
    options: { dir: string; args?: readonly string[]; limits?: StepLimits }
  ): StartedProcess;
  /** Where a workspace file such as `A/1.in` is, as the job's programs see it. */
  programPath(workspacePath: string): string;
  /**
   * Between two executions: when another room is waiting for a runner, give
   * this job's slot to it and queue again behind it. Rooms keep their order,
   * and a long job cannot hold a runner while others wait. When the job is
   * stopped while it waits, it returns without a slot, and the next
   * execution reports the stop.
   */
  yieldSlot(): Promise<void>;
  /**
   * Copy the files the job's programs wrote back into the room. Call once,
   * at the end. Returns true when something could not be copied back.
   */
  syncBack(): { incomplete: boolean };
};

export type JobOptions = {
  room: Room;
  userName: string;
  /** What the job works on; a snapshot of the room's files now when omitted. */
  files?: readonly FileItem[];
  /** The run settings, captured when the run was asked for; the defaults when omitted. */
  config?: RunConfig;
  /** Receives the job's "queued" and "running" results. */
  onProgress?: (message: RunResultMessage) => void;
  /** Set on every result the job reports itself. */
  kind?: RunKind;
  /** Stops the job; see `Job.signal`. */
  signal?: AbortSignal;
};

export type JobOutcome<T> =
  | { ok: true; value: T }
  /**
   * The queue was full or the wait for a runner timed out; or, with
   * `stopped`, the job was stopped while it waited (`reason` is then its
   * `stopLabel`). See `notStartedResult`.
   */
  | { ok: false; reason: string; stopped?: boolean };

/**
 * Wait for a runner, prepare the job's workspace and run the recipe in it.
 * Whatever the recipe does, the slot, the workspace and the programs it
 * built are released afterwards.
 */
export async function runJob<T>(
  runner: Runner,
  options: JobOptions,
  recipe: (job: Job) => Promise<T>
): Promise<JobOutcome<T>> {
  const { room, userName, kind } = options;
  const { executor, limits, queue } = runner;
  // Everything the job uses is captured now, so edits made while it waits in
  // the queue or executes cannot change what is being run.
  const files = options.files ?? snapshotFiles(room);
  const config = { ...(options.config ?? DEFAULT_RUN_CONFIG) };
  const signal = options.signal ?? new AbortController().signal;
  const report = options.onProgress ?? (() => {});
  let release: (() => void) | null;

  try {
    release = await queue.acquire(
      (position) => {
        report(
          progressResult(
            userName,
            "queued",
            `[Queued, position ${position}]\nWaiting for a free runner...\n`,
            kind
          )
        );
      },
      { signal }
    );
  } catch (error) {
    if (error instanceof RunQueueAbortedError) {
      return { ok: false, reason: stopLabel(signal), stopped: true };
    }

    if (error instanceof RunQueueFullError || error instanceof RunQueueTimeoutError) {
      return { ok: false, reason: error.message };
    }

    throw error;
  }

  const programs: BuiltProgram[] = [];
  let jobDir = "";

  try {
    fs.mkdirSync(runner.workDir, { recursive: true });
    jobDir = fs.mkdtempSync(path.join(runner.workDir, "icpc-run-"));

    // Sources and anything the programs write live in ws/. Compiled output
    // goes to build directories of their own, which running programs cannot
    // modify and which are never copied back into the room.
    const workspaceDir = path.join(jobDir, "ws");
    const logDir = jobDir;

    fs.mkdirSync(workspaceDir);
    writeWorkspaceToDisk(workspaceDir, [...files]);

    /** How to run a built program in the job's workspace, from folder `dir`. */
    const runRequest = (
      program: BuiltProgram,
      options: { dir: string; args?: readonly string[]; limits?: StepLimits }
    ): ExecRequest => {
      const { dir, args = [] } = options;
      const top = dir === "" || dir === ".";

      fs.mkdirSync(top ? workspaceDir : workspacePathToDiskPath(workspaceDir, dir), {
        recursive: true,
      });

      const view = executor.paths({ workspaceDir, buildDir: program.buildDir });
      // Inside the sandbox paths are always POSIX; on the host they follow the OS.
      const join = executor.sandboxed ? path.posix.join : path.join;

      return {
        step: "run",
        argv: [...program.run.argv, ...args],
        env: program.run.env,
        cwd: top ? view.ws : join(view.ws, ...dir.split("/")),
        limits: options.limits ?? program.limits,
        workspaceDir,
        buildDir: program.buildDir,
        logDir,
        signal,
      };
    };

    const job: Job = {
      room,
      userName,
      executor,
      limits,
      files,
      config,
      startedAt: new Date().toISOString(),
      signal,

      progress(output) {
        report(progressResult(userName, "running", output, kind));
      },

      async build(sourcePath, language) {
        const outcome = await buildProgram({
          executor,
          limits,
          language,
          sourcePath,
          files,
          workspaceDir,
          jobDir,
          cache: runner.buildCache ? { store: runner.buildCache, room } : undefined,
          signal,
          config,
        });

        if (outcome.ok) programs.push(outcome.program);

        return outcome;
      },

      async execute(program, options) {
        // Executors check this too; a stopped job must not even prepare one.
        if (signal.aborted) return stoppedBeforeStart();

        return executor.exec({ ...runRequest(program, options), stdin: options.stdin, onOutput: options.onOutput });
      },

      start(program, options) {
        if (!executor.start) throw new Error("This server's runner cannot start programs that talk to each other.");

        if (signal.aborted) return finishedProcess(stoppedBeforeStart());

        return executor.start(runRequest(program, options));
      },

      programPath(workspacePath) {
        const view = executor.paths({ workspaceDir, buildDir: workspaceDir });

        return executor.sandboxed
          ? path.posix.join(view.ws, ...workspacePath.split("/"))
          : workspacePathToDiskPath(view.ws, workspacePath);
      },

      async yieldSlot() {
        if (!release || queue.waiting === 0 || signal.aborted) return;

        // The slot goes straight to the first room in line, and this job
        // queues behind the others. It already waited its turn once, so it
        // is not timed out now.
        release();
        release = null;

        try {
          release = await queue.acquire(undefined, { timeout: false, signal });
        } catch (error) {
          // Stopped while waiting: the job carries on without a slot, and
          // its next execution reports the stop without starting anything.
          if (!(error instanceof RunQueueAbortedError)) throw error;
        }
      },

      syncBack() {
        const scan = scanWorkspace(workspaceDir);
        const rejected = mergeSyncedFilesIntoRoom(room, scan.files, [...files]);

        return { incomplete: scan.skipped || rejected > 0 };
      },
    };

    return { ok: true, value: await recipe(job) };
  } finally {
    for (const program of programs) program.release();

    release?.();

    if (jobDir) {
      fs.rmSync(jobDir, { recursive: true, force: true });
    }
  }
}
