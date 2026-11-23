// Sample test results: merging what the server sends, and what the Tests
// view shows. No `vscode` import: this is unit-tested with plain Node.
import type { TestCaseResult, TestCaseResultMessage, TestRun, TestVerdict } from "./protocol";

/** Scheme of the read-only documents that hold a test's actual output. */
export const TEST_OUTPUT_SCHEME = "icpc-test-output";

export const TEST_NAMING_HINT =
  "Tests are files next to the solution: 1.in with the input and 1.ans with the expected output.";

/** The Run button's input file, which is a test only together with an answer file. */
const RUN_INPUT_NAME = "input";

function countPassed(cases: readonly TestCaseResult[]): number {
  return cases.filter((testCase) => testCase.verdict === "accepted").length;
}

/**
 * The room's test run from a room update, keeping the tests this client got
 * live: those carry the whole output, the room update a shortened copy.
 */
export function mergeTestRun(local: TestRun | null, incoming: TestRun | undefined): TestRun | null {
  if (!incoming) return null;
  if (!local || local.id !== incoming.id) return incoming;

  const cases = incoming.cases.slice();

  local.cases.forEach((testCase, index) => {
    if (index <= cases.length) cases[index] = testCase;
  });

  return { ...incoming, cases, passed: countPassed(cases) };
}

/**
 * Add one finished test to the run. Returns the same run when the test
 * belongs to another run or would leave a gap; the next room update has it.
 */
export function applyTestCase(run: TestRun | null, message: TestCaseResultMessage): TestRun | null {
  if (!run || run.id !== message.runId || message.index > run.cases.length) return run;

  const cases = run.cases.slice();

  cases[message.index] = message.case;

  return { ...run, cases, passed: countPassed(cases) };
}

/** Whether the change is one the Tests view shows. */
export function sameTestRun(a: TestRun | null, b: TestRun | null): boolean {
  if (!a || !b) return a === b;

  return (
    a.id === b.id &&
    a.state === b.state &&
    a.cases.length === b.cases.length &&
    a.passed === b.passed &&
    a.finishedAt === b.finishedAt
  );
}

/**
 * Whether the solution's folder has at least one sample test: a `<name>.in`
 * file directly next to it, where `input.in` counts only with `input.ans`.
 * The server applies the same rule when it runs them.
 */
export function hasSampleTests(files: ReadonlyArray<{ path: string }>, solutionPath: string): boolean {
  const slash = solutionPath.lastIndexOf("/");
  const prefix = slash < 0 ? "" : solutionPath.slice(0, slash + 1);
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
  accepted: "accepted",
  wrong_answer: "wrong answer",
  no_answer: "no answer file",
  runtime_error: "runtime error",
  time_limit: "time limit",
  memory_limit: "memory limit",
  output_limit: "output limit",
  not_run: "not run",
};

export function verdictLabel(testCase: Pick<TestCaseResult, "verdict" | "approximate">): string {
  return testCase.verdict === "accepted" && testCase.approximate
    ? "accepted (approximately)"
    : VERDICT_LABELS[testCase.verdict];
}

/** Whether the program stopped before the end: it crashed or hit a limit. */
export function programFailed(verdict: TestVerdict): boolean {
  return (
    verdict === "runtime_error" ||
    verdict === "time_limit" ||
    verdict === "memory_limit" ||
    verdict === "output_limit"
  );
}

