import { spawn } from "child_process";
import fs from "fs";
import type { Writable } from "stream";
import type {
  ExecDirs,
  ExecRequest,
  ExecResult,
  Executor,
  ExecutorPaths,
  StartedProcess,
} from "./executor";
import {
  execStarted,
  finishedProcess,
  stoppedBeforeStart,
  supervise,
  type SupervisedExit,
} from "./supervise";

/** Clock ticks per second in `/proc/<pid>/stat`: USER_HZ, 100 on Linux. */
const CLOCK_TICKS_PER_SECOND = 100;

/**
 * CPU time a running process and its waited-for children have used, from
 * `/proc` on Linux; undefined elsewhere or once it is gone.
 */
export function processCpuTimeMs(pid: number | undefined): number | undefined {
  if (pid === undefined || process.platform !== "linux") return undefined;

  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name (the second field) is in parentheses and may hold
    // spaces; the fields after it start with the state, the third field.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    // utime, stime, cutime and cstime are fields 14 to 17.
    const ticks = fields.slice(11, 15).reduce((total, value) => total + Number(value), 0);

    return Number.isFinite(ticks) ? Math.round((ticks * 1000) / CLOCK_TICKS_PER_SECOND) : undefined;
  } catch {
    return undefined;
  }
}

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

  exec(request: ExecRequest): Promise<ExecResult> {
    return execStarted(this.start(request), request.stdin);
  }

  start(request: ExecRequest): StartedProcess {
    if (request.signal?.aborted) return finishedProcess(stoppedBeforeStart());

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
    // Without a cgroup, the CPU time of a program that is killed is read
    // just before the kill; one that ends by itself has none.
    let cpuTimeMs: number | undefined;

    const killTree = (): void => {
      cpuTimeMs ??= processCpuTimeMs(child.pid);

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

    const supervision = supervise(child, {
      kill: killTree,
      // Without CPU accounting the wall timer is the only time limit, so it
      // uses the tighter of the two budgets.
      timeoutMs: Math.min(request.limits.wallMs, request.limits.cpuMs),
      outputBytes: request.limits.outputBytes,
      signal: request.signal,
      startedAt,
      onOutput: request.onOutput,
    });
    const result = supervision.exit.then(
      (exit): ExecResult => ({
        stdout: exit.stdout,
        stderr: exit.stderr,
        exitCode: exit.exitCode,
        signal: exit.signal,
        verdict: directVerdict(exit),
        wallTimeMs: exit.wallTimeMs,
        ...(cpuTimeMs !== undefined ? { cpuTimeMs } : {}),
        outputTruncated: exit.outputTruncated,
        ...(exit.stopped ? { stopped: true } : {}),
        systemError: exit.spawnError
          ? `Failed to start "${command}". Make sure it is installed and available on PATH.\n${exit.spawnError.message}`
          : undefined,
      })
    );

    return {
      stdin: child.stdin as Writable,
      stdout: child.stdout as NonNullable<typeof child.stdout>,
      result,
      kill: supervision.kill,
    };
  }
}
