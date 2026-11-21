// Reads what the Competitive Companion browser extension sends for a problem
// and plans the sample test files for it. No `vscode` import: this is
// unit-tested with plain Node.
//
// The format is documented at
// https://github.com/jmerle/competitive-companion#the-format (checked
// 2026-11-21). Only `name` and `tests` are needed here; the limits, the I/O
// settings and the rest are ignored.
//
// Samples become plain files in the convention "Run tests" uses: in one
// folder, `1.in` is a test's input and `1.ans` its expected output, then
// `2.in` and `2.ans`, and so on.
import type { RoomStateMessage } from "./protocol";
import { allFolders, entryKind } from "./roomModel";

/** "Run tests" runs at most this many tests in a folder. */
export const MAX_SAMPLE_TESTS = 50;
/** Longer names are cut, since they are only shown in messages. */
const MAX_NAME_LENGTH = 120;
/** Leaves room for "/50.ans" within the server's 200-character paths. */
const MAX_FOLDER_LENGTH = 180;

type Workspace = Pick<RoomStateMessage, "files" | "folders">;

export type SampleTest = { input: string; output: string };

export type CompanionProblem = {
  /** As the judge shows it, for example "A. Watermelon". */
  name: string;
  url: string;
  interactive: boolean;
  /** Always empty for an interactive problem. */
  tests: SampleTest[];
  /** How many problems Companion sent together: a whole contest, or 1. */
  batchSize: number;
  /** Companion's file-name-friendly form of the name, or "". */
  taskClass: string;
};

export type CompanionParseResult =
  | { ok: true; problem: CompanionProblem }
  | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Line endings become "\n", blank lines at the end are dropped, and any text
 * left ends with exactly one newline. Judges' pages differ in exactly these
 * ways, and none of them changes what a test means. Everything else, spaces
 * included, is kept as sent.
 */
export function normaliseSampleText(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");

  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();

  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

/** Check what Companion sent and keep what an import needs. */
export function parseCompanionProblem(data: unknown): CompanionParseResult {
  if (!isRecord(data)) return { ok: false, error: "The data is not a problem." };

  const fullName = typeof data.name === "string" ? data.name.trim() : "";

  if (!fullName) return { ok: false, error: "The problem has no name." };

  const name =
    fullName.length > MAX_NAME_LENGTH ? `${fullName.slice(0, MAX_NAME_LENGTH)}…` : fullName;
  const languages = isRecord(data.languages) ? data.languages : {};
  const java = isRecord(languages.java) ? languages.java : {};
  const batch = isRecord(data.batch) ? data.batch : {};
  const problem: CompanionProblem = {
    name,
    url: typeof data.url === "string" ? data.url : "",
    interactive: data.interactive === true,
    tests: [],
    batchSize: typeof batch.size === "number" && Number.isInteger(batch.size) && batch.size > 0 ? batch.size : 1,
    taskClass: typeof java.taskClass === "string" ? java.taskClass : "",
  };

  // The samples of an interactive problem are a conversation with the
  // judge's program, not an input and an output: nothing is taken from them.
  if (problem.interactive) return { ok: true, problem };

  if (!Array.isArray(data.tests)) {
    return { ok: false, error: `“${name}” came without its sample tests.` };
  }

  if (data.tests.length > MAX_SAMPLE_TESTS) {
    return {
      ok: false,
      error: `“${name}” has ${data.tests.length} sample tests; at most ${MAX_SAMPLE_TESTS} can be imported.`,
    };
  }

  for (const [index, test] of (data.tests as unknown[]).entries()) {
    if (!isRecord(test) || typeof test.input !== "string" || typeof test.output !== "string") {
      return { ok: false, error: `Sample ${index + 1} of “${name}” has no input or output text.` };
    }

    problem.tests.push({
      input: normaliseSampleText(test.input),
      output: normaliseSampleText(test.output),
    });
  }

  return { ok: true, problem };
}

/** A problem label before the name: "A. ", "E1. ", "D - " (AtCoder), "Problem C: ". */
const PROBLEM_LABEL = /^(?:problem\s+)?([a-z]\d{0,2})\s*[.:)\-–—]\s/i;

/**
 * A folder name for a problem: its label where the judge gives one ("A" for
 * "A. Watermelon"), otherwise its name run together ("WeirdAlgorithm").
 * Companion's `taskClass` is preferred for the latter because Companion
 * already turned Cyrillic names into Latin letters there.
 */
