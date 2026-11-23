import assert from "assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import test, { after } from "node:test";
import { createDefaultRoom } from "./roomActions";
import { findRunDetails } from "./runDetails";
import { runCodeInRoom } from "./runner";
import type { RunnerDeps } from "./runJob";
import { prepareTestRun, runTestsInRoom, testRunStatus, type TestRunOptions } from "./runTests";
import { createBuildCache } from "./sandbox/buildCache";
import type { ExecRequest, ExecResult, Executor } from "./sandbox/executor";
import { loadRunnerLimits } from "./sandbox/limits";
import { createRunQueue } from "./sandbox/runQueue";
import type {
  FileItem,
  Room,
  RunResultMessage,
  TestCaseResult,
  TestCaseResultMessage,
  TestRun,
} from "./types";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "icpc-run-tests-test-"));

after(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

const limits = loadRunnerLimits({});

type Respond = (req: ExecRequest) => Partial<ExecResult> | Promise<Partial<ExecResult>>;

/** Prints the sum of the numbers it reads, like the solution in these tests. */
const sum: Respond = (req) => ({
  stdout: `${(req.stdin || "")
    .split(/\s+/)
    .filter(Boolean)
    .reduce((total, value) => total + Number(value), 0)}\n`,
});

/**
 * Stands in for the sandbox. A successful compile leaves what g++ would: the
 * program and the dependency list the compile cache reads.
 */
function fakeExecutor(
  options: { compile?: Partial<ExecResult>; run?: Respond; seen?: ExecRequest[] } = {}
): Executor {
  return {
    mode: "nsjail",
    sandboxed: true,
    paths: () => ({ ws: "/box", build: "/build" }),
    exec: async (req) => {
      options.seen?.push(req);

      const base: ExecResult = {
        stdout: "",
        stderr: "",
        exitCode: 0,
        signal: null,
        verdict: "ok",
        wallTimeMs: 12,
        cpuTimeMs: 8,
        memoryKb: 2048,
        outputTruncated: false,
      };

      if (req.step === "compile") {
        const result = { ...base, ...options.compile };

        if (result.verdict === "ok") {
          const source = req.argv.find((arg) => arg.startsWith("/box/")) || "";

          fs.writeFileSync(path.join(req.buildDir, "program"), "fake binary");
          fs.writeFileSync(path.join(req.buildDir, "program.d"), `/build/program: ${source}\n`);
        }

        return result;
      }

      return { ...base, ...(await (options.run ?? sum)(req)) };
    },
  };
}

function deps(executor: Executor, overrides: RunnerDeps = {}): RunnerDeps {
  return {
    executor,
    limits,
    queue: createRunQueue(limits),
    workDir: scratch,
    buildCache: null,
    ...overrides,
  };
}

function roomWith(files: FileItem[], activeFilePath: string): Room {
  return { ...createDefaultRoom(), currentController: "Alice", files, activeFilePath };
}

/** A C++ solution with three tests: one right, one wrong, one without an answer. */
function sampleRoom(): Room {
  return roomWith(
    [
      { path: "A/sol.cpp", content: "int main() {}" },
      { path: "A/1.in", content: "1 2\n" },
      { path: "A/1.ans", content: "3\n" },
      { path: "A/2.in", content: "2 2\n" },
      { path: "A/2.ans", content: "5\n" },
      { path: "A/3.in", content: "5 5\n" },
      { path: "A/input.in", content: "not a test\n" },
    ],
    "A/sol.cpp"
  );
}

async function runTests(
  room: Room,
  executor: Executor,
  overrides: RunnerDeps = {},
  options: TestRunOptions = {}
): Promise<{ result: RunResultMessage; cases: TestCaseResultMessage[]; progress: RunResultMessage[] }> {
  const cases: TestCaseResultMessage[] = [];
  const progress: RunResultMessage[] = [];
  const result = await runTestsInRoom(
    room,
    "Alice",
    {
      onCase: (message) => cases.push(message),
      onProgress: (message) => progress.push(message),
      ...options,
    },
    deps(executor, overrides)
  );

  return { result, cases, progress };
}

const verdicts = (cases: readonly TestCaseResult[]) => cases.map((testCase) => testCase.verdict);
const runs = (seen: ExecRequest[]) => seen.filter((req) => req.step === "run");

test("the solution is compiled once, then run once per test with its input", async () => {
  const seen: ExecRequest[] = [];
  const room = sampleRoom();
  const { result, cases, progress } = await runTests(room, fakeExecutor({ seen }));

  assert.deepEqual(
    seen.map((req) => req.step),
    ["compile", "run", "run", "run"]
  );
  assert.deepEqual(
    runs(seen).map((req) => req.stdin),
    ["1 2\n", "2 2\n", "5 5\n"]
  );
  // Every test runs in the solution's folder, in one workspace, with one build.
  assert.deepEqual(new Set(runs(seen).map((req) => req.cwd)), new Set(["/box/A"]));
  assert.equal(new Set(seen.map((req) => req.workspaceDir)).size, 1);
  assert.equal(new Set(seen.map((req) => req.buildDir)).size, 1);
  assert.equal(fs.existsSync(seen[0].workspaceDir), false, "the workspace is removed afterwards");

  // Each test is reported as it finishes, in order.
  assert.deepEqual(
    cases.map((message) => [message.index, message.total, message.case.name, message.case.verdict]),
    [
      [0, 3, "1", "accepted"],
      [1, 3, "2", "wrong_answer"],
      [2, 3, "3", "no_answer"],
    ]
  );
  assert.deepEqual(cases[1].case.firstDifference, {
    kind: "different",
    line: 1,
    expectedLine: 1,
    expected: "5",
    actual: "4",
  });
  assert.equal(cases[0].case.answerPath, "A/1.ans");
  assert.equal(cases[2].case.answerPath, undefined);
  assert.equal(cases[0].case.cpuTimeMs, 8);
  assert.equal(cases[0].case.memoryKb, 2048);

  const run = room.testRun;

  assert.ok(run);
  assert.equal(new Set(cases.map((message) => message.runId)).size, 1);
  assert.equal(cases[0].runId, run.id);
  assert.equal(run.state, "finished");
  assert.equal(run.solutionPath, "A/sol.cpp");
  assert.equal(run.runner, "Alice");
  assert.equal(typeof run.finishedAt, "string");
  assert.deepEqual([run.passed, run.total], [1, 3]);
  assert.deepEqual(verdicts(run.cases), ["accepted", "wrong_answer", "no_answer"]);
  assert.equal(run.compileCached, false);

  // Old clients get one readable summary with an existing status.
  assert.equal(result.status, "ok");
  assert.equal(result.kind, "tests");
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /^\[Tests by Alice: 1 of 3 passed\]\n\(1 test has no \.ans file to compare with\)\nSolution: A\/sol\.cpp\n/);
  assert.ok(
    result.output.includes(
      [
        "Test  Verdict         Time",
        "1     accepted        8 ms",
        "2     wrong answer    8 ms",
        "3     no answer file  8 ms",
      ].join("\n")
    ),
    result.output
  );
  assert.match(result.output, /First failure: test 2 \(wrong answer\)\nLine 1: expected "5", found "4"\.\n/);
  assert.match(result.output, /Input \(A\/2\.in\):\n2 2\n\nOutput:\n4\n\nExpected \(A\/2\.ans\):\n5\n/);
  assert.match(result.output, /\[Workspace files synced\]\n$/);
  assert.deepEqual(
    progress.map((message) => [message.status, message.kind, message.output]),
    [["running", "tests", "[Running 3 tests by Alice...]\n"]]
  );

  // One entry in the history for the whole run.
  assert.equal(room.runHistory.length, 1);
  assert.equal(room.runHistory[0].kind, "tests");
  assert.equal(room.runHistory[0].summary, "1/3 passed");
  assert.equal(room.runHistory[0].status, "ok");
  assert.equal(room.runHistory[0].filePath, "A/sol.cpp");
  assert.equal(room.runHistory[0].language, "cpp");
  assert.equal(room.runHistory[0].stdinMode, "file");
  // Its details keep the solution as it was tested, for Restore File.
  assert.deepEqual(findRunDetails("tests", room, room.runHistory[0].id)?.source, {
    path: "A/sol.cpp",
    content: room.files.find((file) => file.path === "A/sol.cpp")?.content,
  });
});

