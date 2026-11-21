import assert from "node:assert/strict";
import test from "node:test";
import {
  checkFolderName,
  folderChoices,
  MAX_SAMPLE_TESTS,
  normaliseSampleText,
  parseCompanionProblem,
  planSampleFiles,
  problemFolderName,
  sampleNumbers,
  type CompanionProblem,
} from "../companion";
import { castleDefense } from "./companionSample";

function parsed(data: unknown): CompanionProblem {
  const result = parseCompanionProblem(data);

  assert.ok(result.ok, result.ok ? "" : result.error);
  return result.problem;
}

function error(data: unknown): string {
  const result = parseCompanionProblem(data);

  assert.equal(result.ok, false, "expected the data to be refused");
  return result.ok ? "" : result.error;
}

const workspace = (paths: string[], folders: string[] = []) => ({
  files: paths.map((path) => ({ path, content: "" })),
  folders,
});

test("reads the payload from Companion's documentation", () => {
  const problem = parsed(castleDefense);

  assert.deepEqual(problem, {
    name: "G. Castle Defense",
    url: "https://codeforces.com/problemset/problem/954/G",
    interactive: false,
    tests: [
      { input: "5 0 6\n5 4 3 4 9\n", output: "5\n" },
      { input: "4 2 0\n1 2 3 4\n", output: "6\n" },
      { input: "5 1 1\n2 1 2 1 2\n", output: "3\n" },
    ],
    batchSize: 1,
    taskClass: "GCastleDefense",
  });
});

test("needs only a name and the tests", () => {
  const problem = parsed({ name: "  Weird Algorithm ", tests: [{ input: "3", output: "3 10 5" }] });

  assert.equal(problem.name, "Weird Algorithm");
  assert.equal(problem.interactive, false);
  assert.equal(problem.batchSize, 1);
  assert.equal(problem.taskClass, "");
  assert.deepEqual(problem.tests, [{ input: "3\n", output: "3 10 5\n" }]);
  assert.deepEqual(parsed({ name: "A. Nothing", tests: [] }).tests, []);
  assert.equal(parsed({ ...castleDefense, batch: { id: "x", size: 12 } }).batchSize, 12);
  assert.ok(parsed({ ...castleDefense, name: "x".repeat(500) }).name.length < 200, "long names are cut");
});

test("refuses data with missing or malformed fields", () => {
  assert.match(error(null), /not a problem/);
  assert.match(error([castleDefense]), /not a problem/);
  assert.match(error("G. Castle Defense"), /not a problem/);
  assert.match(error({ ...castleDefense, name: undefined }), /no name/);
  assert.match(error({ ...castleDefense, name: "   " }), /no name/);
  assert.match(error({ ...castleDefense, name: 7 }), /no name/);
  assert.match(error({ ...castleDefense, tests: undefined }), /without its sample tests/);
  assert.match(error({ ...castleDefense, tests: "5 0 6" }), /without its sample tests/);
  assert.match(
    error({ ...castleDefense, tests: [castleDefense.tests[0], { input: "1\n" }] }),
    /Sample 2 of “G. Castle Defense” has no input or output/
  );
  assert.match(error({ ...castleDefense, tests: [{ input: 1, output: "1\n" }] }), /Sample 1/);
  assert.match(error({ ...castleDefense, tests: [null] }), /Sample 1/);
});

test("refuses more tests than Run tests runs", () => {
  const tests = (count: number) => Array.from({ length: count }, (_, index) => ({ input: `${index}\n`, output: "0\n" }));

  assert.equal(parsed({ ...castleDefense, tests: tests(MAX_SAMPLE_TESTS) }).tests.length, MAX_SAMPLE_TESTS);
  assert.match(
    error({ ...castleDefense, tests: tests(MAX_SAMPLE_TESTS + 1) }),
    /has 51 sample tests; at most 50 can be imported/
  );
});

test("takes nothing from an interactive problem", () => {
  const problem = parsed({
    ...castleDefense,
    name: "F. Guess the Number",
    interactive: true,
    tests: [{ input: "", output: "? 5\n! 3\n" }],
  });

  assert.equal(problem.interactive, true);
  assert.deepEqual(problem.tests, []);
  // Its samples are not looked at, so odd ones do not matter either.
  assert.equal(parsed({ name: "Guess", interactive: true }).interactive, true);
  assert.equal(parsed({ ...castleDefense, interactive: "yes" }).interactive, false);
});

test("normalises line endings and blank lines at the end", () => {
  assert.equal(normaliseSampleText("1 2"), "1 2\n");
  assert.equal(normaliseSampleText("1 2\n"), "1 2\n");
  assert.equal(normaliseSampleText("1 2\r\n3 4\r\n\r\n"), "1 2\n3 4\n");
  assert.equal(normaliseSampleText("1\r2\r"), "1\n2\n");
  assert.equal(normaliseSampleText("a\n\nb\n \n\t\n"), "a\n\nb\n", "blank lines inside are kept");
  assert.equal(normaliseSampleText("  x  \n"), "  x  \n", "spaces are kept");
  assert.equal(normaliseSampleText(""), "");
  assert.equal(normaliseSampleText("\n\n"), "");
});

