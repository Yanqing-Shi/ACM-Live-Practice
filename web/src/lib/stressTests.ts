import type { StressOutcome, StressProgressMessage, StressRun } from "../protocol";
import { isRunnablePath } from "./language";

/** What the generator and the brute force are, for tooltips and empty states. */
export const STRESS_HINT =
  "A stress test needs two more programs next to the solution: gen.py (or gen.cpp, …) prints one random input and uses its first argument as the random seed; brute.py (or brute.cpp, …) is a simple, slow solution you trust.";

/** Tried in this order for `gen.*` and `brute.*`, as the server does. */
const EXTENSIONS = ["cpp", "c", "py", "java", "kt"];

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

/** Files that can be run, the solution's folder first, for choosing a program. */
export function runnableFiles(files: ReadonlyArray<{ path: string }>, solutionPath: string): string[] {
  const dir = folderOf(solutionPath);
  const near = (path: string) => (folderOf(path) === dir ? 0 : 1);

  return files
    .map((file) => file.path)
    .filter((path) => isRunnablePath(path) && path !== solutionPath)
    .sort((a, b) => near(a) - near(b) || a.localeCompare(b));
}

const OUTCOME_LABELS: Record<StressOutcome, string> = {
  running: "Stress testing",
  no_difference: "No difference",
  difference: "Difference found",
  solution_failed: "Solution failed",
  generator_failed: "Generator failed",
  brute_failed: "Brute force failed",
  compile_error: "Compile error",
  stopped: "Stopped",
  rejected: "Not run",
  system_error: "System error",
};

export function stressOutcomeLabel(outcome: StressOutcome): string {
  return OUTCOME_LABELS[outcome];
}

/** Which badge style an outcome uses: the same ones as run statuses. */
export function stressTone(outcome: StressOutcome): "ok" | "bad" | "busy" | "neutral" {
  switch (outcome) {
    case "running":
      return "busy";
    case "no_difference":
      return "ok";
    case "stopped":
    case "rejected":
      return "neutral";
    default:
      return "bad";
  }
}

export function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

function runs(count: number): string {
  return `${count} run${count === 1 ? "" : "s"}`;
}

/** How far a stress test got, such as "120 runs in 3.2 s of 10.0 s". */
export function stressProgressText(run: StressRun): string {
  return `${runs(run.iterations)} in ${formatSeconds(run.elapsedMs)} of ${formatSeconds(run.budgetMs)}`;
}

/** Whether a saved failing case is worth pointing at: it is a finding. */
export function stressFoundCase(run: StressRun): boolean {
  return (run.outcome === "difference" || run.outcome === "solution_failed") && Boolean(run.savedPaths?.length);
}

/**
 * The room's stress test from a room update. Progress messages can be ahead
 * of the room's copy, so a running search keeps the larger counts.
 */
export function mergeStressRun(local: StressRun | undefined, incoming: StressRun | undefined): StressRun | undefined {
  if (!incoming || !local || local.id !== incoming.id || incoming.outcome !== "running") return incoming;

  return {
    ...incoming,
    iterations: Math.max(local.iterations, incoming.iterations),
    elapsedMs: Math.max(local.elapsedMs, incoming.elapsedMs),
  };
}

/** A progress message for the room's running stress test; others are ignored. */
export function applyStressProgress(run: StressRun | undefined, message: StressProgressMessage): StressRun | undefined {
  if (!run || run.id !== message.runId || run.outcome !== "running") return run;
  if (message.iterations < run.iterations) return run;

  return { ...run, iterations: message.iterations, elapsedMs: message.elapsedMs };
}