test("each way a program can stop is a verdict, and the worst one is the status", async () => {
  const stops: Record<string, Partial<ExecResult>> = {
    rte: { verdict: "runtime_error", exitCode: 1, stderr: "boom\n" },
    tle: { verdict: "time_limit", exitCode: 137, cpuTimeMs: 3001 },
    mle: { verdict: "memory_limit", exitCode: 137 },
    ole: { verdict: "output_limit", exitCode: 137, outputTruncated: true },
  };
  const room = roomWith(
    [
      { path: "sol.py", content: "" },
      { path: "1.in", content: "rte" },
      { path: "2.in", content: "tle" },
      { path: "3.in", content: "mle" },
      { path: "4.in", content: "ole" },
      { path: "5.in", content: "1 1" },
      { path: "5.ans", content: "2" },
    ],
    "sol.py"
  );
  const { result } = await runTests(
    room,
    fakeExecutor({ run: (req) => stops[req.stdin || ""] ?? sum(req) })
  );

  assert.deepEqual(verdicts(room.testRun?.cases || []), [
    "runtime_error",
    "time_limit",
    "memory_limit",
    "output_limit",
    "accepted",
  ]);
  assert.equal(result.status, "time_limit");
  assert.equal(result.timedOut, true);
  assert.equal(result.exitCode, 1, "the first failing test's exit code");
  assert.equal(result.cpuTimeMs, 3001, "the slowest test");
  assert.equal(result.outputTruncated, true);
  assert.match(result.output, /First failure: test 1 \(runtime error\)\nExit code: 1\.\n/);
  assert.match(result.output, /stderr:\nboom\n/);

  const only = (verdict: TestCaseResult["verdict"]) =>
    testRunStatus([{ verdict } as TestCaseResult, { verdict: "accepted" } as TestCaseResult]);

  assert.equal(only("runtime_error"), "runtime_error");
  assert.equal(only("memory_limit"), "memory_limit");
  assert.equal(only("wrong_answer"), "ok");
  assert.equal(only("no_answer"), "ok");
});

