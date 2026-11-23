import assert from "assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import test, { after } from "node:test";
import { ROOM_LIMITS } from "./limits";
import { createDefaultRoom } from "./roomActions";
import { findRunDetails } from "./runDetails";
import { runCodeInRoom } from "./runner";
import type { RunnerDeps } from "./runJob";
import type { ExecRequest, ExecResult, Executor } from "./sandbox/executor";
import { loadRunnerLimits } from "./sandbox/limits";
import { createRunQueue } from "./sandbox/runQueue";
import { findSampleTests } from "./sampleTests";
import {
  DEFAULT_STRESS_BUDGET_MS,
  findStressProgram,
  prepareStressRun,
  type StressRequest,
  type StressRunOptions,
} from "./stressTest";
import type { FileItem, Room, RunResultMessage, StressProgressMessage } from "./types";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "icpc-stress-test-"));

after(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

const limits = loadRunnerLimits({});

/** How a fake program behaves: from its input and its arguments. */
type Program = (
  run: { stdin: string; args: string[]; req: ExecRequest }
) => Partial<ExecResult> | Promise<Partial<ExecResult>>;

const twice: Program = ({ stdin }) => ({ stdout: `${Number(stdin) * 2}\n` });

/** The generator of these tests prints its seed. */
const printSeed: Program = ({ args }) => ({ stdout: `${args[0]}\n` });

/**
 * Stands in for the sandbox. Programs are told apart by their source file's
 * name ("gen.py"); a compiled program by the build directory its compile
 * wrote, as the run then only names /build/program.
 */
function fakeExecutor(
  programs: Record<string, Program>,
  options: { seen?: ExecRequest[]; compile?: Record<string, Partial<ExecResult>> } = {}
): Executor {
  const compiledFrom = new Map<string, string>();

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
        wallTimeMs: 3,
        cpuTimeMs: 2,
        outputTruncated: false,
      };
      const source = req.argv.find((arg) => arg.startsWith("/box/")) || "";
      const name = path.posix.basename(source || compiledFrom.get(req.buildDir) || "");

      if (req.step === "compile") {
        const result = { ...base, ...options.compile?.[name] };

        if (result.verdict === "ok") {
          compiledFrom.set(req.buildDir, source);
          fs.writeFileSync(path.join(req.buildDir, "program"), "fake binary");
          fs.writeFileSync(path.join(req.buildDir, "program.d"), `/build/program: ${source}\n`);
        }

        return result;
      }

      const program = programs[name];

      assert.ok(program, `a program named ${name}`);

      const args = req.argv.slice(req.argv.indexOf(source) + 1).filter((arg) => !arg.startsWith("/"));

      return { ...base, ...(await program({ stdin: req.stdin || "", args, req })) };
    },
  };
}

function deps(executor: Executor, overrides: RunnerDeps = {}): RunnerDeps {
  return { executor, limits, queue: createRunQueue(limits), workDir: scratch, buildCache: null, ...overrides };
}

function roomWith(files: FileItem[], activeFilePath: string): Room {
  return { ...createDefaultRoom(), currentController: "Alice", files, activeFilePath };
}

/** A Python solution with its generator and brute force, all in A/. */
function stressRoom(extra: FileItem[] = []): Room {
  return roomWith(
    [
      { path: "A/sol.py", content: "solution" },
      { path: "A/gen.py", content: "generator" },
      { path: "A/brute.py", content: "brute force" },
      ...extra,
    ],
    "A/sol.py"
  );
}

async function stress(
  room: Room,
  executor: Executor,
  request: StressRequest = {},
  overrides: RunnerDeps = {},
  options: StressRunOptions = {}
): Promise<{ result: RunResultMessage; progress: StressProgressMessage[] }> {
  const progress: StressProgressMessage[] = [];
  const prepared = prepareStressRun(room, "Alice", { seed: 100, ...request }, deps(executor, overrides));

  assert.ok(prepared.ok, prepared.ok ? "" : prepared.reason);

  const result = await prepared.start({
    onStressProgress: (message) => progress.push(message),
    ...options,
  });

  return { result, progress };
}

