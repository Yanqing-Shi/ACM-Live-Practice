import assert from "node:assert/strict";
import test from "node:test";
import type { TestCaseResult, TestRun } from "../protocol";
import {
  applyTestCase,
  describeTest,
  findInteractor,
  hasSampleTests,
  mergeTestRun,
  parseTestOutputQuery,
  sameTestRun,
  testOutputQuery,
  testResultText,
  testViewItems,
} from "../testResults";

function testCase(overrides: Partial<TestCaseResult> = {}): TestCaseResult {
  return {
    name: "1",
    inputPath: "A/1.in",
    answerPath: "A/1.ans",
    verdict: "accepted",
    cpuTimeMs: 8,
    wallTimeMs: 12,
    memoryKb: 2048,
    exitCode: 0,
    stdout: "3\n",
    stderr: "",
    ...overrides,
  };
}

function testRun(overrides: Partial<TestRun> = {}): TestRun {
  return {
    id: "tests_1",
    runner: "Alice",
    solutionPath: "A/sol.py",
    startedAt: "2026-11-21T10:00:00.000Z",
    state: "running",
    passed: 0,
    total: 2,
    cases: [],
    ...overrides,
  };
}

const wrong = testCase({
  name: "2",
  inputPath: "A/2.in",
  answerPath: "A/2.ans",
  verdict: "wrong_answer",
  stdout: "4\n",
  firstDifference: { kind: "different", line: 1, expectedLine: 1, expected: "5", actual: "4" },
});

test("the Tests view shows a summary, then each test with its verdict", () => {
  const items = testViewItems(testRun({ state: "finished", passed: 1, cases: [testCase(), wrong] }));

  assert.deepEqual(
    items.map((item) => [item.kind, item.label, item.description, item.icon, item.color]),
    [
      ["summary", "1 of 2 passed", "A/sol.py · Alice", "error", "testing.iconFailed"],
      ["test", "Test 1", "accepted · 8 ms · 2.0 MB", "pass", "testing.iconPassed"],
      ["test", "Test 2", "wrong answer · 8 ms · 2.0 MB", "error", "testing.iconFailed"],
    ]
  );

  const second = items[2];

  assert.ok(second.kind === "test");
  assert.deepEqual([second.runId, second.index], ["tests_1", 1]);
  assert.match(second.tooltip, /^Line 1: expected "5", found "4"\./);
  assert.deepEqual(testViewItems(null), [], "empty before the first run, so the welcome text shows");
});

test("the summary follows the run from start to end", () => {
  const running = testViewItems(testRun({ cases: [testCase()] }));

  assert.deepEqual(
    running.map((item) => [item.kind, item.label, item.icon]),
    [
      ["summary", "Running tests: 1 of 2 done", "loading~spin"],
      ["test", "Test 1", "pass"],
      ["pending", "Running test 2 of 2…", "loading~spin"],
    ]
  );

  const allPassed = testViewItems(
    testRun({ state: "finished", passed: 2, cases: [testCase(), testCase({ name: "2" })], compileCached: true })
  )[0];

  assert.deepEqual([allPassed.label, allPassed.icon, allPassed.color], [
    "2 of 2 passed",
    "pass-filled",
    "testing.iconPassed",
  ]);
  assert.match(allPassed.tooltip, /compile was skipped/);

  const compileError = testViewItems(
    testRun({ state: "compile_error", compileOutput: "sol.cpp:1: error", cases: [testCase({ verdict: "not_run" })] })
  );

  assert.equal(compileError.length, 1, "no test ran, so only the summary");
  assert.equal(compileError[0].label, "Compile error");
  assert.equal(compileError[0].tooltip, "sol.cpp:1: error");

  const omitted = testViewItems(testRun({ state: "finished", total: 50, omitted: 3 }))[0];

  assert.match(omitted.tooltip, /Only the first 50 of 53 tests were run\./);
  assert.equal(testViewItems(testRun({ state: "rejected", message: "busy" }))[0].label, "Not run");
  assert.equal(testViewItems(testRun({ state: "system_error", message: "no cgroup" }))[0].tooltip, "no cgroup");
});

