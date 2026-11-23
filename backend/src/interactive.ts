// Interactive problems: the solution and a team-written interactor run at
// the same time, each in its own jail on the job's one runner slot, with
// each one's output piped into the other's input. The interactor reads the
// test's input file (named by its first argument), talks to the solution,
// and decides the verdict with its exit code: 0 means accepted. The
// conversation is recorded line by line for everyone to read.
import { StringDecoder } from "string_decoder";
import type { Job } from "./runJob";
import type { BuiltProgram } from "./sandbox/build";
import type { ExecResult, StartedProcess } from "./sandbox/executor";
import type { StepLimits } from "./sandbox/limits";
import { findProgramNextTo, type SampleTest } from "./sampleTests";
import type { TestCaseResult, TestVerdict, TranscriptLine } from "./types";

export type Side = "solution" | "interactor";

/** The interactor of a solution: `interactor.*` next to it. */
export function findInteractor(files: ReadonlyArray<{ path: string }>, solutionPath: string): string | undefined {
  return findProgramNextTo(files, solutionPath, "interactor");
}

/** The one test of a folder without input files: the interactor reads nothing. */
export const NO_INPUT_TEST: SampleTest = { name: "no input", inputPath: "" };

/** How long one side may go on after the other has ended, before it is killed. */
export const INTERACTIVE_GRACE_MS = 1000;
/** Each side's output may be this long whatever the run output limit, so long conversations fit. */
const MIN_INTERACTIVE_OUTPUT_BYTES = 1024 * 1024;
/** How much longer the interactor may take than the solution, so the solution's timer goes first. */
const INTERACTOR_EXTRA_MS = 2000;
/** A solution that timed out with at most this share of its time on the CPU was waiting. */
const IDLE_CPU_SHARE = 0.1;

export const MAX_TRANSCRIPT_LINES = 500;
const MAX_LINE_CHARS = 200;
const MAX_MESSAGE_CHARS = 1000;

const SOLUTION_LINGERED = "The interactor finished, but the solution did not end within a second.";

export const MISSING_FLUSH_MESSAGE =
  "Both programs were waiting for each other: missing flush? Flush after every line you print " +
  "(flush=True in Python, endl or fflush(stdout) in C++, System.out.flush() in Java).";

/**
 * The limits of each side. The solution has its own (the room's time limit,
 * more for a debug build). The interactor has its program's, with timers
 * that run 2 s longer than the solution's, so that the solution's go first,
 * but never more CPU time than a room may choose (`maxCpuMs`,
 * RUN_TIME_LIMIT_MAX_MS).
 */
export function interactiveLimits(
  solution: StepLimits,
  interactor: StepLimits,
  maxCpuMs: number
): Record<Side, StepLimits> {
  const outputBytes = Math.max(solution.outputBytes, interactor.outputBytes, MIN_INTERACTIVE_OUTPUT_BYTES);

  return {
    solution: { ...solution, outputBytes },
    interactor: {
      ...interactor,
      outputBytes,
      cpuMs: Math.max(interactor.cpuMs, Math.min(solution.cpuMs + INTERACTOR_EXTRA_MS, maxCpuMs)),
      wallMs: Math.max(interactor.wallMs, solution.wallMs + INTERACTOR_EXTRA_MS),
    },
  };
}

function shorten(text: string, max: number): string {
  if (text.length <= max) return text;

  // Never end on half of a surrogate pair.
  return `${text.slice(0, /[\uD800-\uDBFF]/.test(text[max - 1]) ? max - 1 : max)}…`;
}

/**
 * The conversation, line by line, in the order it happened. A line is
 * recorded when it ends, or when the other side writes before it ends (a
 * prompt without a line break), so the order stays true. At most
 * `MAX_TRANSCRIPT_LINES` lines are kept, each shortened to 200 characters.
 */
export class Transcript {
  readonly lines: TranscriptLine[] = [];
  /** Lines left out after the first `MAX_TRANSCRIPT_LINES`. */
  omitted = 0;
  private readonly decoders: Record<Side, StringDecoder> = {
    solution: new StringDecoder("utf8"),
    interactor: new StringDecoder("utf8"),
  };
  private readonly partial: Record<Side, string> = { solution: "", interactor: "" };

