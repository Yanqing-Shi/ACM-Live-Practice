// Stress testing: run a generator with a seed, feed what it prints to a
// brute-force solution and to the solution, compare their outputs, and go on
// with the next seed until they differ or something else ends the search.
// The search is one job: the three programs are built once (and kept by the
// compile cache), and between iterations the job gives its runner to a room
// that is waiting. Live progress goes to clients with capability "stress";
// everyone gets the room's `stressRun` and a readable summary in a final
// `run_result`.
import { randomInt } from "crypto";
import path from "path";
import { ROOM_LIMITS, workspaceSize } from "./limits";
import { checkRunConfig, runOptionsFor } from "./runConfig";
import { compileFailureOutput, profileLine, seconds, syncNotes } from "./runner";
import {
  appendRunRecord,
  createId,
  languageFor,
  notStartedResult,
  resolveRunner,
  runJob,
  runSource,
  snapshotFiles,
  stopLabel,
  type Job,
  type RunnerDeps,
} from "./runJob";
import { clipText } from "./runTests";
import type { BuiltProgram } from "./sandbox/build";
import type { ExecResult } from "./sandbox/executor";
import { describeProfile, type SupportedLanguage } from "./sandbox/languages";
import type { StepLimits } from "./sandbox/limits";
import { compareOutputs, describeDifference } from "./sampleTests";
import type {
  FileItem,
  Room,
  RunResultMessage,
  RunStatus,
  StressOutcome,
  StressProgressMessage,
  StressRun,
  TestDifference,
} from "./types";
import { mergeSyncedFilesIntoRoom } from "./workspace";

export const DEFAULT_STRESS_BUDGET_MS = 10_000;
/** A shorter budget is raised to this. */
const MIN_STRESS_BUDGET_MS = 100;
/** CPU time each run of the generator may use. */
const GENERATOR_TIME_MS = 2000;
/** Progress is sent at most this often. */
const PROGRESS_INTERVAL_MS = 250;
/** Each block of input or output in the text summary. */
const SUMMARY_BLOCK = 2000;
const MAX_DETAIL = 1000;

/** Extensions tried for `gen.*` and `brute.*`, in this order. */
const PROGRAM_EXTENSIONS = ["cpp", "c", "py", "java", "kt"];

/** The failing case is saved under these names, next to the solution. */
export const STRESS_FILE_NAMES = { input: "stress.in", answer: "stress.ans", output: "stress.out" };

type Role = "generator" | "brute" | "solution";

const ROLE_NAMES: Record<Role, string> = {
  generator: "generator",
  brute: "brute force",
  solution: "solution",
};

export type StressRequest = {
  solutionPath?: string;
  generatorPath?: string;
  brutePath?: string;
  seed?: number;
  budgetMs?: number;
};

export type StressRunOptions = {
  /** "queued" and "running" results, for every member. */
  onProgress?: (message: RunResultMessage) => void;
  /** Iterations so far, a few times a second, for members with capability "stress". */
  onStressProgress?: (message: StressProgressMessage) => void;
  /** Stops the search; the iteration in progress is not counted. */
  signal?: AbortSignal;
};

export type PreparedStressRun = {
  ok: true;
  /** Already the room's `stressRun`, with outcome "running". */
  run: StressRun;
  start(options?: StressRunOptions): Promise<RunResultMessage>;
};

/** The budget ran out: passed to the job's signal, like a `StopReason`. */
type BudgetSpent = { budgetSpent: true };

function folderOf(filePath: string): string {
  return path.posix.dirname(filePath);
}

function inFolder(dir: string, name: string): string {
  return dir === "." ? name : `${dir}/${name}`;
}

/**
 * `gen.*` or `brute.*` directly next to the solution: the first that exists
 * of `<name>.cpp`, `.c`, `.py`, `.java` and `.kt`.
 */
export function findStressProgram(
  files: ReadonlyArray<{ path: string }>,
  solutionPath: string,
  name: "gen" | "brute"
): string | undefined {
  const paths = new Set(files.map((file) => file.path));
  const dir = folderOf(solutionPath);

  return PROGRAM_EXTENSIONS.map((extension) => inFolder(dir, `${name}.${extension}`)).find((candidate) =>
    paths.has(candidate)
  );
}