test("a compile error ends the run before any test", async () => {
  const seen: ExecRequest[] = [];
  const room = sampleRoom();
  const { result, cases } = await runTests(
    room,
    fakeExecutor({ seen, compile: { verdict: "runtime_error", exitCode: 1, stderr: "sol.cpp:1: error: x" } })
  );

  assert.deepEqual(
    seen.map((req) => req.step),
    ["compile"]
  );
  assert.equal(result.status, "compile_error");
  assert.equal(result.kind, "tests");
  assert.match(result.output, /^\[Compile failed\]\n\nsol\.cpp:1: error: x/);
  assert.deepEqual(cases, []);
  assert.equal(room.testRun?.state, "compile_error");
  assert.equal(room.testRun?.compileOutput, "sol.cpp:1: error: x");
  assert.deepEqual(verdicts(room.testRun?.cases || []), ["not_run", "not_run", "not_run"]);
  assert.equal(room.runHistory[0].status, "compile_error");
  assert.equal(room.runHistory[0].summary, "0/3 passed");
});

test("a test run is built with the room's run settings, and its summary names them", async () => {
  const seen: ExecRequest[] = [];
  const room = sampleRoom();

  room.runConfig.cppStandard = "20";

  const { result } = await runTests(room, fakeExecutor({ seen }));

  assert.equal(seen[0].step, "compile");
  assert.equal(seen[0].argv.includes("-std=c++20"), true);
  assert.match(result.output, /\nSolution: A\/sol\.cpp\n\[C\+\+20, release, time limit 3 s\]\n\n/);
  assert.equal(result.profile, "C++20, release");
  assert.equal(room.runHistory[0].profile, "C++20, release");

  const broken = await runTests(
    sampleRoom(),
    fakeExecutor({ compile: { verdict: "runtime_error", exitCode: 1, stderr: "sol.cpp:1: error: x\n" } })
  );

  assert.equal(broken.result.output, "[Compile failed]\n\nsol.cpp:1: error: x\n\n[C++17, release]\n");
});