test("names a folder after the problem's label, or else its name", () => {
  const folder = (name: string, taskClass = "") => problemFolderName({ name, taskClass });

  assert.equal(folder("A. Watermelon"), "A");
  assert.equal(folder("G. Castle Defense", "GCastleDefense"), "G");
  assert.equal(folder("E1. Erase Subsequences (easy version)"), "E1");
  assert.equal(folder("D - Lamp"), "D");
  assert.equal(folder("Problem C: Cards"), "C");
  assert.equal(folder("A Simple Problem"), "ASimpleProblem");
  assert.equal(folder("Weird Algorithm"), "WeirdAlgorithm");
  assert.equal(folder("Задача", "Zadacha"), "Zadacha");
  assert.equal(folder("Задача"), "problem");
});

test("offers the open file's folder first, then a folder for the problem", () => {
  const room = workspace(["A/main.cpp", "A/1.in", "notes.txt", "contest/B/b.py"], ["empty"]);
  const problem = { name: "C. Cards", taskClass: "CCards", batchSize: 1 };
  const choices = (openFile: string | null, batchSize = 1) =>
    folderChoices(room, openFile, { ...problem, batchSize }).map(
      (choice) => `${choice.path}|${choice.reason}|${choice.exists ? "exists" : "new"}`
    );

  assert.deepEqual(choices("A/main.cpp"), [
    "A|open file|exists",
    "C|problem|new",
    "|top|exists",
    "contest|other|exists",
    "contest/B|other|exists",
    "empty|other|exists",
  ]);
  // The problem's folder goes next to the open file's folder.
  assert.deepEqual(choices("contest/B/b.py").slice(0, 2), ["contest/B|open file|exists", "contest/C|problem|new"]);
  // A file at the top: its folder is the top folder.
  assert.deepEqual(choices("notes.txt").slice(0, 2), ["|open file|exists", "C|problem|new"]);
  // No open file, or a whole contest at once: a folder per problem first.
  assert.deepEqual(choices(null).slice(0, 2), ["C|problem|new", "|top|exists"]);
  assert.deepEqual(choices("A/main.cpp", 8).slice(0, 2), ["C|problem|new", "A|open file|exists"]);
  // An existing folder named after the problem is offered once.
  assert.deepEqual(
    folderChoices(room, "A/main.cpp", { name: "A. Again", taskClass: "", batchSize: 1 }).map((c) => c.path),
    ["A", "", "contest", "contest/B", "empty"]
  );
  // A file with the problem's name cannot become a folder.
  assert.deepEqual(
    folderChoices(workspace(["C"]), null, problem).map((c) => c.path),
    [""]
  );
});

test("checks folder names typed by hand", () => {
  const room = workspace(["A/main.cpp"]);

  assert.deepEqual(checkFolderName("  B ", room), { ok: true, path: "B" });
  assert.deepEqual(checkFolderName("/contest//C/", room), { ok: true, path: "contest/C" });
  assert.deepEqual(checkFolderName("A", room), { ok: true, path: "A" });
  assert.equal(checkFolderName("", room).ok, false);
  assert.equal(checkFolderName("/", room).ok, false);
  assert.equal(checkFolderName("../x", room).ok, false);
  assert.equal(checkFolderName("a\\b", room).ok, false);
  assert.equal(checkFolderName("a/ /b", room).ok, false);
  assert.equal(checkFolderName("a\u0007", room).ok, false);
  assert.equal(checkFolderName("x".repeat(181), room).ok, false);
  assert.deepEqual(checkFolderName("A/main.cpp", room), { ok: false, error: "A/main.cpp is a file" });
});

test("numbers new samples 1.in, 1.ans, 2.in, 2.ans in the chosen folder", () => {
  const tests = [
    { input: "1\n", output: "one\n" },
    { input: "2\n", output: "two\n" },
  ];

  assert.deepEqual(planSampleFiles(workspace(["A/main.cpp"]), "A", tests, "replace"), [
    { path: "A/1.in", content: "1\n", exists: false },
    { path: "A/1.ans", content: "one\n", exists: false },
    { path: "A/2.in", content: "2\n", exists: false },
    { path: "A/2.ans", content: "two\n", exists: false },
  ]);
  assert.deepEqual(
    planSampleFiles(workspace([]), "", tests, "replace").map((file) => file.path),
    ["1.in", "1.ans", "2.in", "2.ans"],
    "the top folder has no prefix"
  );
});

test("replaces tests of the same names, or numbers new ones after the existing ones", () => {
  const room = workspace([
    "A/main.cpp",
    "A/1.in",
    "A/1.ans",
    "A/3.in",
    "A/stress.in",
    "A/old/7.in",
    "B/9.in",
    "4.ans",
  ]);
  const tests = [
    { input: "x\n", output: "y\n" },
    { input: "z\n", output: "w\n" },
  ];

  assert.deepEqual(sampleNumbers(room, "A"), [1, 3]);
  assert.deepEqual(sampleNumbers(room, ""), [4]);
  assert.deepEqual(sampleNumbers(room, "C"), []);

  assert.deepEqual(
    planSampleFiles(room, "A", tests, "replace").map((file) => [file.path, file.exists]),
    [
      ["A/1.in", true],
      ["A/1.ans", true],
      ["A/2.in", false],
      ["A/2.ans", false],
    ]
  );
  assert.deepEqual(
    planSampleFiles(room, "A", tests, "after").map((file) => [file.path, file.exists]),
    [
      ["A/4.in", false],
      ["A/4.ans", false],
      ["A/5.in", false],
      ["A/5.ans", false],
    ]
  );
  assert.deepEqual(
    planSampleFiles(room, "C", tests, "after").map((file) => file.path),
    ["C/1.in", "C/1.ans", "C/2.in", "C/2.ans"]
  );
});
