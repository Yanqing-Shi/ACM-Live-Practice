import { describe, expect, test } from "vitest";
import type { RoomStateMessage, TestCaseResult, TestRun } from "../protocol";
import {
  applyServerMessage,
  initialRoomClientState,
  mergeTestRun,
  type LocalEditContext,
} from "../state/roomReducer";
import {
  defaultTestIndex,
  describeDifference,
  describeTest,
  findInteractor,
  formatTestMemory,
  formatTestTime,
  hasSampleTests,
  testRunHeadline,
  testRunTone,
  verdictLabel,
  verdictTone,
} from "./sampleTests";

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

function roomState(overrides: Partial<RoomStateMessage> = {}): RoomStateMessage {
  return {
    type: "room_state",
    roomId: "ABCDEF",
    members: ["Alice", "Bob"],
    memberStates: [],
    currentController: "Alice",
    controlRequests: [],
    files: [{ path: "A/sol.py", content: "print(1)" }],
    folders: ["A"],
    activeFilePath: "A/sol.py",
    consoleInput: "",
    stdinMode: "console",
    runHistory: [],
    controlTimeline: [],
    contest: { durationMinutes: 300, startedAt: null, endedAt: null },
    running: false,
    serverTime: "2026-11-21T10:00:00.000Z",
    ...overrides,
  };
}

const bob: LocalEditContext = { userName: "Bob", unackedPaths: new Set(), consoleUnacked: false };

describe("finding tests", () => {
  const files = (...paths: string[]) => paths.map((path) => ({ path }));

  test("a test is a .in file directly beside the solution", () => {
    expect(hasSampleTests(files("A/sol.py", "A/1.in"), "A/sol.py")).toBe(true);
    expect(hasSampleTests(files("A/sol.py", "A/1.ans"), "A/sol.py")).toBe(false);
    expect(hasSampleTests(files("A/sol.py", "A/sub/1.in", "B/1.in", "1.in"), "A/sol.py")).toBe(false);
    expect(hasSampleTests(files("sol.py", "sample.in"), "sol.py")).toBe(true);
    expect(hasSampleTests(files("sol.py", "A/1.in"), "sol.py")).toBe(false);
    expect(hasSampleTests(files("A/sol.py", "A/.in"), "A/sol.py")).toBe(false);
  });

  test("input.in is the Run button's input, a test only with input.ans", () => {
    expect(hasSampleTests(files("A/sol.py", "A/input.in"), "A/sol.py")).toBe(false);
    expect(hasSampleTests(files("A/sol.py", "A/input.in", "A/input.ans"), "A/sol.py")).toBe(true);
  });

  test("an interactor next to the solution makes its tests interactive", () => {
    expect(findInteractor(files("A/sol.py", "A/interactor.py"), "A/sol.py")).toBe("A/interactor.py");
    // Looked for in the server's order, only directly beside the solution.
    expect(findInteractor(files("sol.cpp", "interactor.py", "interactor.cpp"), "sol.cpp")).toBe("interactor.cpp");
    expect(findInteractor(files("A/sol.py", "B/interactor.py", "A/sub/interactor.py"), "A/sol.py")).toBeUndefined();
    expect(findInteractor(files("A/sol.py", "A/interactor.txt"), "A/sol.py")).toBeUndefined();
    // The interactor itself is not run against itself.
    expect(findInteractor(files("A/interactor.py"), "A/interactor.py")).toBeUndefined();
  });
});