const content = (room: Room, filePath: string) => room.files.find((file) => file.path === filePath)?.content;
const runs = (seen: ExecRequest[]) => seen.filter((req) => req.step === "run");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a difference at the third seed is saved as stress.in, stress.ans and stress.out", async () => {
  const seen: ExecRequest[] = [];
  const room = stressRoom();
  const executor = fakeExecutor(
    {
      "gen.py": printSeed,
      "brute.py": twice,
      // Wrong for one input.
      "sol.py": ({ stdin }) => ({ stdout: stdin === "102\n" ? "205\n" : `${Number(stdin) * 2}\n` }),
    },
    { seen }
  );
  const { result } = await stress(room, executor);
  const run = room.stressRun;

  // Each seed: the generator with the seed as its argument, then the brute
  // force and the solution on what it printed.
  assert.deepEqual(
    runs(seen).map((req) => [path.posix.basename(req.argv[1]), req.argv.slice(2).join(" "), req.stdin || ""]),
    [
      ["gen.py", "100", ""],
      ["brute.py", "", "100\n"],
      ["sol.py", "", "100\n"],
      ["gen.py", "101", ""],
      ["brute.py", "", "101\n"],
      ["sol.py", "", "101\n"],
      ["gen.py", "102", ""],
      ["brute.py", "", "102\n"],
      ["sol.py", "", "102\n"],
    ]
  );
  assert.deepEqual(new Set(runs(seen).map((req) => req.cwd)), new Set(["/box/A"]));

  assert.ok(run);
  assert.equal(run.outcome, "difference");
  assert.equal(run.failingSeed, 102);
  assert.equal(run.iterations, 3);
  assert.deepEqual(
    [run.solutionPath, run.generatorPath, run.brutePath],
    ["A/sol.py", "A/gen.py", "A/brute.py"],
    "the paths used, echoed"
  );
  assert.deepEqual(run.savedPaths, ["A/stress.in", "A/stress.ans", "A/stress.out"]);
  assert.equal(run.detail, 'Seed 102: Line 1: expected "204", found "205".');
  assert.equal(typeof run.finishedAt, "string");

  assert.equal(content(room, "A/stress.in"), "102\n");
  assert.equal(content(room, "A/stress.ans"), "204\n");
  assert.equal(content(room, "A/stress.out"), "205\n");
  // The input and the brute force's answer are a sample test now.
  assert.deepEqual(findSampleTests(room.files, "A/sol.py").tests, [
    { name: "stress", inputPath: "A/stress.in", answerPath: "A/stress.ans" },
  ]);

  // Older clients get a readable summary with an existing status.
  assert.equal(result.status, "ok");
  assert.equal(result.kind, "stress");
  assert.match(result.output, /^\[Stress test by Alice: the outputs differ on seed 102\]\n/);
  assert.match(result.output, /Generator: A\/gen\.py \(seeds 100 to 102\)\n/);
  assert.match(result.output, /Seed 102: Line 1: expected "204", found "205"\.\nSaved as A\/stress\.in/);
  assert.match(result.output, /Input:\n102\n\nOutput of the brute force:\n204\n\nOutput of the solution:\n205\n/);
  assert.equal(room.runHistory.length, 1);
  assert.equal(room.runHistory[0].kind, "stress");
  assert.equal(room.runHistory[0].summary, "difference at seed 102");
  assert.equal(room.runHistory[0].filePath, "A/sol.py");
  // Its details keep the solution as it was tested, for Restore File.
  assert.deepEqual(findRunDetails("stress", room, room.runHistory[0].id)?.source, {
    path: "A/sol.py",
    content: content(room, "A/sol.py"),
  });
});