export function problemFolderName(problem: Pick<CompanionProblem, "name" | "taskClass">): string {
  const label = PROBLEM_LABEL.exec(problem.name);

  if (label) return label[1];

  const source = /[A-Za-z0-9]/.test(problem.taskClass) ? problem.taskClass : problem.name;
  const words = source.match(/[A-Za-z0-9]+/g) || [];
  const joined = words
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join("")
    .slice(0, 40);

  return joined || "problem";
}

/** The folder a room path is in; "" is the room's top folder. */
export function folderOf(path: string): string {
  const slash = path.lastIndexOf("/");

  return slash >= 0 ? path.slice(0, slash) : "";
}

function inFolder(folder: string, name: string): string {
  return folder ? `${folder}/${name}` : name;
}

export type FolderChoice = {
  /** Room path of the folder; "" is the room's top folder. */
  path: string;
  reason: "open file" | "problem" | "top" | "other";
  /** False for a folder that the import creates. */
  exists: boolean;
};

/**
 * The folders offered for a problem's samples, the default first. That is
 * the folder of the open file, where "Run tests" looks for tests. A whole
 * contest sent at once, or a room with no open file, wants a folder per
 * problem instead: one named after the problem, next to the open file's
 * folder.
 */
export function folderChoices(
  workspace: Workspace,
  openFile: string | null,
  problem: Pick<CompanionProblem, "name" | "taskClass" | "batchSize">
): FolderChoice[] {
  const folders = allFolders(workspace);
  const openFolder = openFile === null ? null : folderOf(openFile);
  const problemFolder = inFolder(openFolder ? folderOf(openFolder) : "", problemFolderName(problem));
  const choices: FolderChoice[] = [];
  const add = (path: string, reason: FolderChoice["reason"]) => {
    if (choices.some((choice) => choice.path === path)) return;
    if (path !== "" && entryKind(workspace, path) === "file") return;

    choices.push({ path, reason, exists: path === "" || folders.has(path) });
  };

  if (openFolder === null || problem.batchSize > 1) add(problemFolder, "problem");
  if (openFolder !== null) add(openFolder, "open file");

  add(problemFolder, "problem");
  add("", "top");

  for (const folder of Array.from(folders).sort()) add(folder, "other");

  return choices;
}

/** A folder name typed by hand, checked the way the server checks paths. */
export function checkFolderName(
  text: string,
  workspace: Workspace
): { ok: true; path: string } | { ok: false; error: string } {
  const path = text.trim().replace(/\/+/g, "/").replace(/^\/|\/$/g, "");

  if (!path) return { ok: false, error: "Enter a folder name, for example A" };
  if (path.includes("\\")) return { ok: false, error: "Use / between folder names" };
  if (path.includes("..")) return { ok: false, error: "Folder names cannot contain “..”" };
  if (/[\x00-\x1F\x7F]/.test(path)) {
    return { ok: false, error: "Folder names cannot contain control characters" };
  }
  if (path.split("/").some((part) => part.trim() === "")) {
    return { ok: false, error: "Folder names cannot be blank" };
  }
  if (path.length > MAX_FOLDER_LENGTH) return { ok: false, error: "That folder name is too long" };
  if (entryKind(workspace, path) === "file") return { ok: false, error: `${path} is a file` };

  return { ok: true, path };
}

export type SampleFile = {
  path: string;
  content: string;
  /** A file of this name is in the room already and is replaced. */
  exists: boolean;
};

/** The numbers of the numbered tests ("3.in", "3.ans") directly in a folder. */
export function sampleNumbers(workspace: Workspace, folder: string): number[] {
  const prefix = folder ? `${folder}/` : "";
  const numbers = new Set<number>();

  for (const file of workspace.files) {
    if (!file.path.startsWith(prefix)) continue;

    const match = /^(\d+)\.(?:in|ans)$/.exec(file.path.slice(prefix.length));

    if (match) numbers.add(Number(match[1]));
  }

  return Array.from(numbers).sort((a, b) => a - b);
}

/**
 * The files for a problem's samples in `folder`: "replace" numbers them from
 * 1, taking the place of tests with the same names; "after" numbers them
 * after the highest-numbered test already there.
 */
export function planSampleFiles(
  workspace: Workspace,
  folder: string,
  tests: SampleTest[],
  mode: "replace" | "after"
): SampleFile[] {
  const first = mode === "after" ? Math.max(0, ...sampleNumbers(workspace, folder)) + 1 : 1;
  const exists = (path: string) => workspace.files.some((file) => file.path === path);

  return tests.flatMap((test, index) => {
    const input = inFolder(folder, `${first + index}.in`);
    const answer = inFolder(folder, `${first + index}.ans`);

    return [
      { path: input, content: test.input, exists: exists(input) },
      { path: answer, content: test.output, exists: exists(answer) },
    ];
  });
}