test("a sandbox failure stops the run; the tests after it are not run", async () => {
  const seen: ExecRequest[] = [];
  const room = sampleRoom();
  const { result, cases } = await runTests(
    room,
    fakeExecutor({
      seen,
      run: (req) =>
        req.stdin === "2 2\n" ? { verdict: "system_error", exitCode: 255, systemError: "no cgroup" } : sum(req),
    })
  );

  assert.equal(runs(seen).length, 2);
  assert.equal(cases.length, 1);
  assert.equal(result.status, "system_error");
  assert.match(result.output, /^\[Run system error\]\nno cgroup\n/);
  assert.equal(room.testRun?.state, "system_error");
  assert.equal(room.testRun?.message, "no cgroup");
  assert.deepEqual(verdicts(room.testRun?.cases || []), ["accepted", "not_run", "not_run"]);
});

test("the room keeps a shortened copy of each output; the live message has it all", async () => {
  const room = sampleRoom();
  const { cases } = await runTests(
    room,
    fakeExecutor({ run: () => ({ stdout: "x".repeat(10_000), stderr: "e".repeat(5000) }) })
  );
  const kept = room.testRun?.cases[0];

  assert.equal(cases[0].case.stdout.length, 10_000);
  assert.equal(cases[0].case.stderr.length, 5000);
  assert.ok(kept);
  assert.ok(kept.stdout.length < 2100 && kept.stdout.startsWith("x".repeat(2048)));
  assert.match(kept.stdout, /\[\.\.\. shortened\]\n$/);
  assert.ok(kept.stderr.length < 1100 && kept.stderr.startsWith("e".repeat(1024)));
});

test("at most 50 tests run, and the run says how many were left out", async () => {
  const seen: ExecRequest[] = [];
  const tests = Array.from({ length: 52 }, (_, index) => ({ path: `${index + 1}.in`, content: "1" }));
  const room = roomWith([{ path: "sol.py", content: "" }, ...tests], "sol.py");
  const { result } = await runTests(room, fakeExecutor({ seen }));

  assert.equal(runs(seen).length, 50);
  assert.equal(room.testRun?.total, 50);
  assert.equal(room.testRun?.omitted, 2);
  assert.equal(room.testRun?.cases[49]?.name, "50");
  assert.match(result.output, /Only the first 50 of 52 tests were run\./);
});

test("between tests the run gives its runner to a waiting room, then carries on", async () => {
  const one = { ...limits, maxConcurrent: 1, queueMax: 4 };
  const queue = createRunQueue(one);
  const order: string[] = [];
  let openGate: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    openGate = resolve;
  });
  let firstStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });
  const executor = fakeExecutor({
    run: async (req) => {
      order.push((req.stdin || "").trim());

      if (req.stdin === "a1") {
        firstStarted();
        await gate;
      }

      return { stdout: "done\n" };
    },
  });
  const shared = { limits: one, queue };
  const roomA = roomWith(
    [
      { path: "sol.py", content: "" },
      { path: "1.in", content: "a1" },
      { path: "2.in", content: "a2" },
      { path: "3.in", content: "a3" },
    ],
    "sol.py"
  );
  const roomB = roomWith([{ path: "main.py", content: "" }], "main.py");

  roomB.consoleInput = "b";

  const testsA = runTests(roomA, executor, shared);

  await started;

  const queued: RunResultMessage[] = [];
  const runB = runCodeInRoom(roomB, "Bob", (message) => queued.push(message), deps(executor, shared));

  assert.deepEqual(
    queued.map((message) => message.status),
    ["queued"],
    "room B waits while room A's test runs"
  );
  openGate();

  const [a, b] = await Promise.all([testsA, runB]);

  assert.deepEqual(order, ["a1", "b", "a2", "a3"]);
  assert.equal(b.status, "ok");
  assert.equal(a.result.status, "ok");
  assert.deepEqual(verdicts(roomA.testRun?.cases || []), ["no_answer", "no_answer", "no_answer"]);
  assert.equal(queue.active, 0);
  assert.equal(queue.waiting, 0);
});