test("a brute-force failure is reported as such, and nothing is saved", async () => {
  const room = stressRoom([{ path: "A/stress.ans", content: "from the last search\n" }]);
  const executor = fakeExecutor({
    "gen.py": printSeed,
    "brute.py": ({ stdin }) =>
      stdin === "101\n" ? { verdict: "runtime_error", exitCode: 1, stderr: "IndexError\n" } : twice({ stdin } as never),
    "sol.py": twice,
  });
  const { result } = await stress(room, executor);

  assert.equal(room.stressRun?.outcome, "brute_failed");
  assert.equal(room.stressRun?.failingSeed, 101);
  assert.equal(room.stressRun?.iterations, 1, "the failing seed's iteration did not finish");
  assert.equal(room.stressRun?.detail, "A/brute.py failed on seed 101: it exited with code 1.");
  assert.equal(room.stressRun?.savedPaths, undefined);
  assert.equal(content(room, "A/stress.in"), undefined);
  assert.equal(content(room, "A/stress.ans"), "from the last search\n", "an old answer is left alone");
  assert.equal(result.status, "runtime_error");
  assert.equal(result.exitCode, 1);
  assert.match(result.output, /^\[Stress test by Alice: the brute force failed on seed 101\]\n/);
  assert.match(result.output, /Input:\n101\n\n/);
  assert.match(result.output, /stderr of the brute force:\nIndexError\n/);
  assert.equal(room.runHistory[0].summary, "brute force failed on seed 101");
});

test("a solution that crashes is a finding: the case is saved with what it printed", async () => {
  const room = stressRoom();
  const executor = fakeExecutor({
    "gen.py": printSeed,
    "brute.py": twice,
    "sol.py": () => ({ verdict: "runtime_error", exitCode: 139, stdout: "partial", stderr: "Segmentation fault\n" }),
  });
  const { result } = await stress(room, executor);

  assert.equal(room.stressRun?.outcome, "solution_failed");
  assert.equal(room.stressRun?.failingSeed, 100);
  assert.equal(room.stressRun?.iterations, 1);
  assert.equal(room.stressRun?.detail, "Seed 100: The solution failed: it exited with code 139.");
  assert.equal(content(room, "A/stress.in"), "100\n");
  assert.equal(content(room, "A/stress.ans"), "200\n");
  assert.equal(content(room, "A/stress.out"), "partial");
  assert.equal(result.status, "runtime_error");
  assert.equal(result.exitCode, 139);
  assert.match(result.output, /stderr of the solution:\nSegmentation fault\n/);
});

test("the time budget ends a search that finds nothing; progress comes a few times a second", async () => {
  const room = stressRoom();
  const executor = fakeExecutor({
    "gen.py": async ({ args }) => {
      await sleep(2);
      return { stdout: `${args[0]}\n` };
    },
    "brute.py": twice,
    "sol.py": twice,
  });
  const started = Date.now();
  const { result, progress } = await stress(room, executor, { budgetMs: 600 });
  const took = Date.now() - started;
  const run = room.stressRun;

  assert.ok(run);
  assert.equal(run.outcome, "no_difference");
  assert.equal(run.budgetMs, 600);
  assert.ok(run.iterations > 3, `${run.iterations} iterations`);
  assert.ok(run.elapsedMs >= 590 && run.elapsedMs <= 600, `elapsed ${run.elapsedMs} ms`);
  assert.ok(took < 3000, `took ${took} ms`);
  assert.equal(run.detail, `No difference in ${run.iterations} runs.`);
  assert.equal(run.failingSeed, undefined);
  assert.equal(room.files.some((file) => file.path.startsWith("A/stress.")), false);
  assert.equal(result.status, "ok");
  assert.match(result.output, new RegExp(`^\\[Stress test by Alice: no difference in ${run.iterations} runs\\]\\n`));
  assert.equal(room.runHistory[0].summary, `no difference in ${run.iterations} runs`);

  // At most one message per 250 ms, each further along, for this run.
  assert.ok(progress.length >= 1 && progress.length <= 3, `${progress.length} progress messages`);
  assert.deepEqual(new Set(progress.map((message) => message.runId)), new Set([run.id]));

  for (let index = 1; index < progress.length; index++) {
    assert.ok(progress[index].iterations > progress[index - 1].iterations);
    assert.ok(progress[index].elapsedMs - progress[index - 1].elapsedMs >= 240);
  }
});

