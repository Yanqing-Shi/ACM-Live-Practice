import { spawn } from "child_process";
import type {
  ExecDirs,
  ExecRequest,
  ExecResult,
  Executor,
  ExecutorPaths,
} from "./executor";
import { stoppedBeforeStart, supervise, type SupervisedExit } from "./supervise";

/** Why a step ended, from how its process ended. */
function directVerdict(exit: SupervisedExit): ExecResult["verdict"] {
  if (exit.spawnError) return "system_error";
  // Killed on request: its exit code says nothing about the program.
  if (exit.stopped) return "runtime_error";
  if (exit.outputTruncated) return "output_limit";
  if (exit.timedOut) return "time_limit";

  return exit.exitCode === 0 ? "ok" : "runtime_error";
}

/**
 * Runs commands straight on the host with only a wall-clock timer and an
 * output cap. There is no isolation at all: this is for local development and
 * tests, never for a server that strangers can reach.
 */
export class DirectExecutor implements Executor {
  readonly mode = "direct" as const;
  readonly sandboxed = false;

  /** Without a jail the program sees the host directories themselves. */
  paths(dirs: ExecDirs): ExecutorPaths {
    return { ws: dirs.workspaceDir, build: dirs.buildDir };
  }

  async exec(request: ExecRequest): Promise<ExecResult> {
    if (request.signal?.aborted) return stoppedBeforeStart();

    const startedAt = Date.now();
    const [command, ...args] = request.argv;
    // A new process group lets a timeout kill helpers the command started
    // (kotlinc is a shell script that launches a JVM, for example).
    const useProcessGroup = process.platform !== "win32";
    const child = spawn(command, args, {
      cwd: request.cwd,
      env: request.env ? { ...process.env, ...request.env } : process.env,
      shell: false,
      windowsHide: true,
      detached: useProcessGroup,
    });

    const killTree = (): void => {
      if (useProcessGroup && child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
          return;
        } catch {
          // Fall through to killing the direct child.
        }
      }

      child.kill("SIGKILL");
    };

    const exit = await supervise(child, {
      kill: killTree,
      // Without CPU accounting the wall timer is the only time limit, so it
      // uses the tighter of the two budgets.
      timeoutMs: Math.min(request.limits.wallMs, request.limits.cpuMs),
      outputBytes: request.limits.outputBytes,
      stdin: request.stdin,
      signal: request.signal,
      startedAt,
      onOutput: request.onOutput,
    });

    return {
      stdout: exit.stdout,
      stderr: exit.stderr,
      exitCode: exit.exitCode,
      signal: exit.signal,
      verdict: directVerdict(exit),
      wallTimeMs: exit.wallTimeMs,
      outputTruncated: exit.outputTruncated,
      ...(exit.stopped ? { stopped: true } : {}),
      systemError: exit.spawnError
        ? `Failed to start "${command}". Make sure it is installed and available on PATH.\n${exit.spawnError.message}`
        : undefined,
    };
  }
}