  /** `from` wrote this chunk to the other side. */
  add(from: Side, chunk: Buffer | string): void {
    const other: Side = from === "solution" ? "interactor" : "solution";
    const text = typeof chunk === "string" ? chunk : this.decoders[from].write(chunk);

    this.endLine(other);

    const pieces = (this.partial[from] + text).split("\n");

    this.partial[from] = "";

    for (const line of pieces.slice(0, -1)) this.record(from, line);

    // A line without its end yet; only its start is ever shown.
    this.partial[from] = shorten(pieces[pieces.length - 1], MAX_LINE_CHARS + 1);
  }

  /** Both sides have ended: record what they wrote without a final line break. */
  end(): void {
    for (const side of ["solution", "interactor"] as const) {
      this.partial[side] += this.decoders[side].end();
      this.endLine(side);
    }
  }

  private endLine(side: Side): void {
    if (this.partial[side]) {
      this.record(side, this.partial[side]);
      this.partial[side] = "";
    }
  }

  private record(from: Side, line: string): void {
    if (this.lines.length >= MAX_TRANSCRIPT_LINES) {
      this.omitted += 1;
      return;
    }

    this.lines.push({ from, text: shorten(line.replace(/\r$/, ""), MAX_LINE_CHARS) });
  }
}

/** What happened to each side, besides its result. */
export type PairEnding = {
  /** The side that ended first, by itself or by its own limits. */
  first: Side;
  /** Sides killed because they did not end within a second of the other. */
  killed: Record<Side, boolean>;
};

function describeEnd(result: ExecResult): string {
  switch (result.verdict) {
    case "time_limit":
      return "ran out of time";
    case "memory_limit":
      return "used too much memory";
    case "output_limit":
      return "printed too much";
    default:
      return result.exitCode === null
        ? `was killed (${result.signal || "no exit code"})`
        : `exited with code ${result.exitCode}`;
  }
}

/** Why the interactor did not accept, from what it printed to stderr or how it ended. */
function interactorMessage(interactor: ExecResult): string {
  const said = interactor.stderr.trim();

  return said ? shorten(said, MAX_MESSAGE_CHARS) : `The interactor ${describeEnd(interactor)}.`;
}

/**
 * The verdict of an interactive test from how both sides ended. A side that
 * failed first is blamed: an interactor that rejects first gives a wrong
 * answer even though the solution then crashes on the closed input, and a
 * solution that crashes first gives its own verdict. Otherwise the
 * interactor's exit code decides.
 */
export function interactiveVerdict(
  solution: ExecResult,
  interactor: ExecResult,
  ending: PairEnding
): { verdict: TestVerdict; message?: string } {
  if (ending.first === "interactor" && interactor.verdict !== "ok" && !ending.killed.interactor) {
    return { verdict: "wrong_answer", message: interactorMessage(interactor) };
  }

  if (solution.verdict !== "ok" && !ending.killed.solution) {
    if (solution.verdict === "time_limit" && ending.first === "interactor" && interactor.verdict === "ok") {
      return { verdict: "time_limit", message: SOLUTION_LINGERED };
    }

    if (solution.verdict !== "time_limit" || ending.first !== "solution") {
      return { verdict: solution.verdict as TestVerdict };
    }

    // The solution's timer went off while the interactor still ran: if the
    // solution hardly used the CPU, both were waiting for input.
    const cpu = solution.cpuTimeMs;

    if (cpu === undefined) {
      return {
        verdict: "time_limit",
        message:
          "The solution ran out of time while the interactor was still running. If both were waiting for each other, a missing flush is the usual cause.",
      };
    }

    return cpu <= Math.max(100, solution.wallTimeMs * IDLE_CPU_SHARE)
      ? { verdict: "time_limit", message: MISSING_FLUSH_MESSAGE }
      : { verdict: "time_limit" };
  }

  if (ending.killed.interactor) {
    return {
      verdict: "wrong_answer",
      message:
        "The solution ended, but the interactor did not finish within a second: it may still be waiting for output.",
    };
  }

  if (interactor.verdict !== "ok") {
    return { verdict: "wrong_answer", message: interactorMessage(interactor) };
  }

  if (ending.killed.solution) return { verdict: "time_limit", message: SOLUTION_LINGERED };

  return { verdict: "accepted" };
}