test("Stop ends the search; the iteration it interrupts does not count", async () => {
  const stop = new AbortController();
  const room = stressRoom();
  const executor = fakeExecutor({
    "gen.py": printSeed,
    "brute.py": async ({ stdin, req }) => {
      if (stdin !== "102\n") return twice({ stdin } as never);

      setTimeout(() => stop.abort({ stoppedBy: "Bob" }), 5);
      await new Promise<void>((resolve) => req.signal?.addEventListener("abort", () => resolve(), { once: true }));

      return { verdict: "runtime_error", exitCode: null, signal: "SIGKILL", stopped: true };
    },
    "sol.py": twice,
  });
  const { result } = await stress(room, executor, {}, {}, { signal: stop.signal });

  assert.equal(room.stressRun?.outcome, "stopped");
  assert.equal(room.stressRun?.iterations, 2);
  assert.equal(room.stressRun?.detail, "Stopped by Bob after 2 runs.");
  assert.equal(room.files.some((file) => file.path.startsWith("A/stress.")), false);
  assert.equal(result.status, "runtime_error");
  assert.equal(result.stopped, true);
  assert.match(result.output, /^\[Stopped by Bob\]\nStress test: no difference in 2 runs before it was stopped\.\n/);
  assert.equal(room.runHistory[0].stopped, true);
  assert.equal(room.runHistory[0].summary, "stopped after 2 runs");
});

test("between iterations the search gives its runner to a waiting room", async () => {
  const one = { ...limits, maxConcurrent: 1, queueMax: 4 };
  const queue = createRunQueue(one);
  const stop = new AbortController();
  const order: string[] = [];
  let firstStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });
  let openGate: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    openGate = resolve;
  });
  const executor = fakeExecutor({
    "gen.py": async ({ args }) => {
      order.push(`gen ${args[0]}`);

      if (args[0] === "100") {
        firstStarted();
        await gate;
      }

      // Room B's run has had its turn: enough.
      if (args[0] === "101") stop.abort({ stoppedBy: "Alice" });

      return { stdout: `${args[0]}\n` };
    },
    "brute.py": twice,
    "sol.py": twice,
    "main.py": () => {
      order.push("room B");
      return { stdout: "b\n" };
    },
  });
  const shared = { limits: one, queue };
  const searching = stress(stressRoom(), executor, {}, shared, { signal: stop.signal });

  await started;

  const queued: RunResultMessage[] = [];
  const roomB = roomWith([{ path: "main.py", content: "" }], "main.py");
  const runB = runCodeInRoom(roomB, "Bob", (message) => queued.push(message), deps(executor, shared));

  assert.deepEqual(queued.map((message) => message.status), ["queued"], "room B waits");
  openGate();

  const [a, b] = await Promise.all([searching, runB]);

  assert.deepEqual(order, ["gen 100", "room B", "gen 101"]);
  assert.equal(b.status, "ok");
  assert.equal(a.result.stopped, true);
  assert.equal(queue.active, 0);
  assert.equal(queue.waiting, 0);
});

test("a generator that ignores its seed gets a warning", async () => {
  const room = stressRoom();
  const executor = fakeExecutor({
    "gen.py": () => ({ stdout: "5\n" }),
    "brute.py": twice,
    "sol.py": twice,
  });
  const { result } = await stress(room, executor, { budgetMs: 150 });

  assert.equal(room.stressRun?.outcome, "no_difference");
  assert.match(room.stressRun?.warning || "", /^A\/gen\.py printed the same input for seeds 100 and 101\. Does it seed/);
  assert.match(result.output, /\nWarning: A\/gen\.py printed the same input/);
});

