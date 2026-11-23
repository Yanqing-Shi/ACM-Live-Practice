import type { TestCaseResult, TestDifference, TestRun, TestVerdict } from "../protocol";

/** The Run button's input file, which is a test only together with an answer file. */
const RUN_INPUT_NAME = "input";

/** How sample tests are named, for tooltips and empty states. */
export const TEST_NAMING_HINT =
  "Tests are files next to the solution: 1.in with the input and 1.ans with the expected output (2.in and 2.ans, and so on).";

/** What makes the tests interactive, for tooltips and empty states. */
export const INTERACTIVE_HINT =
  "With an interactor next to the solution (interactor.py, interactor.cpp, …), the tests are interactive: the interactor gets each test's .in file as its first argument, talks to the solution through their standard input and output, and accepts with exit code 0.";

/** Extensions an interactor may have, in the order the server looks for them. */
const PROGRAM_EXTENSIONS = ["cpp", "c", "py", "java", "kt"];

/**
 * The interactor of a solution, `interactor.*` next to it, as the server
 * finds it; undefined when there is none or the file is the interactor.
 */
export function findInteractor(
  files: ReadonlyArray<{ path: string }>,
  solutionPath: string
): string | undefined {
  const dir = folderOf(solutionPath);
  const paths = new Set(files.map((file) => file.path));
  const found = PROGRAM_EXTENSIONS.map((extension) => `${dir ? `${dir}/` : ""}interactor.${extension}`).find(
    (candidate) => paths.has(candidate)
  );

  return found === solutionPath ? undefined : found;
}

function folderOf(path: string): string {
  const slash = path.lastIndexOf("/");

  return slash < 0 ? "" : path.slice(0, slash);
}

/**
 * Whether the solution's folder has at least one sample test: a `<name>.in`
 * file directly next to it, where `input.in` counts only with `input.ans`.
 * The server applies the same rule when it runs them.
 */
export function hasSampleTests(
  files: ReadonlyArray<{ path: string }>,
  solutionPath: string
): boolean {
  const dir = folderOf(solutionPath);
  const prefix = dir ? `${dir}/` : "";
  const names = new Set<string>();

  for (const file of files) {
    const name = file.path.startsWith(prefix) ? file.path.slice(prefix.length) : "";

    if (name && !name.includes("/")) names.add(name);
  }

  for (const name of names) {
    if (!name.endsWith(".in") || name.length <= ".in".length) continue;

    const base = name.slice(0, -".in".length);

    if (base !== RUN_INPUT_NAME || names.has(`${base}.ans`)) return true;
  }

  return false;
}

const VERDICT_LABELS: Record<TestVerdict, string> = {
  accepted: "Accepted",
  wrong_answer: "Wrong answer",
  no_answer: "No answer file",
  runtime_error: "Runtime error",
  time_limit: "Time limit",
  memory_limit: "Memory limit",
  output_limit: "Output limit",
  not_run: "Not run",
};

export function verdictLabel(testCase: Pick<TestCaseResult, "verdict" | "approximate">): string {
  return testCase.verdict === "accepted" && testCase.approximate
    ? "Accepted ≈"
    : VERDICT_LABELS[testCase.verdict];
}

/** Which badge style a verdict uses: the same ones as run statuses. */
export function verdictTone(verdict: TestVerdict): "ok" | "bad" | "neutral" {
  if (verdict === "accepted") return "ok";
  if (verdict === "no_answer" || verdict === "not_run") return "neutral";
  return "bad";
}

export function describeDifference(difference: TestDifference): string {
  switch (difference.kind) {
    case "different":
      return `Line ${difference.line}: expected "${difference.expected}", found "${difference.actual}".`;
    case "missing":
      return `The output ends too early: the answer goes on with "${difference.expected}" (answer line ${difference.expectedLine}).`;
    case "extra":
      return `Extra output at line ${difference.line}: "${difference.actual}" comes after the end of the answer.`;
  }
}

/** One sentence on how a test went, shown above its outputs. */
export function describeTest(testCase: TestCaseResult): string {
  // The server's own explanation, such as the interactor's complaint.
  if (testCase.message) return testCase.message;

  if (testCase.transcript && testCase.verdict === "accepted") return "The interactor accepted the solution.";
  if (testCase.transcript && testCase.verdict === "wrong_answer") return "The interactor rejected the solution.";

  switch (testCase.verdict) {
    case "accepted":
      return testCase.approximate
        ? "Accepted after ignoring letter case or numeric differences up to 1e-6."
        : "The output matches the expected output.";
    case "wrong_answer":
      return testCase.firstDifference
        ? describeDifference(testCase.firstDifference)
        : "The output differs from the expected output.";
    case "no_answer":
      return `The program finished, but there is no ${testCase.name}.ans to compare its output with.`;
    case "runtime_error":
      return testCase.exitCode === null
        ? "The program was killed."
        : `The program stopped with exit code ${testCase.exitCode}.`;
    case "time_limit":
      return "The program ran out of time.";
    case "memory_limit":
      return "The program used more memory than allowed.";
    case "output_limit":
      return "The program printed too much and was stopped.";
    case "not_run":
      return "This test did not run.";
  }
}

/** The line at the top of the Tests tab. */
export function testRunHeadline(run: TestRun): string {
  const ran = run.cases.filter((testCase) => testCase.verdict !== "not_run").length;

  switch (run.state) {
    case "running":
      return `Running tests: ${run.cases.length} of ${run.total} done`;
    case "finished":
      return run.stopped
        ? `Stopped after ${ran} of ${run.total} tests: ${run.passed} passed`
        : `${run.passed} of ${run.total} passed`;
    case "compile_error":
      return "Compile error";
    case "system_error":
      return ran > 0 ? `System error after ${ran} of ${run.total} tests` : "System error";
    case "rejected":
      return run.stopped ? "Stopped before it started" : "Not run";
  }
}

export function testRunTone(run: TestRun): "ok" | "bad" | "busy" | "neutral" {
  if (run.state === "running") return "busy";
  if (run.state === "rejected" || run.stopped) return "neutral";
  return run.state === "finished" && run.passed === run.total ? "ok" : "bad";
}

/** The test to show first: the first one that failed, else the first one. */
export function defaultTestIndex(run: TestRun): number {
  const failed = run.cases.findIndex(
    (testCase) => verdictTone(testCase.verdict) === "bad"
  );

  return failed >= 0 ? failed : run.cases.length > 0 ? 0 : -1;
}

export function formatTestTime(testCase: TestCaseResult): string {
  const ms = testCase.cpuTimeMs ?? testCase.wallTimeMs;

  return testCase.verdict === "not_run" || ms === undefined ? "" : `${ms} ms`;
}

export function formatTestMemory(testCase: TestCaseResult): string {
  return testCase.memoryKb === undefined ? "" : `${(testCase.memoryKb / 1024).toFixed(1)} MB`;
}