function withTime(base: StepLimits, cpuMs: number, outputBytes = base.outputBytes): StepLimits {
  // The same wall-clock allowance as the run limits: twice the CPU time and a second.
  return { ...base, cpuMs, wallMs: cpuMs * 2 + 1000, outputBytes };
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/** How a program failed, as the end of a sentence. */
function failureText(result: ExecResult, limits: StepLimits, role: Role): string {
  switch (result.verdict) {
    case "time_limit":
      return `it ran out of time (${seconds(limits.cpuMs)} s)`;
    case "memory_limit":
      return `it used more than ${limits.memoryMb} MB`;
    case "output_limit":
      return role === "generator"
        ? `it printed more than ${Math.round(limits.outputBytes / 1024)} KiB, the most a room file may hold`
        : `it printed more than ${Math.round(limits.outputBytes / 1024)} KiB`;
    default:
      return result.exitCode === null
        ? `it was killed (${result.signal || "no exit code"})`
        : `it exited with code ${result.exitCode}`;
  }
}

function block(title: string, text: string): string {
  const body = text ? clipText(text, SUMMARY_BLOCK) : "(empty)";

  return `${title}:\n${body}${body.endsWith("\n") ? "" : "\n"}\n`;
}

/**
 * Why the room cannot take these files, or null when it can. The same limits
 * as `mergeSyncedFilesIntoRoom`, checked for all of them first, so that the
 * failing case is saved whole or not at all: a new `stress.in` beside the
 * last search's `stress.ans` would be a wrong sample test.
 */
function roomRefusal(room: Room, files: readonly FileItem[]): string | null {
  const before = workspaceSize(room.files);
  let size = before;
  let count = room.files.length;

  for (const file of files) {
    if (file.content.length > ROOM_LIMITS.maxFileSize) {
      return `${file.path} would be larger than ${ROOM_LIMITS.maxFileSize} characters, the most a room file may hold`;
    }

    if (room.folders.includes(file.path)) return `there is a folder named ${file.path}`;

    const existing = room.files.find((item) => item.path === file.path);

    size += file.content.length - (existing?.content.length ?? 0);
    if (!existing) count += 1;
  }

  if (count > ROOM_LIMITS.maxFiles) return `the room already has the most files it may hold (${ROOM_LIMITS.maxFiles})`;
  if (size > before && size > ROOM_LIMITS.maxWorkspaceSize) return "the room's files would pass its size limit";

  return null;
}

/**
 * Set up a stress test: find the three programs and make the room's
 * `stressRun` show that it is about to run. Nothing waits here, so the room
 * update sent when the job starts already includes it. A request that
 * cannot run is refused with the reason, and nothing changes.
 */
export function prepareStressRun(
  room: Room,
  userName: string,
  request: StressRequest = {},
  deps: RunnerDeps = {}
): PreparedStressRun | { ok: false; reason: string } {
  const runner = resolveRunner(deps);
  const { limits } = runner;
  const solutionPath = request.solutionPath ?? room.activeFilePath;

  if (!solutionPath) return { ok: false, reason: "Open the solution first." };

  // The programs and the job work on the same copy of the files.
  const files = snapshotFiles(room);
  // Kept with the run, so the solution can be restored as it was tested.
  const source = runSource(files, solutionPath);
  const exists = (filePath: string) => files.some((file) => file.path === filePath);
  const dir = folderOf(solutionPath);
  const folder = dir === "." ? "the top folder" : dir;

  if (!exists(solutionPath)) return { ok: false, reason: `File "${solutionPath}" not found.` };

  const generatorPath = request.generatorPath ?? findStressProgram(files, solutionPath, "gen");
  const brutePath = request.brutePath ?? findStressProgram(files, solutionPath, "brute");

  if (!generatorPath) {
    return {
      ok: false,
      reason: `No generator next to ${solutionPath}. Add one to ${folder}, such as gen.py or gen.cpp: it prints one random input, and uses its first argument as the random seed.`,
    };
  }

  if (!brutePath) {
    return {
      ok: false,
      reason: `No brute-force solution next to ${solutionPath}. Add one to ${folder}, such as brute.py or brute.cpp: a simple, slow solution you trust.`,
    };
  }

  const paths: Record<Role, string> = { generator: generatorPath, brute: brutePath, solution: solutionPath };

  for (const role of ["generator", "brute"] as const) {
    if (!exists(paths[role])) return { ok: false, reason: `File "${paths[role]}" not found.` };
  }

  if (new Set(Object.values(paths)).size < 3) {
    return { ok: false, reason: "The solution, the generator and the brute force must be three different files." };
  }

  const languages = {} as Record<Role, SupportedLanguage>;
  // All three programs are built and run with the room's run settings of
  // the moment the search was asked for.
  const config = { ...room.runConfig };
  const runOptions = runOptionsFor(deps);

  for (const role of ["solution", "generator", "brute"] as const) {
    try {
      languages[role] = languageFor(paths[role], runner.executor);
      checkRunConfig(languages[role], config, runOptions);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);

      return {
        ok: false,
        reason: `The ${ROLE_NAMES[role]}, ${paths[role]}, cannot run: ${why.replace(/\.$/, "")}.`,
      };
    }
  }

  const profile = describeProfile(languages.solution, config);

  const budgetMs = Math.round(
    Math.min(
      limits.stressMaxBudgetMs,
      Math.max(MIN_STRESS_BUDGET_MS, request.budgetMs ?? DEFAULT_STRESS_BUDGET_MS)
    )
  );
  // Small enough that seed + iterations stays a 32-bit int, as generators
  // often read it with atoi.
  const seed = request.seed ?? randomInt(1, 1_000_000_000);
  const run: StressRun = {
    id: createId("stress"),
    runner: userName,
    solutionPath,
    generatorPath,
    brutePath,
    startedAt: new Date().toISOString(),
    outcome: "running",
    seed,
    iterations: 0,
    elapsedMs: 0,
    budgetMs,
  };

  room.stressRun = run;

  // What each run of the three programs may use, known once they are built
  // (a debug build gets more memory, and the solution more time).
  let stepLimits: Record<Role, StepLimits>;

  /** End the room's stress run with an outcome. */
  function endRun(outcome: Exclude<StressOutcome, "running">, extra: Partial<StressRun> = {}): void {
    Object.assign(run, extra, { outcome, finishedAt: new Date().toISOString() });

    if (run.detail) run.detail = clipText(run.detail, MAX_DETAIL);
  }

  async function search(
    job: Job,
    stop: AbortSignal,
    budget: AbortController,
    onStressProgress: (message: StressProgressMessage) => void
  ): Promise<RunResultMessage> {
    let lastFailure: ExecResult | null = null;
    // Set when the search itself starts, after the builds.
    let loopStart: number | null = null;
    // The solution's time limit, known once it is built.
    let timeLimitMs: number | undefined = undefined;

    const header = (title: string) => `[Stress test by ${userName}: ${title}]\n`;
    const programLines = (): string => {
      const last = run.seed + Math.max(run.iterations - 1, 0);
      const seeds = run.iterations > 1 ? `seeds ${run.seed} to ${last}` : `seed ${run.seed}`;

      return (
        `Solution: ${solutionPath}\nBrute force: ${brutePath}\nGenerator: ${generatorPath} (${seeds})\n` +
        `Time: ${seconds(run.elapsedMs)} s of ${seconds(budgetMs)} s\n` +
        profileLine(profile, timeLimitMs) +
        (run.warning ? `Warning: ${run.warning}\n` : "") +
        "\n"
      );
    };

    /**
     * Record the end in the history and say it to everyone. Files the
     * programs wrote are copied back here, unless `sync` says it was done.
     */
    const finish = (
      status: RunStatus,
      output: string,
      summary: string,
      { stopped = false, sync = job.syncBack() }: { stopped?: boolean; sync?: { incomplete: boolean } } = {}
    ): RunResultMessage => {
      const text = output + syncNotes(undefined, sync.incomplete);
      const exitCode = lastFailure ? lastFailure.exitCode : status === "ok" ? 0 : null;
      const message: RunResultMessage = {
        type: "run_result",
        output: text,
        stdout: "",
        stderr: "",
        exitCode,
        timedOut: status === "time_limit",
        runner: userName,
        status,
        kind: "stress",
        profile,
        timeLimitMs,
        ...(stopped ? { stopped: true } : {}),
      };

      appendRunRecord(room, {
        runner: userName,
        filePath: solutionPath,
        language: languages.solution,
        startedAt: job.startedAt,
        finishedAt: new Date().toISOString(),
        output: text,
        stdout: "",
        stderr: "",
        exitCode,
        timedOut: message.timedOut,
        // The solution reads generated input.
        stdinMode: "file",
        stdinContent: "",
        status,
        kind: "stress",
        summary,
        profile,
        timeLimitMs,
        ...(stopped ? { stopped: true } : {}),
      }, source);

      return message;
    };

    const systemError = (result: ExecResult): RunResultMessage => {
      const reason = result.systemError || "The sandbox could not start a program.";

      endRun("system_error", { detail: reason });
      return finish("system_error", `[Run system error]\n${reason}\n`, "system error");
    };

    /** The job's signal fired: Stop, or the budget is spent. */
    const endedEarly = (): RunResultMessage => {
      run.elapsedMs = loopStart === null ? 0 : Math.min(Date.now() - loopStart, budgetMs);

      const runs = plural(run.iterations, "run");

      if (stop.aborted) {
        const label = stopLabel(job.signal);

        endRun("stopped", { detail: `${label} after ${runs}.` });
        return finish(
          "runtime_error",
          `[${label}]\nStress test: no difference in ${runs} before it was stopped.\n` + programLines(),
          `stopped after ${runs}`,
          { stopped: true }
        );
      }

      endRun("no_difference", { detail: `No difference in ${runs}.` });
      return finish("ok", header(`no difference in ${runs}`) + programLines(), `no difference in ${runs}`);
    };

    /** The generator or the brute force failed: report it, save nothing. */
    const programFailed = (role: "generator" | "brute", seed: number, result: ExecResult, input?: string) => {
      const name = ROLE_NAMES[role];
      const reason = `${paths[role]} failed on seed ${seed}: ${failureText(result, stepLimits[role], role)}.`;
      let output = header(`the ${name} failed on seed ${seed}`) + programLines() + `${reason}\n\n`;

      lastFailure = result;
      endRun(role === "generator" ? "generator_failed" : "brute_failed", { failingSeed: seed, detail: reason });

      if (input !== undefined) output += block("Input", input);
      if (result.stdout) output += block(`Output of the ${name}`, result.stdout);
      if (result.stderr) output += block(`stderr of the ${name}`, result.stderr);

      return finish(result.verdict, output, `${name} failed on seed ${seed}`);
    };

    /** A difference, or the solution failed: a finding, saved as a test. */
    const found = (
      seed: number,
      input: string,
      answer: string,
      solution: ExecResult,
      difference: TestDifference | null
    ): RunResultMessage => {
      const outcome = difference ? "difference" : "solution_failed";
      const what = difference
        ? describeDifference(difference)
        : `The solution failed: ${failureText(solution, stepLimits.solution, "solution")}.`;
      // Copied back first, so a file a program happened to write under the
      // same name cannot replace the saved case.
      const sync = job.syncBack();
      const saved: FileItem[] = [
        { path: inFolder(dir, STRESS_FILE_NAMES.input), content: input },
        { path: inFolder(dir, STRESS_FILE_NAMES.answer), content: answer },
        { path: inFolder(dir, STRESS_FILE_NAMES.output), content: solution.stdout },
      ];
      const refusal = roomRefusal(room, saved);
      const savedText = refusal
        ? `The failing case was not saved: ${refusal}.`
        : `Saved as ${saved[0].path} (the input), ${saved[1].path} (the brute force's output) and ${saved[2].path} (the solution's output). Run tests to check a fix: ${STRESS_FILE_NAMES.input} with ${STRESS_FILE_NAMES.answer} is a sample test.`;

      // The room's limits were checked for all three just now.
      if (!refusal && mergeSyncedFilesIntoRoom(room, saved) > 0) {
        throw new Error("The failing case could not be saved in the room.");
      }

      if (!difference) lastFailure = solution;

      endRun(outcome, {
        failingSeed: seed,
        ...(refusal ? {} : { savedPaths: saved.map((file) => file.path) }),
        detail: `Seed ${seed}: ${what}${refusal ? ` ${savedText}` : ""}`,
      });

      let output =
        header(difference ? `the outputs differ on seed ${seed}` : `the solution failed on seed ${seed}`) +
        programLines() +
        `Seed ${seed}: ${what}\n${savedText}\n\n`;

      output += block("Input", input);
      output += block("Output of the brute force", answer);
      output += block("Output of the solution", solution.stdout);

      if (solution.stderr) output += block("stderr of the solution", solution.stderr);

      return finish(
        difference ? "ok" : solution.verdict,
        output,
        difference ? `difference at seed ${seed}` : `solution failed on seed ${seed}`,
        { sync }
      );
    };

    job.progress(
      `[Stress test by ${userName}: building ${generatorPath}, ${brutePath} and ${solutionPath}...]\n`
    );

    const built = {} as Record<Role, BuiltProgram>;

    for (const role of ["generator", "brute", "solution"] as const) {
      const build = await job.build(paths[role], languages[role]);

      if (build.ok) {
        built[role] = build.program;
        continue;
      }

      const compile = build.compile;

      if (compile.stopped) return endedEarly();
      if (compile.verdict === "system_error") return systemError(compile);

      const compilerSays = (compile.stderr || compile.stdout || "").trim();

      endRun("compile_error", {
        detail: `${paths[role]} did not compile.${compilerSays ? `\n${compilerSays}` : ""}`,
      });
      return finish(
        "compile_error",
        compileFailureOutput(compile, describeProfile(languages[role], config)).replace(
          "[Compile failed]\n",
          `[Compile failed]\n${paths[role]} did not compile.\n`
        ),
        `${path.posix.basename(paths[role])} did not compile`
      );
    }

    stepLimits = {
      // Its output becomes stress.in, so it must fit in a room file.
      generator: withTime(built.generator.limits, GENERATOR_TIME_MS, ROOM_LIMITS.maxFileSize),
      // A brute force is slow by design: the most time a room may choose
      // (RUN_TIME_LIMIT_MAX_MS).
      brute: withTime(built.brute.limits, limits.maxRunCpuMs),
      // The room's time limit, as in a run.
      solution: built.solution.limits,
    };
    timeLimitMs = stepLimits.solution.cpuMs;

    // The budget is for the search itself, not for compiling or the queue.
    loopStart = Date.now();

    const budgetTimer = setTimeout(() => budget.abort({ budgetSpent: true } satisfies BudgetSpent), budgetMs);
    let lastProgress = loopStart;
    let previousInput: string | null = null;

    try {
      for (let index = 0; ; index++) {
        if (index > 0) {
          await job.yieldSlot();
          // Programs that end at once must not keep timers and messages
          // (such as Stop) waiting: the loop gives the event loop a turn.
          await new Promise((resolve) => setImmediate(resolve));
        }

        // The timer kills a program the budget runs out on; this check ends
        // the search between programs even if the timer is late.
        if (Date.now() - loopStart >= budgetMs) return endedEarly();

        const seed = run.seed + index;
        const generated = await job.execute(built.generator, {
          dir: folderOf(paths.generator),
          stdin: "",
          args: [String(seed)],
          limits: stepLimits.generator,
        });

        if (generated.stopped) return endedEarly();
        if (generated.verdict === "system_error") return systemError(generated);
        if (generated.verdict !== "ok") return programFailed("generator", seed, generated);

        const input = generated.stdout;

        if (input === previousInput && !run.warning) {
          run.warning = `${paths.generator} printed the same input for seeds ${seed - 1} and ${seed}. Does it seed its random numbers with its first argument? One seeded from the clock repeats within a second.`;
        }

        previousInput = input;

        const brute = await job.execute(built.brute, {
          dir: folderOf(paths.brute),
          stdin: input,
          limits: stepLimits.brute,
        });

        if (brute.stopped) return endedEarly();
        if (brute.verdict === "system_error") return systemError(brute);
        if (brute.verdict !== "ok") return programFailed("brute", seed, brute, input);

        const solution = await job.execute(built.solution, { dir, stdin: input, limits: stepLimits.solution });

        if (solution.stopped) return endedEarly();
        if (solution.verdict === "system_error") return systemError(solution);

        run.iterations = index + 1;
        run.elapsedMs = Date.now() - loopStart;

        if (solution.verdict !== "ok") return found(seed, input, brute.stdout, solution, null);

        const comparison = compareOutputs(brute.stdout, solution.stdout);

        if (!comparison.ok) return found(seed, input, brute.stdout, solution, comparison.difference);

        if (Date.now() - lastProgress >= PROGRESS_INTERVAL_MS) {
          lastProgress = Date.now();
          onStressProgress({
            type: "stress_progress",
            runId: run.id,
            iterations: run.iterations,
            elapsedMs: run.elapsedMs,
          });
        }
      }
    } finally {
      clearTimeout(budgetTimer);
    }
  }

  async function start(options: StressRunOptions = {}): Promise<RunResultMessage> {
    const stop = options.signal ?? new AbortController().signal;
    const budget = new AbortController();
    // The job stops for either: Stop (whose reason says who), or the budget.
    const signal = AbortSignal.any([stop, budget.signal]);

    try {
      const outcome = await runJob(
        runner,
        { room, userName, files, config, onProgress: options.onProgress, signal, kind: "stress" },
        (job) => search(job, stop, budget, options.onStressProgress ?? (() => {}))
      );

      if (!outcome.ok) {
        endRun(outcome.stopped ? "stopped" : "rejected", {
          detail: outcome.stopped ? `${outcome.reason} before it started.` : outcome.reason,
        });
        return notStartedResult(userName, outcome, "stress");
      }

      return outcome.value;
    } catch (error) {
      // The room must not show a search that is still going when it is not.
      if (run.outcome === "running") {
        endRun("system_error", { detail: error instanceof Error ? error.message : String(error) });
      }

      throw error;
    }
  }

  return { ok: true, run, start };
}