test("the generator, the brute force and the solution each get their own limits", async () => {
  const seen: ExecRequest[] = [];
  const room = stressRoom();
  const executor = fakeExecutor(
    {
      "gen.py": () => ({ verdict: "output_limit", exitCode: null, signal: "SIGKILL", outputTruncated: true }),
      "brute.py": twice,
      "sol.py": twice,
    },
    { seen }
  );
  const { result } = await stress(room, executor);
  const [generator] = runs(seen);

  assert.equal(generator.limits.cpuMs, 2000);
  // What the generator prints becomes stress.in, a room file.
  assert.equal(generator.limits.outputBytes, ROOM_LIMITS.maxFileSize);
  assert.equal(room.stressRun?.outcome, "generator_failed");
  assert.match(room.stressRun?.detail || "", /^A\/gen\.py failed on seed 100: it printed more than 256 KiB, the most a room file may hold\.$/);
  assert.equal(result.status, "output_limit");

  // The brute force may take the longest time a room may choose
  // (RUN_TIME_LIMIT_MAX_MS); the solution gets the run limits.
  const fine: ExecRequest[] = [];

  await stress(
    stressRoom(),
    fakeExecutor({ "gen.py": printSeed, "brute.py": twice, "sol.py": () => ({ stdout: "wrong" }) }, { seen: fine })
  );
  assert.equal(runs(fine)[1].limits.cpuMs, limits.maxRunCpuMs);
  assert.equal(limits.maxRunCpuMs, 10_000);
  assert.deepEqual(runs(fine)[2].limits, limits.run);
});

test("all three programs use the room's run settings; the solution its time limit", async () => {
  const seen: ExecRequest[] = [];
  const room = roomWith(
    [
      { path: "A/sol.cpp", content: "solution" },
      { path: "A/gen.cpp", content: "generator" },
      { path: "A/brute.cpp", content: "brute force" },
    ],
    "A/sol.cpp"
  );

  room.runConfig = { cppStandard: "20", buildMode: "debug", pythonImpl: "cpython", timeLimitMs: 2000 };

  const executor = fakeExecutor(
    { "gen.cpp": printSeed, "brute.cpp": twice, "sol.cpp": () => ({ stdout: "wrong\n" }) },
    { seen }
  );
  const { result } = await stress(room, executor, {}, { features: { debugBuild: true } });
  const compiles = seen.filter((req) => req.step === "compile");
  const [generator, brute, solution] = runs(seen);

  assert.equal(compiles.length, 3);

  for (const compile of compiles) {
    assert.equal(compile.argv.includes("-std=c++20"), true, JSON.stringify(compile.argv));
    assert.equal(compile.argv.includes("-fsanitize=address,undefined"), true);
  }

  // Debug builds get the debug memory limit; the solution three times the
  // room's 2 s, the brute force the most a room may choose.
  assert.deepEqual(
    [generator.limits.cpuMs, brute.limits.cpuMs, solution.limits.cpuMs],
    [2000, limits.maxRunCpuMs, 6000]
  );
  assert.deepEqual(
    [generator.limits.memoryMb, brute.limits.memoryMb, solution.limits.memoryMb],
    [limits.debugRunMemoryMb, limits.debugRunMemoryMb, limits.debugRunMemoryMb]
  );
  assert.equal(result.profile, "C++20, debug");
  assert.equal(result.timeLimitMs, 6000);
  assert.match(result.output, /\n\[C\+\+20, debug, time limit 6 s\]\n/);
  assert.equal(room.runHistory[0].profile, "C++20, debug");
  assert.equal(room.runHistory[0].timeLimitMs, 6000);

  // A server without the sanitizer runtime refuses, as it would a run.
  const refused = prepareStressRun(room, "Alice", {}, deps(executor, { features: { debugBuild: false } }));

  assert.equal(refused.ok, false);
  assert.match(refused.ok ? "" : refused.reason, /^The solution, A\/sol\.cpp, cannot run: Debug builds are not available .*Choose Release in the run settings\.$/);
});