test("a stopped run says how far it got, and keeps the tests that finished", () => {
  const items = testViewItems(
    testRun({
      state: "finished",
      stopped: true,
      message: "Stopped by Bob after 1 of 2 tests.",
      passed: 1,
      cases: [testCase(), testCase({ name: "2", verdict: "not_run" })],
    })
  );

  assert.deepEqual(
    items.map((item) => [item.kind, item.label, item.icon]),
    [
      ["summary", "Stopped after 1 of 2 tests: 1 passed", "debug-stop"],
      ["test", "Test 1", "pass"],
      ["test", "Test 2", "circle-slash"],
    ]
  );
  assert.equal(items[0].tooltip, "Stopped by Bob after 1 of 2 tests.");

  const beforeStart = testViewItems(
    testRun({ state: "rejected", stopped: true, message: "Stopped by Bob before it started." })
  );

  assert.deepEqual(
    beforeStart.map((item) => [item.label, item.tooltip]),
    [["Stopped before it started", "Stopped by Bob before it started."]]
  );
});

test("each verdict has its icon and sentence", () => {
  const icon = (overrides: Partial<TestCaseResult>) =>
    testViewItems(testRun({ state: "finished", cases: [testCase(overrides)] }))[1].icon;

  assert.equal(icon({ verdict: "no_answer" }), "question");
  assert.equal(icon({ verdict: "not_run" }), "circle-slash");
  assert.equal(icon({ verdict: "time_limit" }), "error");
  assert.equal(describeTest(testCase({ approximate: true })), "Accepted after ignoring letter case or numeric differences up to 1e-6.");
  assert.equal(describeTest(wrong), 'Line 1: expected "5", found "4".');
  assert.match(
    describeTest(testCase({ verdict: "wrong_answer", firstDifference: { kind: "missing", line: 1, expectedLine: 2, expected: "7" } })),
    /ends too early.*"7"/
  );
  assert.match(
    describeTest(testCase({ verdict: "wrong_answer", firstDifference: { kind: "extra", line: 3, expectedLine: 1, actual: "x" } })),
    /Extra output at line 3: "x"/
  );
  assert.equal(describeTest(testCase({ verdict: "runtime_error", exitCode: 3 })), "The program stopped with exit code 3.");
  assert.equal(describeTest(testCase({ verdict: "no_answer", name: "7" })), "The program finished, but there is no 7.ans to compare its output with.");
});

test("a test's result reads well in the output panel", () => {
  const text = testResultText(
    testCase({ name: "3", verdict: "runtime_error", exitCode: 1, stdout: "", stderr: "Traceback\n" })
  );

  assert.equal(
    text,
    "Test 3: runtime error · 8 ms · 2.0 MB\nThe program stopped with exit code 1.\n\n" +
      "Input: A/1.in\nExpected output: A/1.ans\n\nstdout:\n(empty)\n\nstderr:\nTraceback\n\n"
  );
});

test("tests received live keep their whole output when the room state arrives", () => {
  const full = testCase({ stdout: "x".repeat(5000) });
  const live = applyTestCase(testRun(), { type: "test_case_result", runId: "tests_1", index: 0, total: 2, case: full });

  assert.equal(live?.cases.length, 1);
  assert.equal(live?.passed, 1);

  const merged = mergeTestRun(
    live,
    testRun({
      state: "finished",
      passed: 1,
      cases: [testCase({ stdout: "x".repeat(2048) + "\n[... shortened]\n" }), wrong],
    })
  );

  assert.equal(merged?.cases[0].stdout.length, 5000);
  assert.equal(merged?.cases[1].verdict, "wrong_answer");
  assert.equal(merged?.state, "finished");

  // Another run, a gap, or no run: nothing to apply.
  const other = applyTestCase(live, { type: "test_case_result", runId: "tests_0", index: 1, total: 2, case: wrong });
  const gap = applyTestCase(testRun(), { type: "test_case_result", runId: "tests_1", index: 1, total: 2, case: wrong });

  assert.equal(other, live);
  assert.equal(gap?.cases.length, 0);
  assert.equal(applyTestCase(null, { type: "test_case_result", runId: "x", index: 0, total: 1, case: wrong }), null);

  // A new run replaces the old one; a room without a run has none.
  const fresh = testRun({ id: "tests_2" });

  assert.equal(mergeTestRun(merged, fresh), fresh);
  assert.equal(mergeTestRun(merged, undefined), null);
});

