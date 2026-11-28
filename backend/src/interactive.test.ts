import assert from "assert/strict";
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import test, { after } from "node:test";
import {
  interactiveLimits,
  interactiveVerdict,
  MAX_TRANSCRIPT_LINES,
  MISSING_FLUSH_MESSAGE,
  Transcript,
  type PairEnding,
} from "./interactive";
import { createDefaultRoom } from "./roomActions";
import type { RunnerDeps } from "./runJob";
import { prepareTestRun } from "./runTests";
import { DirectExecutor } from "./sandbox/directExecutor";
import type { ExecResult, Executor } from "./sandbox/executor";
import { loadRunnerLimits, type StepLimits } from "./sandbox/limits";
import { createRunQueue } from "./sandbox/runQueue";
import type { FileItem, Room, RunResultMessage, TestCaseResultMessage, TestRun } from "./types";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "icpc-interactive-test-"));

after(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

// --- the conversation ------------------------------------------------------------

test("a transcript keeps who wrote which line, in the order it happened", () => {
  const transcript = new Transcript();

  transcript.add("solution", Buffer.from("500\n"));
  transcript.add("interactor", Buffer.from("low"));
  transcript.add("interactor", Buffer.from("er\n"));
  // A prompt without a line break, answered before it ends.
  transcript.add("solution", Buffer.from("? 3"));
  transcript.add("interactor", Buffer.from("yes\r\n"));
  // A character split between two reads.
  transcript.add("solution", Buffer.from([0xc3]));
  transcript.add("solution", Buffer.from([0xa9, 0x0a, 0x21]));
  transcript.end();

  assert.deepEqual(transcript.lines, [
    { from: "solution", text: "500" },
    { from: "interactor", text: "lower" },
    { from: "solution", text: "? 3" },
    { from: "interactor", text: "yes" },
    { from: "solution", text: "é" },
    { from: "solution", text: "!" },
  ]);
});

test("a transcript is clipped: long lines are shortened, and only the first lines are kept", () => {
  const transcript = new Transcript();

  transcript.add("solution", `${"x".repeat(5000)}\n`);

  for (let index = 0; index < MAX_TRANSCRIPT_LINES + 10; index++) transcript.add("interactor", `${index}\n`);

  transcript.end();

  assert.equal(transcript.lines[0].text, `${"x".repeat(200)}…`);
  assert.equal(transcript.lines.length, MAX_TRANSCRIPT_LINES);
  assert.equal(transcript.omitted, 11);
});

// --- the verdict -----------------------------------------------------------------

function ended(overrides: Partial<ExecResult> = {}): ExecResult {
  return {
    stdout: "",
    stderr: "",
    exitCode: 0,
    signal: null,
    verdict: "ok",
    wallTimeMs: 50,
    outputTruncated: false,
    ...overrides,
  };
}

const crashed = ended({ verdict: "runtime_error", exitCode: 1 });
const rejected = ended({ verdict: "runtime_error", exitCode: 1, stderr: "wrong guess 7\n" });
const ending = (first: PairEnding["first"], killed: Partial<PairEnding["killed"]> = {}): PairEnding => ({
  first,
  killed: { solution: false, interactor: false, ...killed },
});

test("the interactor's exit code decides, and whoever failed first is blamed", () => {
  assert.deepEqual(interactiveVerdict(ended(), ended(), ending("solution")), { verdict: "accepted" });
  assert.deepEqual(interactiveVerdict(ended(), rejected, ending("solution")), {
    verdict: "wrong_answer",
    message: "wrong guess 7",
  });
  // The interactor rejected first; the solution then crashed on the closed input.
  assert.deepEqual(interactiveVerdict(crashed, rejected, ending("interactor")), {
    verdict: "wrong_answer",
    message: "wrong guess 7",
  });
  // The solution crashed first; the interactor then failed to read.
  assert.deepEqual(interactiveVerdict(crashed, rejected, ending("solution")), { verdict: "runtime_error" });
  assert.deepEqual(
    interactiveVerdict(ended(), ended({ verdict: "runtime_error", exitCode: 3 }), ending("solution")),
    { verdict: "wrong_answer", message: "The interactor exited with code 3." }
  );
});

test("a side that outlives the other by a second, and two programs waiting for each other", () => {
  const killed = ended({ verdict: "runtime_error", exitCode: null, signal: "SIGKILL" });

  assert.deepEqual(interactiveVerdict(killed, ended(), ending("interactor", { solution: true })), {
    verdict: "time_limit",
    message: "The interactor finished, but the solution did not end within a second.",
  });
  assert.equal(
    interactiveVerdict(ended(), killed, ending("solution", { interactor: true })).verdict,
    "wrong_answer"
  );

  const waited = ended({ verdict: "time_limit", exitCode: null, signal: "SIGKILL", cpuTimeMs: 30, wallTimeMs: 1000 });
  const computed = { ...waited, cpuTimeMs: 990 };

  assert.deepEqual(interactiveVerdict(waited, crashed, ending("solution")), {
    verdict: "time_limit",
    message: MISSING_FLUSH_MESSAGE,
  });
  assert.deepEqual(interactiveVerdict(computed, crashed, ending("solution")), { verdict: "time_limit" });
  assert.match(
    interactiveVerdict({ ...waited, cpuTimeMs: undefined }, crashed, ending("solution")).message || "",
    /missing flush is the usual cause/
  );
});

// --- real programs, without the sandbox ---------------------------------------------

const python = process.platform === "win32" ? "python" : "python3";
const hasPython = spawnSync(python, ["--version"]).status === 0;
const options = { skip: !hasPython, timeout: 60_000 };

/** The interactor thinks of the number in the test's input file; at most 20 guesses. */
const guessInteractor = `import sys
secret = int(open(sys.argv[1]).read() or "500")
for turn in range(20):
    line = sys.stdin.readline()
    if not line:
        print("the solution ended before guessing the number", file=sys.stderr)
        sys.exit(1)
    guess = int(line)
    if not 1 <= guess <= 1000:
        print(f"guess {guess} is out of range", file=sys.stderr)
        sys.exit(1)
    if guess == secret:
        print("correct", flush=True)
        sys.exit(0)
    print("higher" if guess < secret else "lower", flush=True)
print("too many guesses", file=sys.stderr)
sys.exit(1)
`;

/**
 * Binary search; `flush` false leaves each guess in Python's buffer. (The
 * reply is read with readline: input() would flush stdout first.)
 */
function guessSolution({ flush = true, first = "", after = "" } = {}): string {
  return `import sys, time
${first}
low, high = 1, 1000
while True:
    guess = (low + high) // 2
    print(guess${flush ? ", flush=True" : ""})
    reply = sys.stdin.readline().strip()
    if reply == "correct":
        break
    if reply == "higher":
        low = guess + 1
    else:
        high = guess - 1
${after}
`;
}

const limits = loadRunnerLimits({ RUN_TIME_LIMIT_MS: "1000" });

function deps(): RunnerDeps {
  return {
    executor: new DirectExecutor(),
    limits,
    queue: createRunQueue(limits),
    workDir: scratch,
    buildCache: null,
  };
}

function roomWith(files: FileItem[]): Room {
  return { ...createDefaultRoom(), currentController: "Alice", files, activeFilePath: "G/sol.py" };
}

async function runInteractive(
  files: FileItem[],
  signal?: AbortSignal
): Promise<{ result: RunResultMessage; run: TestRun; cases: TestCaseResultMessage[] }> {
  const room = roomWith(files);
  const prepared = prepareTestRun(room, "Alice", deps(), "G/sol.py", { interactive: true });

  assert.ok(prepared.ok, prepared.ok ? "" : prepared.reason);

  const cases: TestCaseResultMessage[] = [];
  const result = await prepared.start({ onCase: (message) => cases.push(message), signal });

  return { result, run: room.testRun as TestRun, cases };
}

const guessFiles = (solution: string, inputs: Record<string, string> = { "1": "37\n", "2": "1000\n" }) => [
  { path: "G/sol.py", content: solution },
  { path: "G/interactor.py", content: guessInteractor },
  ...Object.entries(inputs).map(([name, secret]) => ({ path: `G/${name}.in`, content: secret })),
];

test("guess the number: the solution and the interactor talk, and every test is accepted", options, async () => {
  const { result, run, cases } = await runInteractive(guessFiles(guessSolution()));

  assert.equal(run.state, "finished");
  assert.equal(run.interactorPath, "G/interactor.py");
  assert.deepEqual(
    run.cases.map((testCase) => [testCase.name, testCase.verdict]),
    [
      ["1", "accepted"],
      ["2", "accepted"],
    ]
  );

  const transcript = cases[0].case.transcript ?? [];

  assert.deepEqual(transcript.slice(0, 4), [
    { from: "solution", text: "500" },
    { from: "interactor", text: "lower" },
    { from: "solution", text: "250" },
    { from: "interactor", text: "lower" },
  ]);
  assert.deepEqual(transcript.slice(-2), [
    { from: "solution", text: "37" },
    { from: "interactor", text: "correct" },
  ]);
  assert.equal(result.kind, "tests");
  assert.equal(result.status, "ok");
  assert.match(result.output, /^\[Interactive tests by Alice: 2 of 2 passed\]\nSolution: G\/sol\.py\nInteractor: G\/interactor\.py\n/);
});

/** Binary search in JavaScript; `send` is the statement that sends `guess`. */
async function runJavaScriptGuess(send: string): Promise<TestRun> {
  const room = { ...roomWith([]), activeFilePath: "G/sol.js" };

  room.files = [
    {
      path: "G/sol.js",
      content: `let low = 1, high = 1000;
for (;;) {
  const guess = (low + high) >> 1;
  ${send};
  const reply = readline();
  if (reply === "correct") break;
  if (reply === "higher") low = guess + 1;
  else high = guess - 1;
}
`,
    },
    { path: "G/interactor.py", content: guessInteractor },
    { path: "G/1.in", content: "37\n" },
  ];

  const prepared = prepareTestRun(room, "Alice", deps(), "G/sol.js", { interactive: true });

  assert.ok(prepared.ok, prepared.ok ? "" : prepared.reason);
  await prepared.start({ onCase: () => {} });

  return room.testRun as TestRun;
}

test("a JavaScript solution reads each reply with Codeforces' readline() as it arrives", options, async () => {
  const run = await runJavaScriptGuess("print(guess)");

  assert.deepEqual(
    run.cases.map((testCase) => [testCase.name, testCase.verdict]),
    [["1", "accepted"]]
  );
});

test("a JavaScript guess sent with write() stays in its buffer, as in V8's shell: both programs wait", options, async () => {
  const run = await runJavaScriptGuess('write(guess + "\\n")');
  const testCase = run.cases[0];

  assert.equal(testCase.verdict, "time_limit");
  assert.deepEqual(testCase.transcript, [], "nothing ever reached the interactor");
});

test("the interactor's complaint is the message of a wrong answer, whichever side ends first", options, async () => {
  // The solution guesses 500 and leaves: the interactor finds its input closed.
  const leaves = await runInteractive(guessFiles(guessSolution({ first: "print(500, flush=True)\nraise SystemExit" })));
  const left = leaves.run.cases[0];

  assert.equal(left.verdict, "wrong_answer");
  assert.equal(left.message, "the solution ended before guessing the number");
  assert.deepEqual(left.transcript, [
    { from: "solution", text: "500" },
    { from: "interactor", text: "lower" },
  ]);

  // The interactor rejects at once; the solution then crashes on its closed input.
  const rejected = await runInteractive(guessFiles(guessSolution({ first: "print(0, flush=True)\ninput()" })));
  const out = rejected.run.cases[0];

  assert.equal(out.verdict, "wrong_answer");
  assert.equal(out.message, "guess 0 is out of range");
  assert.match(out.stderr, /EOFError/, "the solution's own error output is kept");
  assert.match(rejected.result.output, /First failure: test 1 \(wrong answer\)\nguess 0 is out of range\n/);
  assert.match(rejected.result.output, /Conversation \(> solution, < interactor\):\n> 0\n/);
});

test("a solution that does not end after the interactor accepts is killed a second later", options, async () => {
  const { run } = await runInteractive(
    guessFiles(guessSolution({ after: "while True:\n    time.sleep(0.05)" }), { "1": "500\n" })
  );
  const testCase = run.cases[0];

  assert.equal(testCase.verdict, "time_limit");
  assert.equal(testCase.message, "The interactor finished, but the solution did not end within a second.");
  assert.ok((testCase.wallTimeMs ?? 0) < 1900, `killed after ${testCase.wallTimeMs} ms`);
});

test("a guess left in the buffer: both programs wait, and the verdict says missing flush", options, async () => {
  const startedAt = Date.now();
  const { run, result } = await runInteractive(guessFiles(guessSolution({ flush: false }), { "1": "37\n" }));
  const testCase = run.cases[0];

  assert.equal(testCase.verdict, "time_limit");
  assert.deepEqual(testCase.transcript, [], "nothing ever reached the interactor");

  if (process.platform === "linux") {
    assert.equal(testCase.message, MISSING_FLUSH_MESSAGE);
  } else {
    assert.match(testCase.message || "", /missing flush/);
  }

  assert.equal(result.status, "time_limit");
  assert.ok(Date.now() - startedAt < 10_000);
});

test("without input files the pair runs once, and the interactor reads an empty file", options, async () => {
  const { run } = await runInteractive(guessFiles(guessSolution(), {}));

  assert.equal(run.total, 1);
  assert.deepEqual(
    run.cases.map((testCase) => [testCase.name, testCase.inputPath, testCase.verdict]),
    [["no input", "", "accepted"]]
  );
  // The secret defaults to 500: found with the first guess.
  assert.deepEqual(run.cases[0].transcript, [
    { from: "solution", text: "500" },
    { from: "interactor", text: "correct" },
  ]);
});

test("Stop ends both programs of an interactive test at once", options, async () => {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort({ stoppedBy: "Bob" }), 300);
  const startedAt = Date.now();
  const { run, result } = await runInteractive(guessFiles(guessSolution({ flush: false })), stop.signal);

  clearTimeout(timer);
  assert.ok(Date.now() - startedAt < 900, `ended after ${Date.now() - startedAt} ms`);
  assert.equal(result.stopped, true);
  assert.match(result.output, /^\[Stopped by Bob\]\n0 of 2 tests ran/);
  assert.equal(run.stopped, true);
  assert.deepEqual(
    run.cases.map((testCase) => testCase.verdict),
    ["not_run", "not_run"]
  );
});