test("a compile error names the program that did not compile; the others are not built", async () => {
  const seen: ExecRequest[] = [];
  const room = roomWith(
    [
      { path: "A/sol.cpp", content: "solution" },
      { path: "A/gen.cpp", content: "generator" },
      { path: "A/brute.py", content: "brute force" },
    ],
    "A/sol.cpp"
  );
  const executor = fakeExecutor(
    { "gen.cpp": printSeed, "brute.py": twice, "sol.cpp": twice },
    { seen, compile: { "gen.cpp": { verdict: "runtime_error", exitCode: 1, stderr: "gen.cpp:1: error: x" } } }
  );
  const { result } = await stress(room, executor);

  assert.deepEqual(
    seen.map((req) => req.step),
    ["compile"]
  );
  assert.equal(room.stressRun?.outcome, "compile_error");
  assert.equal(room.stressRun?.detail, "A/gen.cpp did not compile.\ngen.cpp:1: error: x");
  assert.equal(result.status, "compile_error");
  assert.match(result.output, /^\[Compile failed\]\nA\/gen\.cpp did not compile\.\n\ngen\.cpp:1: error: x/);
});

test("compiled programs each keep their own build while the search runs", async () => {
  const room = roomWith(
    [
      { path: "A/sol.cpp", content: "solution" },
      { path: "A/gen.cpp", content: "generator" },
      { path: "A/brute.cpp", content: "brute force" },
    ],
    "A/sol.cpp"
  );
  const executor = fakeExecutor({
    "gen.cpp": printSeed,
    "brute.cpp": twice,
    "sol.cpp": ({ stdin }) => ({ stdout: stdin === "101\n" ? "0\n" : `${Number(stdin) * 2}\n` }),
  });

  await stress(room, executor);

  assert.equal(room.stressRun?.outcome, "difference");
  assert.equal(room.stressRun?.failingSeed, 101);
});

test("a failing case the room cannot hold is reported, and nothing is saved", async () => {
  // A room that already has as many files as it may.
  const fillers = Array.from({ length: ROOM_LIMITS.maxFiles - 3 }, (_, index) => ({
    path: `notes/${index}.txt`,
    content: "",
  }));
  const room = stressRoom(fillers);
  const executor = fakeExecutor({ "gen.py": printSeed, "brute.py": twice, "sol.py": () => ({ stdout: "0\n" }) });
  const { result } = await stress(room, executor);

  assert.equal(room.stressRun?.outcome, "difference");
  assert.equal(room.stressRun?.savedPaths, undefined);
  assert.match(
    room.stressRun?.detail || "",
    /^Seed 100: Line 1: expected "200", found "0"\. The failing case was not saved: the room already has the most files it may hold \(200\)\.$/
  );
  assert.equal(room.files.length, ROOM_LIMITS.maxFiles);
  assert.match(result.output, /The failing case was not saved/);
});

test("a search stopped while it waits for a runner never starts; a full queue refuses one", async () => {
  const one = { ...limits, maxConcurrent: 1, queueMax: 4 };
  const queue = createRunQueue(one);
  const release = await queue.acquire();
  const stop = new AbortController();
  const seen: ExecRequest[] = [];
  const room = stressRoom();
  const pending = stress(
    room,
    fakeExecutor({ "gen.py": printSeed, "brute.py": twice, "sol.py": twice }, { seen }),
    {},
    { limits: one, queue },
    { signal: stop.signal }
  );

  await sleep(20);
  stop.abort({ stoppedBy: "Alice" });

  const { result } = await pending;

  assert.deepEqual(seen, []);
  assert.equal(result.status, "rejected");
  assert.equal(result.stopped, true);
  assert.equal(result.kind, "stress");
  assert.equal(room.stressRun?.outcome, "stopped");
  assert.equal(room.stressRun?.detail, "Stopped by Alice before it started.");
  assert.equal(room.runHistory.length, 0);

  const busy = { ...limits, maxConcurrent: 1, queueMax: 0 };
  const full = await stress(room, fakeExecutor({}), {}, { limits: busy, queue: createRunQueue({ ...busy, maxConcurrent: 0 }) });

  release();
  assert.equal(full.result.status, "rejected");
  assert.equal(room.stressRun?.outcome, "rejected");
  assert.match(room.stressRun?.detail || "", /busy/);
});

