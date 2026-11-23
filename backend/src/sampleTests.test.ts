import assert from "assert/strict";
import test from "node:test";
import {
  compareOutputs,
  describeDifference,
  findSampleTests,
  MAX_SAMPLE_TESTS,
  naturalCompare,
} from "./sampleTests";

const files = (...paths: string[]) => paths.map((path) => ({ path }));

test("each .in beside the solution is a test, paired with its .ans", () => {
  const found = findSampleTests(
    files(
      "A/sol.cpp",
      "A/1.in",
      "A/1.ans",
      "A/2.in",
      "A/notes.txt",
      "A/3.ans", // an answer without input is not a test
      "A/sub/4.in", // only the solution's own folder counts
      "B/5.in",
      "6.in"
    ),
    "A/sol.cpp"
  );

  assert.deepEqual(found, {
    tests: [
      { name: "1", inputPath: "A/1.in", answerPath: "A/1.ans" },
      { name: "2", inputPath: "A/2.in" },
    ],
    found: 2,
  });

  // A solution at the top of the workspace uses the top folder.
  assert.deepEqual(findSampleTests(files("main.py", "6.in", "A/1.in"), "main.py").tests, [
    { name: "6", inputPath: "6.in" },
  ]);
});

test("tests come in natural order", () => {
  const names = ["10", "2", "1", "sample-10", "sample-9", "b", "A", "01", "a2", "a10"];
  const found = findSampleTests(
    files("sol.py", ...names.map((name) => `${name}.in`)),
    "sol.py"
  );

  assert.deepEqual(
    found.tests.map((item) => item.name),
    ["1", "01", "2", "10", "A", "a2", "a10", "b", "sample-9", "sample-10"]
  );
  assert.equal(naturalCompare("x2", "x10") < 0, true);
  assert.equal(naturalCompare("x10", "x2") > 0, true);
  assert.equal(naturalCompare("same", "same"), 0);
});

test("input.in is the Run button's input, and a test only with input.ans", () => {
  assert.deepEqual(findSampleTests(files("A/sol.py", "A/input.in", "A/1.in"), "A/sol.py").tests, [
    { name: "1", inputPath: "A/1.in" },
  ]);
  assert.deepEqual(
    findSampleTests(files("A/sol.py", "A/input.in", "A/input.ans"), "A/sol.py").tests,
    [{ name: "input", inputPath: "A/input.in", answerPath: "A/input.ans" }]
  );
  // A file called just ".in" has no name and is not a test.
  assert.equal(findSampleTests(files("A/sol.py", "A/.in"), "A/sol.py").found, 0);
});

test("at most 50 tests run, and the total says how many there are", () => {
  const many = Array.from({ length: MAX_SAMPLE_TESTS + 7 }, (_, index) => `T/${index + 1}.in`);
  const found = findSampleTests(files("T/sol.cpp", ...many), "T/sol.cpp");

  assert.equal(MAX_SAMPLE_TESTS, 50);
  assert.equal(found.tests.length, 50);
  assert.equal(found.found, 57);
  assert.equal(found.tests[49].name, "50");
});

test("outputs are compared token by token", () => {
  type Row = [expected: string, actual: string, outcome: "exact" | "approximate" | "wrong"];

  const table: Row[] = [
    ["3\n", "3\n", "exact"],
    ["1 2\n3\n", "1\n2 3", "exact"], // only the tokens matter, not the layout
    ["1 2 3", "  1\t2\r\n3  \n\n", "exact"],
    ["", "", "exact"],
    ["", " \n\t", "exact"],
    ["YES", "yes", "approximate"],
    ["Yes No", "yES nO", "approximate"],
    ["Straße", "STRASSE", "wrong"], // only ASCII letters ignore case
    ["0.5", "0.5000001", "approximate"],
    ["0.5", "0.50", "approximate"],
    ["1.000000", "1.000001", "approximate"], // exactly 1e-6 apart
    ["1.0", "1.0000011", "wrong"],
    ["1000000.0", "1000000.9", "approximate"], // relative to the expected value
    ["1000000.0", "1000001.1", "wrong"],
    ["2", "2.0000001", "approximate"],
    ["1e-9", "0", "approximate"],
    ["3.14", "3.15", "wrong"],
    // Two integers must match: 1000000001 is not an approximation.
    ["1000000000", "1000000001", "wrong"],
    ["7", "007", "wrong"],
    ["nan", "nan", "exact"],
    ["inf", "1e400", "wrong"],
    ["0x10", "16", "wrong"],
    ["5", "", "wrong"],
    ["", "5", "wrong"],
    ["1 2", "1 2 3", "wrong"],
    ["1 2 3", "1 2", "wrong"],
  ];

  for (const [expected, actual, outcome] of table) {
    const comparison = compareOutputs(expected, actual);
    const label = `${JSON.stringify(expected)} vs ${JSON.stringify(actual)}`;

    if (outcome === "wrong") {
      assert.equal(comparison.ok, false, label);
    } else {
      assert.deepEqual(comparison, { ok: true, approximate: outcome === "approximate" }, label);
    }
  }
});

test("the first difference names the line in the output and both tokens", () => {
  assert.deepEqual(compareOutputs("1\n2\n3\n", "1\n2\n4\n"), {
    ok: false,
    difference: { kind: "different", line: 3, expectedLine: 3, expected: "3", actual: "4" },
  });

  // Lines are counted in each text separately.
  assert.deepEqual(compareOutputs("1 2 3\n", "1\n2\n5\n"), {
    ok: false,
    difference: { kind: "different", line: 3, expectedLine: 1, expected: "3", actual: "5" },
  });

  // An approximate match earlier does not hide a later difference.
  assert.deepEqual(compareOutputs("YES 1", "yes 2"), {
    ok: false,
    difference: { kind: "different", line: 1, expectedLine: 1, expected: "1", actual: "2" },
  });
});

test("missing and extra output are reported as such", () => {
  const missing = compareOutputs("1\n2\n3\n", "1\n2\n");

  assert.deepEqual(missing, {
    ok: false,
    difference: { kind: "missing", line: 2, expectedLine: 3, expected: "3" },
  });
  assert.deepEqual(compareOutputs("42\n", ""), {
    ok: false,
    difference: { kind: "missing", line: 1, expectedLine: 1, expected: "42" },
  });

  const extra = compareOutputs("1\n", "1\n\ndebug: x=5\n");

  assert.deepEqual(extra, {
    ok: false,
    difference: { kind: "extra", line: 3, expectedLine: 1, actual: "debug:" },
  });
  assert.deepEqual(compareOutputs("", "x"), {
    ok: false,
    difference: { kind: "extra", line: 1, expectedLine: 1, actual: "x" },
  });

  assert.ok(!missing.ok && /ends too early.*"3"/.test(describeDifference(missing.difference)));
  assert.ok(!extra.ok && /Extra output at line 3: "debug:"/.test(describeDifference(extra.difference)));
});

test("very long tokens are shortened in a reported difference", () => {
  const long = "x".repeat(500);
  const comparison = compareOutputs(long, `${long}y`);

  assert.equal(comparison.ok, false);
  assert.ok(!comparison.ok && comparison.difference.expected?.length === 101);
  assert.ok(!comparison.ok && comparison.difference.actual?.endsWith("…"));
});