test("the interactor's time limit is the solution's plus 2 s, up to the most a room may choose", () => {
  const base = loadRunnerLimits({}).run;
  const solution = { ...base, cpuMs: 3000, wallMs: 7000 };
  const pair = interactiveLimits(solution, base, 10_000);

  assert.deepEqual([pair.solution.cpuMs, pair.interactor.cpuMs, pair.interactor.wallMs], [3000, 5000, 9000]);
  assert.ok(pair.solution.outputBytes >= 1024 * 1024, "long conversations fit");
  assert.equal(pair.interactor.outputBytes, pair.solution.outputBytes);
  // Near the most a room may choose, the extra time is cut to it.
  assert.equal(interactiveLimits({ ...base, cpuMs: 9000, wallMs: 19_000 }, base, 10_000).interactor.cpuMs, 10_000);
  // An interactor built in debug mode keeps its own memory limit.
  assert.equal(interactiveLimits(solution, { ...base, memoryMb: 768 }, 10_000).interactor.memoryMb, 768);
});

test("an interactive run uses the room's run settings and time limit", options, async () => {
  const started: StepLimits[] = [];
  const direct = new DirectExecutor();
  const executor: Executor = {
    mode: direct.mode,
    sandboxed: direct.sandboxed,
    paths: (dirs) => direct.paths(dirs),
    exec: (request) => direct.exec(request),
    start: (request) => {
      started.push(request.limits);
      return direct.start(request);
    },
  };
  const room = roomWith(guessFiles(guessSolution(), { "1": "37\n" }));

  room.runConfig = { ...room.runConfig, timeLimitMs: 2000 };

  const prepared = prepareTestRun(room, "Alice", { ...deps(), executor }, "G/sol.py", { interactive: true });

  assert.ok(prepared.ok, prepared.ok ? "" : prepared.reason);

  const result = await prepared.start();

  assert.equal(result.status, "ok", result.output);
  // The solution first, then the interactor, 2 s longer.
  assert.deepEqual(
    started.map((limits) => limits.cpuMs),
    [2000, 4000]
  );
  assert.equal(result.profile, "CPython");
  assert.equal(result.timeLimitMs, 2000);
  assert.match(result.output, /\nInteractor: G\/interactor\.py\n\[CPython, time limit 2 s\]\n/);
  assert.equal(room.runHistory[0].timeLimitMs, 2000);
});

test("an interactive run needs an interactor next to the solution", () => {
  const room = roomWith([{ path: "G/sol.py", content: "print(1)\n" }]);
  const prepared = prepareTestRun(room, "Alice", deps(), "G/sol.py", { interactive: true });

  assert.equal(prepared.ok, false);
  assert.match(prepared.ok ? "" : prepared.reason, /^No interactor next to G\/sol\.py\. Add one to G, such as interactor\.py/);
  assert.equal(room.testRun, undefined);

  const fake = prepareTestRun(
    roomWith(guessFiles(guessSolution())),
    "Alice",
    { ...deps(), executor: { mode: "nsjail", sandboxed: true, paths: () => ({ ws: "/box", build: "/build" }), exec: async () => ended() } },
    "G/sol.py",
    { interactive: true }
  );

  assert.deepEqual(fake, { ok: false, reason: "This server's runner cannot run interactive problems." });
});