test("only changes the view shows count as changes", () => {
  const run = testRun({ cases: [testCase()] });

  assert.equal(sameTestRun(run, { ...run }), true);
  assert.equal(sameTestRun(run, { ...run, cases: [] }), false);
  assert.equal(sameTestRun(run, { ...run, state: "finished" }), false);
  assert.equal(sameTestRun(null, null), true);
  assert.equal(sameTestRun(run, null), false);
});

test("a solution has tests when a .in file is beside it", () => {
  const files = (...paths: string[]) => paths.map((path) => ({ path }));

  assert.equal(hasSampleTests(files("A/sol.py", "A/1.in"), "A/sol.py"), true);
  assert.equal(hasSampleTests(files("A/sol.py", "A/sub/1.in", "1.in"), "A/sol.py"), false);
  assert.equal(hasSampleTests(files("A/sol.py", "A/input.in"), "A/sol.py"), false);
  assert.equal(hasSampleTests(files("A/sol.py", "A/input.in", "A/input.ans"), "A/sol.py"), true);
  assert.equal(hasSampleTests(files("sol.py", "x.in"), "sol.py"), true);
});

test("a test's output document names its run and test", () => {
  assert.deepEqual(parseTestOutputQuery(testOutputQuery("tests_1&x", 3)), {
    runId: "tests_1&x",
    index: 3,
    kind: "output",
  });
  assert.deepEqual(parseTestOutputQuery(testOutputQuery("tests_1", 0, "conversation")), {
    runId: "tests_1",
    index: 0,
    kind: "conversation",
  });
  assert.equal(parseTestOutputQuery("run=tests_1"), null);
  assert.equal(parseTestOutputQuery("run=tests_1&test=-1"), null);
  assert.equal(parseTestOutputQuery("test=2"), null);
});

test("an interactor next to the solution makes its tests interactive", () => {
  const files = (...paths: string[]) => paths.map((path) => ({ path }));

  assert.equal(findInteractor(files("A/sol.py", "A/interactor.py"), "A/sol.py"), "A/interactor.py");
  assert.equal(findInteractor(files("sol.cpp", "interactor.py", "interactor.cpp"), "sol.cpp"), "interactor.cpp");
  assert.equal(findInteractor(files("A/sol.py", "B/interactor.py"), "A/sol.py"), undefined);
  assert.equal(findInteractor(files("A/interactor.py"), "A/interactor.py"), undefined);
});

test("an interactive test shows what the interactor said and the conversation", () => {
  const conversation = testCase({
    name: "2",
    verdict: "wrong_answer",
    answerPath: undefined,
    message: "expected 7, got 42",
    stderr: "debug\n",
    transcript: [
      { from: "interactor", text: "guess" },
      { from: "solution", text: "42" },
    ],
    transcriptOmitted: 3,
  });
  const run = testRun({ state: "finished", interactorPath: "A/interactor.py", total: 1, cases: [conversation] });
  const items = testViewItems(run);

  assert.equal(describeTest(conversation), "expected 7, got 42");
  assert.equal(describeTest({ ...conversation, message: undefined }), "The interactor rejected the solution.");
  assert.equal(describeTest({ ...conversation, message: undefined, verdict: "accepted" }), "The interactor accepted the solution.");
  assert.equal(items[0].description, "A/sol.py with A/interactor.py · Alice");
  assert.match(items[1].tooltip, /Click to see the conversation\./);
  assert.equal(
    testResultText(conversation),
    [
      "Test 2: wrong answer · 8 ms · 2.0 MB",
      "expected 7, got 42",
      "",
      "Input of the interactor: A/1.in",
      "",
      "Conversation (> solution, < interactor):",
      "< guess",
      "> 42",
      "… and 3 more lines",
      "",
      "stderr of the solution:",
      "debug",
      "",
      "",
    ].join("\n")
  );
});