/** One sentence on how a test went. */
export function describeTest(testCase: TestCaseResult): string {
  const difference = testCase.firstDifference;

  switch (testCase.verdict) {
    case "accepted":
      return testCase.approximate
        ? "Accepted after ignoring letter case or numeric differences up to 1e-6."
        : "The output matches the expected output.";
    case "wrong_answer":
      if (!difference) return "The output differs from the expected output.";
      if (difference.kind === "different") {
        return `Line ${difference.line}: expected "${difference.expected}", found "${difference.actual}".`;
      }
      return difference.kind === "missing"
        ? `The output ends too early: the answer goes on with "${difference.expected}" (answer line ${difference.expectedLine}).`
        : `Extra output at line ${difference.line}: "${difference.actual}" comes after the end of the answer.`;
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

function usage(testCase: TestCaseResult): string[] {
  const ms = testCase.cpuTimeMs ?? testCase.wallTimeMs;
  const parts: string[] = [];

  if (testCase.verdict !== "not_run" && ms !== undefined) parts.push(`${ms} ms`);
  if (testCase.memoryKb !== undefined) parts.push(`${(testCase.memoryKb / 1024).toFixed(1)} MB`);

  return parts;
}

/** A line in the Tests view. Icons are codicon ids; colours are theme colour ids. */
export type TestViewItem =
  | {
      kind: "summary";
      label: string;
      description: string;
      tooltip: string;
      icon: string;
      color?: string;
    }
  | {
      kind: "test";
      runId: string;
      index: number;
      label: string;
      description: string;
      tooltip: string;
      icon: string;
      color?: string;
    }
  | { kind: "pending"; label: string; description: string; tooltip: string; icon: string; color?: string };

const PASSED = "testing.iconPassed";
const FAILED = "testing.iconFailed";
const SKIPPED = "testing.iconSkipped";

function summaryItem(run: TestRun): TestViewItem {
  const description = `${run.solutionPath} · ${run.runner}`;
  const extra = run.omitted ? `Only the first ${run.total} of ${run.total + run.omitted} tests were run.` : "";
  const tooltip = (lines: string[]) => [...lines, extra].filter(Boolean).join("\n");

  switch (run.state) {
    case "running":
      return {
        kind: "summary",
        label: `Running tests: ${run.cases.length} of ${run.total} done`,
        description,
        tooltip: tooltip([`${run.runner} is running the tests of ${run.solutionPath}.`]),
        icon: "loading~spin",
      };
    case "finished": {
      const all = run.passed === run.total;

      if (run.stopped) {
        const ran = run.cases.filter((testCase) => testCase.verdict !== "not_run").length;

        return {
          kind: "summary",
          label: `Stopped after ${ran} of ${run.total} tests: ${run.passed} passed`,
          description,
          tooltip: tooltip([run.message || "The run was stopped."]),
          icon: "debug-stop",
          color: SKIPPED,
        };
      }

      return {
        kind: "summary",
        label: `${run.passed} of ${run.total} passed`,
        description,
        tooltip: tooltip([
          `${run.runner} ran the tests of ${run.solutionPath}.`,
          run.compileCached ? "The compile was skipped: the code had not changed." : "",
        ]),
        icon: all ? "pass-filled" : "error",
        color: all ? PASSED : FAILED,
      };
    }
    case "compile_error":
      return {
        kind: "summary",
        label: "Compile error",
        description,
        tooltip: tooltip([(run.compileOutput || "").slice(0, 2000)]),
        icon: "error",
        color: FAILED,
      };
    case "system_error":
      return {
        kind: "summary",
        label: "System error",
        description,
        tooltip: tooltip([run.message || "The tests could not be run."]),
        icon: "warning",
        color: FAILED,
      };
    case "rejected":
      return {
        kind: "summary",
        label: run.stopped ? "Stopped before it started" : "Not run",
        description,
        tooltip: tooltip([run.message || "The server was too busy to run the tests."]),
        icon: run.stopped ? "debug-stop" : "circle-slash",
        color: SKIPPED,
      };
  }
}

function testIcon(verdict: TestVerdict): { icon: string; color: string } {
  if (verdict === "accepted") return { icon: "pass", color: PASSED };
  if (verdict === "no_answer") return { icon: "question", color: SKIPPED };
  if (verdict === "not_run") return { icon: "circle-slash", color: SKIPPED };
  return { icon: "error", color: FAILED };
}

/**
 * What the Tests view shows: a summary line, then one line per test, then a
 * line for the test that is running. Empty before the first run, so the
 * view's welcome text explains how to add tests.
 */
export function testViewItems(run: TestRun | null): TestViewItem[] {
  if (!run) return [];

  const items: TestViewItem[] = [summaryItem(run)];

  // After a compile error or a refusal no test ran; the summary says why.
  if (run.state === "compile_error" || run.state === "rejected") return items;

  run.cases.forEach((testCase, index) => {
    items.push({
      kind: "test",
      runId: run.id,
      index,
      label: `Test ${testCase.name}`,
      description: [verdictLabel(testCase), ...usage(testCase)].join(" · "),
      tooltip: `${describeTest(testCase)}\nClick to compare the expected and the actual output.`,
      ...testIcon(testCase.verdict),
    });
  });

  if (run.state === "running" && run.cases.length < run.total) {
    items.push({
      kind: "pending",
      label: `Running test ${run.cases.length + 1} of ${run.total}…`,
      description: "",
      tooltip: "",
      icon: "loading~spin",
    });
  }

  return items;
}

function section(title: string, text: string): string {
  return `${title}:\n${text ? (text.endsWith("\n") ? text : `${text}\n`) : "(empty)\n"}\n`;
}

/** A test's result as text, for the output panel. */
export function testResultText(testCase: TestCaseResult): string {
  const header = [`Test ${testCase.name}: ${verdictLabel(testCase)}`, ...usage(testCase)].join(" · ");
  let text = `${header}\n${describeTest(testCase)}\n\n`;

  text += `Input: ${testCase.inputPath}\n`;
  text += testCase.answerPath ? `Expected output: ${testCase.answerPath}\n\n` : "\n";
  text += section("stdout", testCase.stdout);

  if (testCase.stderr) text += section("stderr", testCase.stderr);

  return text;
}

/** Where a test's actual output document points: the run and the test. */
export function testOutputQuery(runId: string, index: number): string {
  return new URLSearchParams({ run: runId, test: String(index) }).toString();
}

export function parseTestOutputQuery(query: string): { runId: string; index: number } | null {
  const params = new URLSearchParams(query);
  const runId = params.get("run");
  const index = params.get("test") ?? "";

  return runId && /^\d+$/.test(index) ? { runId, index: Number(index) } : null;
}