test("the programs are found next to the solution in any language; what is missing is explained", () => {
  const files = (...paths: string[]) => paths.map((filePath) => ({ path: filePath, content: "" }));

  assert.equal(findStressProgram(files("A/sol.cpp", "A/gen.py", "A/gen.kt"), "A/sol.cpp", "gen"), "A/gen.py");
  assert.equal(findStressProgram(files("A/sol.cpp", "A/gen.py", "A/gen.cpp"), "A/sol.cpp", "gen"), "A/gen.cpp");
  assert.equal(findStressProgram(files("sol.py", "brute.java"), "sol.py", "brute"), "brute.java");
  assert.equal(findStressProgram(files("A/sol.py", "gen.py", "A/B/gen.py", "A/gen.txt"), "A/sol.py", "gen"), undefined);

  const executor = fakeExecutor({});
  const refusal = (room: Room, request: StressRequest = {}) => {
    const prepared = prepareStressRun(room, "Alice", request, deps(executor));

    return prepared.ok ? "" : prepared.reason;
  };
  const noGenerator = roomWith(files("A/sol.py", "A/brute.py"), "A/sol.py");

  assert.match(refusal(noGenerator), /^No generator next to A\/sol\.py\. Add one to A, such as gen\.py or gen\.cpp: it prints one random input, and uses its first argument as the random seed\.$/);
  assert.equal(noGenerator.stressRun, undefined, "nothing changes");
  assert.match(refusal(roomWith(files("sol.py", "gen.py"), "sol.py")), /^No brute-force solution next to sol\.py\. Add one to the top folder/);
  assert.equal(refusal(stressRoom(), { generatorPath: "B/gen.py" }), 'File "B/gen.py" not found.');
  assert.equal(
    refusal(stressRoom(), { brutePath: "A/sol.py" }),
    "The solution, the generator and the brute force must be three different files."
  );
  assert.match(
    refusal(stressRoom([{ path: "A/brute.txt", content: "" }]), { brutePath: "A/brute.txt" }),
    /^The brute force, A\/brute\.txt, cannot run: Only C, C\+\+, Python/
  );
  assert.equal(refusal(roomWith([], "")), "Open the solution first.");

  // Paths given explicitly win; the budget is clamped to the server's maximum.
  const room = stressRoom([{ path: "B/other.py", content: "" }]);
  const prepared = prepareStressRun(room, "Alice", { generatorPath: "B/other.py", budgetMs: 10 ** 9, seed: 7 }, deps(executor));

  assert.ok(prepared.ok);
  assert.equal(prepared.run.generatorPath, "B/other.py");
  assert.equal(prepared.run.budgetMs, limits.stressMaxBudgetMs);
  assert.equal(prepared.run.seed, 7);
  assert.equal(prepared.run.outcome, "running");
  assert.equal(room.stressRun, prepared.run, "the room shows it before it starts");

  const defaults = prepareStressRun(stressRoom(), "Alice", {}, deps(executor));

  assert.ok(defaults.ok);
  assert.equal(defaults.run.budgetMs, DEFAULT_STRESS_BUDGET_MS);
  assert.ok(Number.isSafeInteger(defaults.run.seed) && defaults.run.seed > 0);
});
