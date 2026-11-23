// Sample tests as plain files: in the folder of the solution, every
// `<name>.in` is a test and `<name>.ans` its expected output. Pure functions,
// shared by the test runner and its tests.
import path from "path";
import type { TestDifference, TestVerdict } from "./protocol";

/** Tests run per run, at most; the rest of a larger folder is left out. */
export const MAX_SAMPLE_TESTS = 50;

/** The Run button's file input, which is a test only when it has an answer. */
const RUN_INPUT_NAME = "input";

export type SampleTest = {
  /** The input file's name without `.in`, such as "1". */
  name: string;
  inputPath: string;
  /** Absent when there is no `<name>.ans` beside the input. */
  answerPath?: string;
};

export type SampleTestSet = {
  /** At most `MAX_SAMPLE_TESTS`, in natural order. */
  tests: SampleTest[];
  /** How many tests the folder has; more than `tests.length` when capped. */
  found: number;
};

/** Extensions tried for a helper program next to a solution, in this order. */
const PROGRAM_EXTENSIONS = ["cpp", "c", "py", "java", "kt"];

/**
 * A helper program such as `gen.*` or `interactor.*` directly next to the
 * solution: the first that exists of `<name>.cpp`, `.c`, `.py`, `.java` and
 * `.kt`.
 */
export function findProgramNextTo(
  files: ReadonlyArray<{ path: string }>,
  solutionPath: string,
  name: string
): string | undefined {
  const paths = new Set(files.map((file) => file.path));
  const dir = path.posix.dirname(solutionPath);
  const prefix = dir === "." ? "" : `${dir}/`;

  return PROGRAM_EXTENSIONS.map((extension) => `${prefix}${name}.${extension}`).find((candidate) =>
    paths.has(candidate)
  );
}

/** Split into runs of digits and runs of other characters. */
function chunks(value: string): string[] {
  return value.match(/\d+|\D+/g) || [];
}

/** Compare runs of digits by the number they spell. */
function compareNumbers(a: string, b: string): number {
  const left = a.replace(/^0+(?=\d)/, "");
  const right = b.replace(/^0+(?=\d)/, "");

  if (left.length !== right.length) return left.length - right.length;
  if (left !== right) return left < right ? -1 : 1;
  return 0;
}

function compareChunks(a: string, b: string, foldCase: boolean): number {
  const left = chunks(a);
  const right = chunks(b);

  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const x = left[index];
    const y = right[index];

    if (/^\d/.test(x) && /^\d/.test(y)) {
      const order = compareNumbers(x, y);

      if (order !== 0) return order;
      continue;
    }

    const p = foldCase ? x.toLowerCase() : x;
    const q = foldCase ? y.toLowerCase() : y;

    if (p !== q) return p < q ? -1 : 1;
  }

  return left.length - right.length;
}

/**
 * Natural order: "2" before "10" and "a9" before "a10". Letter case only
 * decides between names that are otherwise equal, and so do leading zeros
 * ("1" before "01"), so the order is total.
 */
export function naturalCompare(a: string, b: string): number {
  return (
    compareChunks(a, b, true) ||
    compareChunks(a, b, false) ||
    a.length - b.length ||
    (a < b ? -1 : a > b ? 1 : 0)
  );
}

/**
 * The sample tests of a solution: the `.in` files directly in its folder,
 * each paired with the `.ans` file of the same name when there is one.
 * `input.in` is the Run button's input file and counts as a test only when
 * `input.ans` exists too.
 */
export function findSampleTests(
  files: ReadonlyArray<{ path: string }>,
  solutionPath: string
): SampleTestSet {
  const dir = path.posix.dirname(solutionPath);
  const prefix = dir === "." ? "" : `${dir}/`;
  const inFolder = new Set<string>();

  for (const file of files) {
    if (!file.path.startsWith(prefix)) continue;

    const name = file.path.slice(prefix.length);

    if (!name.includes("/")) inFolder.add(name);
  }

  const tests: SampleTest[] = [];

  for (const fileName of inFolder) {
    if (!fileName.endsWith(".in") || fileName.length <= ".in".length) continue;

    const name = fileName.slice(0, -".in".length);
    const hasAnswer = inFolder.has(`${name}.ans`);

    if (name === RUN_INPUT_NAME && !hasAnswer) continue;

    tests.push({
      name,
      inputPath: `${prefix}${fileName}`,
      ...(hasAnswer ? { answerPath: `${prefix}${name}.ans` } : {}),
    });
  }

  tests.sort((a, b) => naturalCompare(a.name, b.name));

  return { tests: tests.slice(0, MAX_SAMPLE_TESTS), found: tests.length };
}