describe("describing results", () => {
  test("verdicts get labels and the badge styles of run statuses", () => {
    expect(verdictLabel({ verdict: "accepted" })).toBe("Accepted");
    expect(verdictLabel({ verdict: "accepted", approximate: true })).toBe("Accepted ≈");
    expect(verdictLabel({ verdict: "no_answer" })).toBe("No answer file");
    expect(verdictTone("accepted")).toBe("ok");
    expect(verdictTone("wrong_answer")).toBe("bad");
    expect(verdictTone("time_limit")).toBe("bad");
    expect(verdictTone("no_answer")).toBe("neutral");
    expect(verdictTone("not_run")).toBe("neutral");
  });

  test("the first difference is told in words", () => {
    expect(
      describeDifference({ kind: "different", line: 2, expectedLine: 2, expected: "5", actual: "4" })
    ).toBe('Line 2: expected "5", found "4".');
    expect(describeDifference({ kind: "missing", line: 1, expectedLine: 2, expected: "7" })).toBe(
      'The output ends too early: the answer goes on with "7" (answer line 2).'
    );
    expect(describeDifference({ kind: "extra", line: 3, expectedLine: 1, actual: "x" })).toBe(
      'Extra output at line 3: "x" comes after the end of the answer.'
    );
  });

  test("each verdict has a sentence", () => {
    expect(describeTest(testCase())).toMatch(/matches/);
    expect(describeTest(testCase({ approximate: true }))).toMatch(/ignoring letter case/);
    expect(
      describeTest(
        testCase({
          verdict: "wrong_answer",
          firstDifference: { kind: "different", line: 1, expectedLine: 1, expected: "5", actual: "4" },
        })
      )
    ).toBe('Line 1: expected "5", found "4".');
    expect(describeTest(testCase({ verdict: "no_answer", name: "7" }))).toMatch(/no 7\.ans/);
    expect(describeTest(testCase({ verdict: "runtime_error", exitCode: 3 }))).toMatch(/exit code 3/);
    expect(describeTest(testCase({ verdict: "runtime_error", exitCode: null }))).toMatch(/killed/);
    expect(describeTest(testCase({ verdict: "time_limit" }))).toMatch(/out of time/);
  });

  test("an interactive test says what the interactor decided, or the server's explanation", () => {
    const transcript = [{ from: "solution" as const, text: "42" }];

    expect(describeTest(testCase({ transcript }))).toBe("The interactor accepted the solution.");
    expect(describeTest(testCase({ transcript, verdict: "wrong_answer" }))).toBe("The interactor rejected the solution.");
    expect(describeTest(testCase({ transcript, verdict: "wrong_answer", message: "expected 7, got 42" }))).toBe(
      "expected 7, got 42"
    );
    expect(describeTest(testCase({ transcript: [], verdict: "time_limit", message: "Both programs were waiting" }))).toBe(
      "Both programs were waiting"
    );
  });

  test("time and memory show what was measured", () => {
    expect(formatTestTime(testCase())).toBe("8 ms");
    expect(formatTestTime(testCase({ cpuTimeMs: undefined }))).toBe("12 ms");
    expect(formatTestTime(testCase({ verdict: "not_run" }))).toBe("");
    expect(formatTestMemory(testCase())).toBe("2.0 MB");
    expect(formatTestMemory(testCase({ memoryKb: undefined }))).toBe("");
  });

  test("the headline follows the run", () => {
    const passed = testRun({ state: "finished", passed: 2, cases: [testCase(), testCase({ name: "2" })] });

    expect(testRunHeadline(testRun({ cases: [testCase()] }))).toBe("Running tests: 1 of 2 done");
    expect(testRunHeadline(passed)).toBe("2 of 2 passed");
    expect(testRunTone(passed)).toBe("ok");
    expect(testRunTone({ ...passed, passed: 1 })).toBe("bad");
    expect(testRunTone(testRun())).toBe("busy");
    expect(testRunHeadline(testRun({ state: "compile_error" }))).toBe("Compile error");
    expect(
      testRunHeadline(
        testRun({ state: "system_error", cases: [testCase(), testCase({ verdict: "not_run" })] })
      )
    ).toBe("System error after 1 of 2 tests");
    expect(testRunHeadline(testRun({ state: "rejected" }))).toBe("Not run");
    expect(testRunTone(testRun({ state: "rejected" }))).toBe("neutral");
  });

  test("a stopped run says how far it got, without counting as a failure", () => {
    const stopped = testRun({
      state: "finished",
      stopped: true,
      passed: 1,
      total: 3,
      cases: [testCase(), testCase({ name: "2", verdict: "not_run" }), testCase({ name: "3", verdict: "not_run" })],
    });

    expect(testRunHeadline(stopped)).toBe("Stopped after 1 of 3 tests: 1 passed");
    expect(testRunTone(stopped)).toBe("neutral");
    expect(testRunHeadline(testRun({ state: "rejected", stopped: true }))).toBe("Stopped before it started");
  });

  test("the first failing test is shown first", () => {
    expect(defaultTestIndex(testRun())).toBe(-1);
    expect(defaultTestIndex(testRun({ cases: [testCase(), testCase({ verdict: "no_answer" })] }))).toBe(0);
    expect(
      defaultTestIndex(
        testRun({
          cases: [testCase(), testCase({ verdict: "no_answer" }), testCase({ verdict: "runtime_error" })],
        })
      )
    ).toBe(2);
  });
});

