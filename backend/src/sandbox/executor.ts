import type { StepLimits } from "./limits";

export type ExecVerdict =
  | "ok"
  | "runtime_error"
  | "time_limit"
  | "memory_limit"
  | "output_limit"
  | "system_error";

/** The two host directories a step works in. */
export type ExecDirs = {
  /** The room's files. Writable while running, read-only while compiling. */
  workspaceDir: string;
  /** Compiled output. Writable while compiling, read-only while running. */
  buildDir: string;
};

export type ExecRequest = ExecDirs & {
  step: "compile" | "run";
  /** Command as the program sees it; paths come from `Executor.paths()`. */
  argv: string[];
  /** Working directory as the program sees it. */
  cwd: string;
  stdin?: string;
  env?: Record<string, string>;
  limits: StepLimits;
  /**
   * Host directory for the executor's own files, such as nsjail's log. It is
   * never visible to the program, so the program cannot forge what is there.
   */
  logDir: string;
  /**
   * Stops the step: when it fires, the program and everything it started are
   * killed, and the result has `stopped`. When it has already fired, nothing
   * is started.
   */
  signal?: AbortSignal;
  /**
   * Receives the program's output while it runs, as text, in the order it
   * arrives. Only what the output cap keeps is passed on, and a character
   * split between two reads arrives whole. The result still has all of it.
   */
  onOutput?: OutputListener;
};

export type OutputStream = "stdout" | "stderr";

export type OutputListener = (stream: OutputStream, text: string) => void;

export type ExecResult = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: string | null;
  verdict: ExecVerdict;
  wallTimeMs: number;
  cpuTimeMs?: number;
  memoryKb?: number;
  outputTruncated: boolean;
  /** Set with `system_error`: why the step could not be run at all. */
  systemError?: string;
  /**
   * The request's signal stopped the step before it ended by itself. The
   * verdict is then "runtime_error", and the output is what it printed so far.
   */
  stopped?: boolean;
};

export type ExecutorPaths = {
  /** Where the workspace directory appears to the program. */
  ws: string;
  /** Where the build directory appears to the program. */
  build: string;
};

export interface Executor {
  readonly mode: "direct" | "nsjail";
  /** False means submitted code runs with the server's own privileges. */
  readonly sandboxed: boolean;
  /** Where the given host directories appear to the program. */
  paths(dirs: ExecDirs): ExecutorPaths;
  exec(request: ExecRequest): Promise<ExecResult>;
}