// ---------------------------------------------------------------------------
// Comparing outputs
// ---------------------------------------------------------------------------

/** Absolute or relative difference accepted between two numbers. */
const NUMBER_TOLERANCE = 1e-6;
/** Tokens are shortened to this many characters in a reported difference. */
const MAX_REPORTED_TOKEN = 100;

type Token = { text: string; line: number };

/** Whitespace as judges see it: ASCII only. */
const SPACE = /[ \t\n\r\f\v]/;

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let line = 1;
  let start = -1;

  for (let index = 0; index <= text.length; index++) {
    const char = text[index];
    const isSpace = char === undefined || SPACE.test(char);

    if (!isSpace) {
      if (start < 0) start = index;
      continue;
    }

    if (start >= 0) {
      tokens.push({ text: text.slice(start, index), line });
      start = -1;
    }

    if (char === "\n") line += 1;
  }

  return tokens;
}

function lowerAscii(value: string): string {
  return value.replace(/[A-Z]/g, (char) => char.toLowerCase());
}

const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
const INTEGER = /^[+-]?\d+$/;

/**
 * Whether two different tokens still match approximately: equal apart from
 * the case of ASCII letters, or numbers within 1e-6, absolute or relative to
 * the expected value. Two integers must be equal: 1000000001 is not an
 * approximation of 1000000000, even though it is within 1e-6 relatively.
 */
function approximatelyEqual(expected: string, actual: string): boolean {
  if (lowerAscii(expected) === lowerAscii(actual)) return true;
  if (!NUMBER.test(expected) || !NUMBER.test(actual)) return false;
  if (INTEGER.test(expected) && INTEGER.test(actual)) return false;

  const want = Number(expected);
  const got = Number(actual);

  if (!Number.isFinite(want) || !Number.isFinite(got)) return false;

  // The factor absorbs binary rounding, so a difference of exactly 1e-6 in
  // the decimal text is accepted.
  const allowed = NUMBER_TOLERANCE * Math.max(1, Math.abs(want)) * (1 + 1e-9);

  return Math.abs(want - got) <= allowed;
}

function shorten(token: string): string {
  return token.length > MAX_REPORTED_TOKEN ? `${token.slice(0, MAX_REPORTED_TOKEN)}…` : token;
}

export type Comparison =
  | { ok: true; approximate: boolean }
  | { ok: false; difference: TestDifference };

/**
 * Compare a program's output with the expected output, token by token, with
 * whitespace as the only separator. Identical token lists pass. Lists of the
 * same length whose differing tokens all match approximately pass as
 * approximate. Anything else fails, with the first difference.
 */
export function compareOutputs(expected: string, actual: string): Comparison {
  const want = tokenize(expected);
  const got = tokenize(actual);
  const common = Math.min(want.length, got.length);
  let approximate = false;

  for (let index = 0; index < common; index++) {
    const a = want[index];
    const b = got[index];

    if (a.text === b.text) continue;

    if (approximatelyEqual(a.text, b.text)) {
      approximate = true;
      continue;
    }

    return {
      ok: false,
      difference: {
        kind: "different",
        line: b.line,
        expectedLine: a.line,
        expected: shorten(a.text),
        actual: shorten(b.text),
      },
    };
  }

  if (got.length < want.length) {
    const next = want[got.length];

    return {
      ok: false,
      difference: {
        kind: "missing",
        line: got.length > 0 ? got[got.length - 1].line : 1,
        expectedLine: next.line,
        expected: shorten(next.text),
      },
    };
  }

  if (got.length > want.length) {
    const extra = got[want.length];

    return {
      ok: false,
      difference: {
        kind: "extra",
        line: extra.line,
        expectedLine: want.length > 0 ? want[want.length - 1].line : 1,
        actual: shorten(extra.text),
      },
    };
  }

  return { ok: true, approximate };
}

/** The difference in one sentence, for text summaries. */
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

export const VERDICT_LABELS: Record<TestVerdict, string> = {
  accepted: "accepted",
  wrong_answer: "wrong answer",
  no_answer: "no answer file",
  runtime_error: "runtime error",
  time_limit: "time limit",
  memory_limit: "memory limit",
  output_limit: "output limit",
  not_run: "not run",
};
