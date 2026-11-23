import path from "path";
import { checkRunConfig, runOptionsFor } from "./runConfig";
import {
  appendRunRecord,
  languageFor,
  notStartedResult,
  resolveRunner,
  runJob,
  runSource,
  snapshotFiles,
  stopLabel,
  type RunnerDeps,
} from "./runJob";
import type { ExecResult, OutputListener } from "./sandbox/executor";
import { describeProfile } from "./sandbox/languages";
import type { RunnerLimits } from "./sandbox/limits";
import type { Room, RunResultMessage, RunStatus } from "./types";

export { getLanguageFromPath } from "./sandbox/languages";
export { forgetRoomBuilds, type RunnerDeps } from "./runJob";

export function seconds(ms: number): string {
  const value = ms / 1000;
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function usageLine(result: ExecResult): string {
  const parts: string[] = [];

  if (result.cpuTimeMs !== undefined) {
    parts.push(`CPU ${result.cpuTimeMs} ms`);
  }

  parts.push(`wall ${result.wallTimeMs} ms`);

  if (result.memoryKb !== undefined) {
    parts.push(`memory ${(result.memoryKb / 1024).toFixed(1)} MB`);
  }

  return `[${parts.join(", ")}]\n`;
}

/**
 * The output of a compile that did not succeed (and was not a sandbox
 * failure), ending with the profile it was compiled with, when given: an
 * error can come from the chosen C++ standard.
 */
export function compileFailureOutput(compile: ExecResult, profile?: string): string {
  const reason =
    compile.verdict === "time_limit"
      ? "Compilation timed out.\n\n"
      : compile.verdict === "memory_limit"
        ? "The compiler ran out of memory.\n\n"
        : compile.verdict === "output_limit"
          ? "The compiler produced too much output.\n\n"
          : "";
  const errors = compile.stderr || compile.stdout || "Compilation failed.";
  const footer = profile ? `${errors.endsWith("\n") ? "" : "\n"}\n${profileLine(profile)}` : "";

  return `[Compile failed]\n\n${reason}${errors}${footer}`;
}

/**
 * The line of a job's output that says what the program ran as, and with
 * which time limit when it ran, such as "[C++20, debug, time limit 9 s]".
 */
export function profileLine(profile: string, timeLimitMs?: number): string {
  return timeLimitMs === undefined
    ? `[${profile}]\n`
    : `[${profile}, time limit ${seconds(timeLimitMs)} s]\n`;
}

/** Why a program stopped, as the header of its output. */
export function verdictHeader(
  result: ExecResult,
  userName: string,
  limits: RunnerLimits
): string {
  if (result.verdict === "time_limit") {
    return `[Time limit exceeded by ${userName}]\nProgram timed out after ${seconds(
      limits.run.cpuMs
    )} seconds.\n\n`;
  }

  if (result.verdict === "memory_limit") {
    return `[Memory limit exceeded by ${userName}]\nProgram used more than ${limits.run.memoryMb} MB.\n\n`;
  }

  if (result.verdict === "output_limit") {
    return `[Output limit exceeded by ${userName}]\nOutput was cut off at ${Math.round(
      limits.run.outputBytes / 1024
    )} KiB.\n\n`;
  }

  return `[Finished by ${userName}]\nExit code: ${
    result.exitCode ?? `none (${result.signal || "killed"})`
  }\n\n`;
}

/** The first lines of the output of a program that was stopped. */
function stoppedHeader(result: ExecResult, signal: AbortSignal): string {
  // A program that was never started has neither an exit code nor a signal.
  const started = result.exitCode !== null || result.signal !== null;
  const ms = result.wallTimeMs;
  const when = started
    ? `The program was stopped after ${ms < 1000 ? `${ms} ms` : `${seconds(ms)} seconds`}.`
    : "The program was stopped before it started.";

  return `[${stopLabel(signal)}]\n${when}\n\n`;
}

/**
 * Run the room's active file once, with the room's input and run settings.
 * `signal` stops it: the result then has `stopped`, and the output says who
 * stopped it.
 * `onOutput` receives what the program prints while it runs (not what the
 * compiler prints); the result has all of it again. `runId` is the id the
 * run gets in the history, a new one when omitted.
 */
export async function runCodeInRoom(
  room: Room,
  userName: string,
  onProgress: (message: RunResultMessage) => void,
  deps: RunnerDeps = {},
  signal?: AbortSignal,
  onOutput?: OutputListener,
  runId?: string
): Promise<RunResultMessage> {
  const activeFile = room.files.find((f) => f.path === room.activeFilePath);

  if (!activeFile) {
    throw new Error("Active file not found");
  }

  const runner = resolveRunner(deps);
  const { limits } = runner;
  const language = languageFor(activeFile.path, runner.executor);

  // Everything the run uses is captured now, so edits made while it waits in
  // the queue or executes cannot change what is being run.
  const files = snapshotFiles(room);
  const sourcePath = activeFile.path;
  // Kept with the run, so the file can be restored as it was run.
  const source = runSource(files, sourcePath);
  const activeDir = path.posix.dirname(sourcePath);
  const stdinMode = room.stdinMode || "console";
  const inputPath = activeDir === "." ? "input.in" : `${activeDir}/input.in`;
  const inputFile = files.find((f) => f.path === inputPath);
  const stdin =
    stdinMode === "console" ? room.consoleInput || "" : inputFile?.content || "";
  const config = { ...room.runConfig };
  const profile = describeProfile(language, config);

  checkRunConfig(language, config, runOptionsFor(deps));

  const outcome = await runJob(runner, { room, userName, files, config, onProgress, signal }, async (job) => {
    // Known once the build step is done; absent for languages without a compile.
    let compileCached: boolean | undefined;
    // Known once there is a program to run.
    let timeLimitMs: number | undefined = undefined;

    const finish = (
      status: RunStatus,
      output: string,
      result: Pick<
        ExecResult,
        | "stdout"
        | "stderr"
        | "exitCode"
        | "cpuTimeMs"
        | "wallTimeMs"
        | "memoryKb"
        | "outputTruncated"
        | "stopped"
      >
    ): RunResultMessage => {
      const message: RunResultMessage = {
        type: "run_result",
        output,
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
        timedOut: status === "time_limit",
        runner: userName,
        status,
        cpuTimeMs: result.cpuTimeMs,
        wallTimeMs: result.wallTimeMs,
        memoryKb: result.memoryKb,
        outputTruncated: result.outputTruncated,
        compileCached,
        profile,
        timeLimitMs,
        ...(result.stopped ? { stopped: true } : {}),
      };

      appendRunRecord(room, {
        runner: userName,
        filePath: sourcePath,
        language,
        startedAt: job.startedAt,
        finishedAt: new Date().toISOString(),
        output: message.output,
        stdout: message.stdout,
        stderr: message.stderr,
        exitCode: message.exitCode,
        timedOut: message.timedOut,
        stdinMode,
        stdinContent: stdin,
        status,
        cpuTimeMs: message.cpuTimeMs,
        wallTimeMs: message.wallTimeMs,
        memoryKb: message.memoryKb,
        outputTruncated: message.outputTruncated,
        compileCached,
        profile,
        timeLimitMs,
        ...(message.stopped ? { stopped: true } : {}),
      }, source, runId);

      return message;
    };

    job.progress(`[Running by ${userName}...]\n`);

    const build = await job.build(sourcePath, language);

    if (!build.ok) {
      const compileResult = build.compile;

      compileCached = false;

      if (compileResult.stopped) {
        // What the compiler printed before it was killed is of no use.
        return finish(
          "runtime_error",
          `[${stopLabel(job.signal)}]\nThe run was stopped while the program was compiling.\n`,
          { ...compileResult, stdout: "", stderr: "", exitCode: null }
        );
      }

      if (compileResult.verdict === "system_error") {
        return finish(
          "system_error",
          `[Run system error]\n${compileResult.systemError || "The compiler could not be started."}\n`,
          { ...compileResult, stderr: compileResult.systemError || compileResult.stderr }
        );
      }

      return finish("compile_error", compileFailureOutput(compileResult, profile), compileResult);
    }

    const program = build.program;

    timeLimitMs = program.limits.cpuMs;

    if (program.compile !== "none") {
      compileCached = program.compile === "cached";
    }

    const runResult = await job.execute(program, { dir: activeDir, stdin, onOutput });

    if (runResult.verdict === "system_error") {
      return finish(
        "system_error",
        `[Run system error]\n${runResult.systemError || "The program could not be started."}\n`,
        { ...runResult, stderr: runResult.systemError || runResult.stderr }
      );
    }

    // A stopped program may still have written files, as one that ran out
    // of time may: they are copied back, and its output so far is shown.
    const sync = job.syncBack();
    let output = runResult.stopped
      ? stoppedHeader(runResult, job.signal)
      : // A debug build ran with its own, higher limits.
        verdictHeader(runResult, userName, { ...limits, run: program.limits });

    output +=
      stdinMode === "console" ? `[Input mode: Console]\n` : `[Input mode: File input.in]\n`;
    output += `${profileLine(profile, timeLimitMs)}\n`;

    if (runResult.stdout) {
      output += `stdout:\n${runResult.stdout}\n`;
    }

    if (runResult.stderr) {
      output += `stderr:\n${runResult.stderr}\n`;
    }

    if (!runResult.stdout && !runResult.stderr) {
      output += "(No console output)\n";
    }

    output += `\n${usageLine(runResult)}`;
    output += syncNotes(compileCached, sync.incomplete);

    // The list of statuses is frozen for older clients: a stopped program
    // reports as killed, and `stopped` says why.
    return finish(runResult.stopped ? "runtime_error" : runResult.verdict, output, runResult);
  });

  return outcome.ok ? outcome.value : notStartedResult(userName, outcome);
}

/** The closing lines of a job's output: cache use and copy-back. */
export function syncNotes(compileCached: boolean | undefined, incomplete: boolean): string {
  let notes = "";

  if (compileCached) {
    notes += "[Compile skipped: code unchanged since the last build]\n";
  }

  notes += "[Workspace files synced]\n";

  if (incomplete) {
    notes +=
      "[Some files written by the program were too large or too many and were not copied back]\n";
  }

  return notes;
}
