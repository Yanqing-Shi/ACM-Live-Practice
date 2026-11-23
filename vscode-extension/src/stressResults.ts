// Stress tests: finding the programs, merging what the server sends, and the
// text the extension shows. No `vscode` import: this is unit-tested with
// plain Node.
import type { StressOutcome, StressProgressMessage, StressRun } from "./protocol";

/** What the generator and the brute force are. */
export const STRESS_HINT =
  "A stress test needs two more programs next to the solution: gen.py (or gen.cpp, …) prints one random input and uses its first argument as the random seed; brute.py (or brute.cpp, …) is a simple, slow solution you trust.";

/** Tried in this order for `gen.*` and `brute.*`, as the server does. */
const EXTENSIONS = ["cpp", "c", "py", "java", "kt"];

const RUNNABLE = /\.(cpp|c|py|java|kt)$/;

function folderOf(path: string): string {
  const slash = path.lastIndexOf("/");

  return slash < 0 ? "" : path.slice(0, slash);
}

/**
 * The generator or brute force the server picks when none is named: the
 * first of `gen.cpp`, `gen.c`, `gen.py`, `gen.java`, `gen.kt` next to the
 * solution (and the same for `brute`).
 */
export function findStressProgram(
  files: ReadonlyArray<{ path: string }>,
  solutionPath: string,
  name: "gen" | "brute"
): string | undefined {
  const dir = folderOf(solutionPath);
  const paths = new Set(files.map((file) => file.path));

  return EXTENSIONS.map((extension) => `${dir ? `${dir}/` : ""}${name}.${extension}`).find((path) =>
    paths.has(path)
  );
}

/** Files that can be run, other than the solution, its folder first. */
export function runnableFiles(files: ReadonlyArray<{ path: string }>, solutionPath: string): string[] {
  const dir = folderOf(solutionPath);
  const near = (path: string) => (folderOf(path) === dir ? 0 : 1);

  return files
    .map((file) => file.path)
    .filter((path) => RUNNABLE.test(path) && path !== solutionPath)
    .sort((a, b) => near(a) - near(b) || a.localeCompare(b));
}

/**
 * The room's stress test from a room update. Progress messages can be ahead
 * of the room's copy, so a running search keeps the larger counts.
 */
export function mergeStressRun(local: StressRun | null, incoming: StressRun | undefined): StressRun | null {
  if (!incoming) return null;
  if (!local || local.id !== incoming.id || incoming.outcome !== "running") return incoming;

  return {
    ...incoming,
    iterations: Math.max(local.iterations, incoming.iterations),
    elapsedMs: Math.max(local.elapsedMs, incoming.elapsedMs),
  };
}

/** A progress message for the room's running stress test; others change nothing. */
export function applyStressProgress(run: StressRun | null, message: StressProgressMessage): StressRun | null {
  if (!run || run.id !== message.runId || run.outcome !== "running") return run;
  if (message.iterations < run.iterations) return run;

  return { ...run, iterations: message.iterations, elapsedMs: message.elapsedMs };
}

/** Whether the change is one worth telling listeners about. */
export function sameStressRun(a: StressRun | null, b: StressRun | null): boolean {
  if (!a || !b) return a === b;

  return a.id === b.id && a.outcome === b.outcome && a.iterations === b.iterations && a.finishedAt === b.finishedAt;
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

function runs(count: number): string {
  return `${count} run${count === 1 ? "" : "s"}`;
}

/** How far a stress test got, such as "120 runs, 3.2 s of 10.0 s". */
export function stressProgressText(run: StressRun): string {
  return `${runs(run.iterations)}, ${seconds(run.elapsedMs)} of ${seconds(run.budgetMs)}`;
}

const OUTCOME_LABELS: Record<StressOutcome, string> = {
  running: "stress testing",
  no_difference: "no difference",
  difference: "difference found",
  solution_failed: "the solution failed",
  generator_failed: "the generator failed",
  brute_failed: "the brute force failed",
  compile_error: "compile error",
  stopped: "stopped",
  rejected: "not run",
  system_error: "system error",
};

/** Whether the search found a case worth looking at: it was saved. */
export function stressFoundCase(run: StressRun): boolean {
  return (run.outcome === "difference" || run.outcome === "solution_failed") && Boolean(run.savedPaths?.length);
}

/** How a finished stress test went, in one line for a notification. */
export function stressOutcomeMessage(run: StressRun): string {
  const what = `Stress test of ${run.solutionPath}: ${OUTCOME_LABELS[run.outcome]} (${runs(run.iterations)})`;

  return run.detail ? `${what}. ${run.detail}` : `${what}.`;
}

/** The saved case's files: input, the brute force's answer and the solution's output. */
export function stressCaseFiles(run: StressRun): { input: string; answer: string; output: string } | null {
  const [input, answer, output] = run.savedPaths ?? [];

  return input && answer && output ? { input, answer, output } : null;
}