test("an unchanged solution is not compiled again for the next test run", async () => {
  const seen: ExecRequest[] = [];
  const executor = fakeExecutor({ seen });
  const buildCache = createBuildCache({ root: path.join(scratch, "build-cache") });
  const room = sampleRoom();

  await runTests(room, executor, { buildCache });
  assert.equal(room.testRun?.compileCached, false);

  const second = await runTests(room, executor, { buildCache });

  assert.deepEqual(
    seen.map((req) => req.step),
    ["compile", "run", "run", "run", "run", "run", "run"]
  );
  assert.equal(room.testRun?.compileCached, true);
  assert.equal(second.result.compileCached, true);
  assert.match(second.result.output, /\[Compile skipped: code unchanged since the last build\]/);
  buildCache.clear();
});

test("the tests run on the files as they were when the run was asked for", async () => {
  const seen: ExecRequest[] = [];
  const room = sampleRoom();
  const prepared = prepareTestRun(room, "Alice", deps(fakeExecutor({ seen })));

  assert.ok(prepared.ok);
  assert.equal(room.testRun, prepared.run, "the room shows the run before it starts");
  assert.equal(prepared.run.state, "running");
  assert.equal(prepared.run.total, 3);

  // Edited, deleted and added while the run waits for a runner.
  room.files = room.files
    .filter((file) => file.path !== "A/3.in")
    .map((file) => (file.path === "A/1.in" ? { ...file, content: "100 200\n" } : file));
  room.files.push({ path: "A/4.in", content: "7\n" });

  await prepared.start();

  assert.deepEqual(
    runs(seen).map((req) => req.stdin),
    ["1 2\n", "2 2\n", "5 5\n"]
  );
});

test("a test run stopped between tests keeps what ran, and starts no further test", async () => {
  const seen: ExecRequest[] = [];
  const stop = new AbortController();
  const room = sampleRoom();
  const executor = fakeExecutor({
    seen,
    run: (req) => {
      stop.abort({ stoppedBy: "Bob" });
      return sum(req);
    },
  });
  const { result, cases } = await runTests(room, executor, {}, { signal: stop.signal });

  assert.equal(runs(seen).length, 1);
  assert.deepEqual(
    cases.map((message) => message.case.verdict),
    ["accepted"]
  );

  // Older clients get an existing status and a summary that says so.
  assert.equal(result.status, "runtime_error");
  assert.equal(result.stopped, true);
  assert.equal(result.kind, "tests");
  assert.equal(result.exitCode, null);
  assert.match(result.output, /^\[Stopped by Bob\]\n1 of 3 tests ran, 1 passed\.\n/);
  assert.match(result.output, /\n2 {5}not run\n/);

  const run = room.testRun;

  assert.equal(run?.state, "finished");
  assert.equal(run?.stopped, true);
  assert.equal(run?.message, "Stopped by Bob after 1 of 3 tests.");
  assert.deepEqual(verdicts(run?.cases || []), ["accepted", "not_run", "not_run"]);
  assert.equal(room.runHistory.length, 1);
  assert.equal(room.runHistory[0].stopped, true);
  assert.equal(room.runHistory[0].status, "runtime_error");
  assert.equal(room.runHistory[0].summary, "1/3 passed");
});