export type InteractiveTestOutcome =
  | { kind: "done"; testCase: TestCaseResult }
  /** The job was stopped while the test ran. */
  | { kind: "stopped" }
  | { kind: "system_error"; reason: string };

/**
 * Run one test: start both programs, connect them, wait for both to end
 * (killing one that outlives the other by a second) and judge.
 */
export async function runInteractiveTest(
  job: Job,
  options: {
    test: SampleTest;
    programs: Record<Side, BuiltProgram>;
    /** The workspace folder each program runs in. */
    dirs: Record<Side, string>;
    limits: Record<Side, StepLimits>;
  }
): Promise<InteractiveTestOutcome> {
  const { test, programs, dirs, limits } = options;
  // A folder without tests: the interactor gets an empty file to read.
  const input = test.inputPath
    ? job.programPath(test.inputPath)
    : job.executor.sandboxed || process.platform !== "win32"
      ? "/dev/null"
      : "NUL";
  const started: Record<Side, StartedProcess> = {
    solution: job.start(programs.solution, { dir: dirs.solution, limits: limits.solution }),
    interactor: job.start(programs.interactor, { dir: dirs.interactor, args: [input], limits: limits.interactor }),
  };
  const transcript = new Transcript();
  const ended: Record<Side, boolean> = { solution: false, interactor: false };
  const killed: Record<Side, boolean> = { solution: false, interactor: false };
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const order: { first?: Side } = {};

  for (const side of ["solution", "interactor"] as const) {
    const other: Side = side === "solution" ? "interactor" : "solution";

    started[side].stdout.on("data", (chunk: Buffer) => transcript.add(side, chunk));
    // When one side's output ends, the other's input is closed with it.
    started[side].stdout.pipe(started[other].stdin);
  }

  const watch = (side: Side): Promise<ExecResult> => {
    const other: Side = side === "solution" ? "interactor" : "solution";

    return started[side].result.then((result) => {
      ended[side] = true;
      order.first ??= side;

      // The other side has a second to notice and finish by itself.
      if (!started[other].stdin.writableEnded) started[other].stdin.end();

      timers.push(
        setTimeout(() => {
          if (ended[other]) return;

          killed[other] = true;
          started[other].kill();
        }, INTERACTIVE_GRACE_MS)
      );

      return result;
    });
  };

  const [solution, interactor] = await Promise.all([watch("solution"), watch("interactor")]);

  for (const timer of timers) clearTimeout(timer);

  transcript.end();

  if (solution.stopped || interactor.stopped) return { kind: "stopped" };

  for (const [side, result] of [
    ["solution", solution],
    ["interactor", interactor],
  ] as const) {
    if (result.verdict === "system_error") {
      return { kind: "system_error", reason: result.systemError || `The ${side} could not be started.` };
    }
  }

  const { verdict, message } = interactiveVerdict(solution, interactor, {
    first: order.first ?? "solution",
    killed,
  });

  return {
    kind: "done",
    testCase: {
      name: test.name,
      inputPath: test.inputPath,
      ...(test.answerPath ? { answerPath: test.answerPath } : {}),
      verdict,
      ...(message ? { message } : {}),
      ...(solution.cpuTimeMs !== undefined ? { cpuTimeMs: solution.cpuTimeMs } : {}),
      wallTimeMs: solution.wallTimeMs,
      ...(solution.memoryKb !== undefined ? { memoryKb: solution.memoryKb } : {}),
      exitCode: solution.exitCode,
      // What the solution wrote is in the transcript; this is for clients
      // that show outputs, up to the usual run output limit.
      stdout: shorten(solution.stdout, job.limits.run.outputBytes),
      stderr: solution.stderr,
      transcript: transcript.lines,
      ...(transcript.omitted ? { transcriptOmitted: transcript.omitted } : {}),
    },
  };
}
