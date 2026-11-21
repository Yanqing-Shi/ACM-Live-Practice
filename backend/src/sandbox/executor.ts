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
};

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