test("the test that was running when the run stopped is not run either", async () => {
  const stop = new AbortController();
  const room = sampleRoom();
  const executor = fakeExecutor({
    run: async (req) => {
      if (req.stdin !== "2 2\n") return sum(req);

      // The second test runs until it is stopped, and is killed.
      setTimeout(() => stop.abort({ stoppedBy: "Alice" }), 10);
      await new Promise<void>((resolve) => {
        req.signal?.addEventListener("abort", () => resolve(), { once: true });
      });

      return { verdict: "runtime_error", exitCode: null, stdout: "half", stopped: true };
    },
  });
  const { result, cases } = await runTests(room, executor, {}, { signal: stop.signal });

  assert.equal(cases.length, 1, "only the finished test is reported");
  assert.deepEqual(verdicts(room.testRun?.cases || []), ["accepted", "not_run", "not_run"]);
  assert.equal(room.testRun?.passed, 1);
  assert.match(result.output, /^\[Stopped by Alice\]\n1 of 3 tests ran, 1 passed\.\n/);
});

test("a test run stopped while it waits for a runner never starts", async () => {
  const seen: ExecRequest[] = [];
  const one = { ...limits, maxConcurrent: 1, queueMax: 4 };
  const queue = createRunQueue(one);
  const release = await queue.acquire();
  const stop = new AbortController();
  const room = sampleRoom();
  const pending = runTests(room, fakeExecutor({ seen }), { limits: one, queue }, { signal: stop.signal });

  await new Promise((resolve) => setTimeout(resolve, 20));
  stop.abort({ stoppedBy: "Alice" });

  const { result, cases } = await pending;

  release();
  assert.deepEqual(seen, []);
  assert.deepEqual(cases, []);
  assert.equal(result.status, "rejected");
  assert.equal(result.stopped, true);
  assert.equal(result.kind, "tests");
  assert.match(result.output, /^\[Stopped by Alice\]\nThe run was stopped while it waited/);
  assert.equal(room.testRun?.state, "rejected");
  assert.equal(room.testRun?.stopped, true);
  assert.equal(room.testRun?.message, "Stopped by Alice before it started.");
  assert.deepEqual(verdicts(room.testRun?.cases || []), ["not_run", "not_run", "not_run"]);
  assert.equal(room.runHistory.length, 0);
});

test("a full queue refuses the run without touching the history", async () => {
  const busy = { ...limits, maxConcurrent: 1, queueMax: 0 };
  const queue = createRunQueue(busy);
  const release = await queue.acquire();
  const room = sampleRoom();
  const { result } = await runTests(room, fakeExecutor(), { limits: busy, queue });

  release();
  assert.equal(result.status, "rejected");
  assert.equal(result.kind, "tests");
  assert.match(result.output, /^\[Run rejected\]\nThe server is busy/);
  assert.equal(room.testRun?.state, "rejected");
  assert.match(room.testRun?.message || "", /busy/);
  assert.deepEqual(verdicts(room.testRun?.cases || []), ["not_run", "not_run", "not_run"]);
  assert.equal(room.runHistory.length, 0);
});

test("without tests the run is refused with how to add one, and the last run stays", async () => {
  const room = roomWith(
    [
      { path: "B/sol.py", content: "" },
      { path: "B/input.in", content: "1\n" },
    ],
    "B/sol.py"
  );
  const earlier = { id: "earlier" } as TestRun;

  room.testRun = earlier;

  const prepared = prepareTestRun(room, "Alice", deps(fakeExecutor()));

  assert.equal(prepared.ok, false);
  assert.match(!prepared.ok ? prepared.reason : "", /No tests next to B\/sol\.py\. Add tests to B: 1\.in/);

  const { result } = await runTests(room, fakeExecutor());

  assert.equal(result.status, "rejected");
  assert.equal(room.testRun, earlier);
  assert.equal(room.runHistory.length, 0);

  // A file that is not a program cannot be tested.
  room.activeFilePath = "B/input.in";
  assert.throws(() => prepareTestRun(room, "Alice", deps(fakeExecutor())), /can be run/);
});