describe("test results in the room state", () => {
  const started = applyServerMessage(
    initialRoomClientState,
    roomState({ running: true, testRun: testRun() }),
    0,
    bob
  );

  test("each finished test is added as it arrives", () => {
    const first = applyServerMessage(
      started,
      { type: "test_case_result", runId: "tests_1", index: 0, total: 2, case: testCase() },
      0,
      bob
    );
    const second = applyServerMessage(
      first,
      {
        type: "test_case_result",
        runId: "tests_1",
        index: 1,
        total: 2,
        case: testCase({ name: "2", verdict: "wrong_answer" }),
      },
      0,
      bob
    );

    expect(first.room?.testRun?.cases.map((item) => item.name)).toEqual(["1"]);
    expect(first.room?.testRun?.passed).toBe(1);
    expect(second.room?.testRun?.cases.map((item) => item.verdict)).toEqual([
      "accepted",
      "wrong_answer",
    ]);
    expect(second.room?.testRun?.passed).toBe(1);
  });

  test("tests of another run, or out of order, are left to the next room update", () => {
    const other = applyServerMessage(
      started,
      { type: "test_case_result", runId: "tests_0", index: 0, total: 2, case: testCase() },
      0,
      bob
    );
    const gap = applyServerMessage(
      started,
      { type: "test_case_result", runId: "tests_1", index: 1, total: 2, case: testCase() },
      0,
      bob
    );
    const none = applyServerMessage(
      initialRoomClientState,
      { type: "test_case_result", runId: "tests_1", index: 0, total: 2, case: testCase() },
      0,
      bob
    );

    expect(other).toBe(started);
    expect(gap).toBe(started);
    expect(none).toBe(initialRoomClientState);
  });

  test("a room update keeps the whole output of tests that arrived live", () => {
    const full = testCase({ stdout: "x".repeat(5000) });
    const shortened = testCase({ stdout: "x".repeat(2048) + "\n[... shortened]\n" });
    const live = applyServerMessage(
      started,
      { type: "test_case_result", runId: "tests_1", index: 0, total: 2, case: full },
      0,
      bob
    );
    const next = applyServerMessage(
      live,
      roomState({
        testRun: testRun({
          state: "finished",
          passed: 1,
          cases: [shortened, testCase({ name: "2", verdict: "not_run" })],
          finishedAt: "2026-11-21T10:00:01.000Z",
        }),
      }),
      0,
      bob
    );

    expect(next.room?.testRun?.state).toBe("finished");
    expect(next.room?.testRun?.cases[0].stdout).toBe(full.stdout);
    expect(next.room?.testRun?.cases[1].verdict).toBe("not_run");
    expect(next.room?.testRun?.passed).toBe(1);
  });

  test("a new run replaces the last one, and a member who joins late gets it as it is", () => {
    const old = testRun({ state: "finished", cases: [testCase()] });
    const fresh = testRun({ id: "tests_2" });

    expect(mergeTestRun(old, fresh)).toBe(fresh);
    expect(mergeTestRun(undefined, old)).toBe(old);
    expect(mergeTestRun(old, undefined)).toBe(undefined);

    const joined = applyServerMessage(initialRoomClientState, roomState({ testRun: old }), 0, bob);

    expect(joined.room?.testRun).toEqual(old);
  });

  test("results of a test run are marked as such in the output", () => {
    const state = applyServerMessage(
      started,
      {
        type: "run_result",
        output: "[Tests by Alice: 1 of 2 passed]\n",
        stdout: "",
        stderr: "",
        exitCode: 0,
        timedOut: false,
        runner: "Alice",
        status: "ok",
        kind: "tests",
      },
      5,
      bob
    );

    expect(state.output).toMatchObject({ kind: "tests", status: "ok", receivedAt: 5 });
  });
});
