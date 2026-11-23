// "Run tests": build the solution once, run it on every sample test next to
// it, and judge each output against the expected one. Live results go to
// clients with capability "tests"; everyone gets the room's `testRun` and a
// readable summary in a final `run_result`.
import path from "path";
import { checkRunConfig, runOptionsFor } from "./runConfig";
import { compileFailureOutput, profileLine, seconds, syncNotes } from "./runner";
import {
  appendRunRecord,
  createId,
  languageFor,
  notStartedResult,
  rejectedResult,
  resolveRunner,
  runJob,
  runSource,
  snapshotFiles,
  stopLabel,
  type RunnerDeps,
} from "./runJob";
import type { ExecResult } from "./sandbox/executor";
import { describeProfile } from "./sandbox/languages";
import type { RunnerLimits } from "./sandbox/limits";
import {
  compareOutputs,
  describeDifference,
  findSampleTests,
  VERDICT_LABELS,
  type SampleTest,
} from "./sampleTests";
import type {
  Room,
  RunResultMessage,
  RunStatus,
  TestCaseResult,
  TestCaseResultMessage,
  TestRun,
  TestRunState,
  TestVerdict,
} from "./types";

/** What the room state keeps of each test's output; see `TestRun`. */
const KEPT_STDOUT = 2 * 1024;
const KEPT_STDERR = 1024;
const KEPT_COMPILE_OUTPUT = 8 * 1024;
/** Each block of the first failure in the text summary. */
const SUMMARY_BLOCK = 2000;

export type TestRunOptions = {
  /** "queued" and "running" results, for every member. */
  onProgress?: (message: RunResultMessage) => void;
  /** Each test as it finishes, for members with capability "tests". */
  onCase?: (message: TestCaseResultMessage) => void;
  /**
   * Stops the run: the test in progress is killed, and every test that did
   * not finish is "not_run". See `Job.signal`.
   */
  signal?: AbortSignal;
};

export type PreparedTestRun = {
  ok: true;
  /** Already the room's `testRun`, in state "running". */
  run: TestRun;
  start(options?: TestRunOptions): Promise<RunResultMessage>;
};

/** Cut `value` to about `max` characters, saying so. */
export function clipText(value: string, max: number): string {
  if (value.length <= max) return value;

  // Never end on half of a surrogate pair.
  const end = /[\uD800-\uDBFF]/.test(value[max - 1]) ? max - 1 : max;

  return `${value.slice(0, end)}\n[... shortened]\n`;
}

/** How a test went, from how its execution ended and the expected output. */
export function judgeTest(
  test: SampleTest,
  result: ExecResult,
  answer: string | undefined
): TestCaseResult {
  const base = {
    name: test.name,
    inputPath: test.inputPath,
    ...(test.answerPath ? { answerPath: test.answerPath } : {}),
    ...(result.cpuTimeMs !== undefined ? { cpuTimeMs: result.cpuTimeMs } : {}),
    wallTimeMs: result.wallTimeMs,
    ...(result.memoryKb !== undefined ? { memoryKb: result.memoryKb } : {}),
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
  };

  if (result.verdict !== "ok" && result.verdict !== "system_error") {
    return { ...base, verdict: result.verdict };
  }

  if (answer === undefined) return { ...base, verdict: "no_answer" };

  const comparison = compareOutputs(answer, result.stdout);

  if (!comparison.ok) {
    return { ...base, verdict: "wrong_answer", firstDifference: comparison.difference };
  }

  return { ...base, verdict: "accepted", ...(comparison.approximate ? { approximate: true } : {}) };
}

function notRun(test: SampleTest): TestCaseResult {
  return {
    name: test.name,
    inputPath: test.inputPath,
    ...(test.answerPath ? { answerPath: test.answerPath } : {}),
    verdict: "not_run",
    exitCode: null,
    stdout: "",
    stderr: "",
  };
}

/** The copy of a test kept in the room state, which is sent often. */
function forRoomState(testCase: TestCaseResult): TestCaseResult {
  return {
    ...testCase,
    stdout: clipText(testCase.stdout, KEPT_STDOUT),
    stderr: clipText(testCase.stderr, KEPT_STDERR),
  };
}

/** Verdicts of tests that ran to the end; the others stopped the program. */
const COMPLETED: ReadonlySet<TestVerdict> = new Set(["accepted", "wrong_answer", "no_answer"]);
/** Execution verdicts, least severe first: the status of a run shows the worst. */
const SEVERITY: readonly TestVerdict[] = ["runtime_error", "output_limit", "memory_limit", "time_limit"];

/**
 * The status of a finished test run in the legacy `run_result`, from the
 * frozen list: "ok" when every test ran to the end, whatever the outputs
 * (the summary says how many passed), else the worst way a program stopped.
 */
export function testRunStatus(cases: readonly TestCaseResult[]): RunStatus {
  let worst = -1;

  for (const testCase of cases) {
    worst = Math.max(worst, SEVERITY.indexOf(testCase.verdict));
  }

  return worst >= 0 ? (SEVERITY[worst] as RunStatus) : "ok";
}

function verdictText(testCase: TestCaseResult): string {
  return testCase.verdict === "accepted" && testCase.approximate
    ? "accepted (approximately)"
    : VERDICT_LABELS[testCase.verdict];
}

function timeText(testCase: TestCaseResult): string {
  const ms = testCase.cpuTimeMs ?? testCase.wallTimeMs;

  return testCase.verdict === "not_run" || ms === undefined ? "" : `${ms} ms`;
}

/** One line per test: name, verdict and time, in columns. */
function testTable(cases: readonly TestCaseResult[]): string {
  const nameWidth = Math.max(4, ...cases.map((testCase) => testCase.name.length)) + 2;
  const verdictWidth = Math.max(7, ...cases.map((testCase) => verdictText(testCase).length)) + 2;
  const rows = cases.map(
    (testCase) =>
      `${testCase.name.padEnd(nameWidth)}${verdictText(testCase).padEnd(verdictWidth)}${timeText(testCase)}`.trimEnd()
  );

  return `${"Test".padEnd(nameWidth)}${"Verdict".padEnd(verdictWidth)}Time\n${rows.join("\n")}\n`;
}

function block(title: string, text: string): string {
  const body = text ? clipText(text, SUMMARY_BLOCK) : "(empty)";

  return `${title}:\n${body}${body.endsWith("\n") ? "" : "\n"}\n`;
}

/** Why the first failing test failed, with its input and outputs. */
function failureDetails(
  testCase: TestCaseResult,
  input: string,
  answer: string | undefined,
  limits: RunnerLimits
): string {
  let reason: string;

  switch (testCase.verdict) {
    case "wrong_answer":
      reason = testCase.firstDifference ? describeDifference(testCase.firstDifference) : "";
      break;
    case "time_limit":
      reason = `Stopped after ${seconds(limits.run.cpuMs)} seconds.`;
      break;
    case "memory_limit":
      reason = `Used more than ${limits.run.memoryMb} MB.`;
      break;
    case "output_limit":
      reason = `Output was cut off at ${Math.round(limits.run.outputBytes / 1024)} KiB.`;
      break;
    default:
      reason = `Exit code: ${testCase.exitCode ?? "none (killed)"}.`;
  }

  let text = `First failure: test ${testCase.name} (${verdictText(testCase)})\n${reason}\n\n`;

  text += block(`Input (${testCase.inputPath})`, input);
  text += block("Output", testCase.stdout);

  if (testCase.answerPath && answer !== undefined) {
    text += block(`Expected (${testCase.answerPath})`, answer);
  }

  if (testCase.stderr) text += block("stderr", testCase.stderr);

  return text;
}

/**
 * The readable summary of a test run that got past the compiler: one line
 * per test, then why the first failing test failed.
 */
function summaryText(
  run: TestRun,
  details: {
    userName: string;
    profile: string;
    /** The time limit the tests ran with; absent when none ran. */
    timeLimitMs: number | undefined;
    systemError: string | null;
    /** `stopLabel` of a run that was stopped. */
    stopped: string | null;
    firstFailure: { testCase: TestCaseResult; input: string; answer: string | undefined } | null;
    limits: RunnerLimits;
  }
): string {
  const { systemError, stopped, firstFailure } = details;
  const ran = run.cases.filter((testCase) => testCase.verdict !== "not_run").length;
  let text = systemError
    ? `[Run system error]\n${systemError}\n\n`
    : stopped
      ? `[${stopped}]\n${ran} of ${run.total} tests ran, ${run.passed} passed.\n`
      : `[Tests by ${details.userName}: ${run.passed} of ${run.total} passed]\n`;
  const unanswered = run.cases.filter((testCase) => !testCase.answerPath).length;

  if (!systemError && unanswered > 0) {
    text += `(${unanswered} ${unanswered === 1 ? "test has" : "tests have"} no .ans file to compare with)\n`;
  }

  text += `Solution: ${run.solutionPath}\n`;
  text += `${profileLine(details.profile, details.timeLimitMs)}\n${testTable(run.cases)}\n`;

  if (run.omitted) {
    text += `Only the first ${run.total} of ${run.total + run.omitted} tests were run.\n\n`;
  }

  if (firstFailure) {
    text += failureDetails(
      firstFailure.testCase,
      firstFailure.input,
      firstFailure.answer,
      details.limits
    );
  }

  return text;
}

/** Finish the room's test run: fill in the tests it did not get to. */
function endRun(
  run: TestRun,
  state: Exclude<TestRunState, "running">,
  tests: readonly SampleTest[],
  extra: Partial<Pick<TestRun, "compileOutput" | "message" | "stopped">> = {}
): void {
  for (let index = run.cases.length; index < tests.length; index++) {
    run.cases.push(notRun(tests[index]));
  }

  Object.assign(run, extra, { state, finishedAt: new Date().toISOString() });
}

/**
 * Set up a test run of a solution (the room's active file by default): find
 * its tests and make the room's `testRun` show that it is about to run.
 * Nothing waits here, so the room update sent when the run starts already
 * includes it. Throws, like `runCodeInRoom`, when the file cannot be run.
 */
export function prepareTestRun(
  room: Room,
  userName: string,
  deps: RunnerDeps = {},
  solutionPath = room.activeFilePath
): PreparedTestRun | { ok: false; reason: string } {
  if (!room.files.some((file) => file.path === solutionPath)) {
    throw new Error(
      solutionPath === room.activeFilePath ? "Active file not found" : `File "${solutionPath}" not found`
    );
  }

  const runner = resolveRunner(deps);
  const { limits } = runner;
  const language = languageFor(solutionPath, runner.executor);
  // The tests and the job work on the same copy of the files, and with the
  // run settings of the moment the run was asked for.
  const files = snapshotFiles(room);
  // Kept with the run, so the solution can be restored as it was tested.
  const source = runSource(files, solutionPath);
  const config = { ...room.runConfig };
  const profile = describeProfile(language, config);

  checkRunConfig(language, config, runOptionsFor(deps));

  const { tests, found } = findSampleTests(files, solutionPath);
  const solutionDir = path.posix.dirname(solutionPath);

  if (tests.length === 0) {
    const folder = solutionDir === "." ? "the top folder" : solutionDir;

    return {
      ok: false,
      reason: `No tests next to ${solutionPath}. Add tests to ${folder}: 1.in with the input, and 1.ans with the expected output.`,
    };
  }

  const contents = new Map(files.map((file) => [file.path, file.content]));
  const run: TestRun = {
    id: createId("tests"),
    runner: userName,
    solutionPath,
    startedAt: new Date().toISOString(),
    state: "running",
    passed: 0,
    total: tests.length,
    ...(found > tests.length ? { omitted: found - tests.length } : {}),
    cases: [],
  };

  room.testRun = run;

  async function start(options: TestRunOptions = {}): Promise<RunResultMessage> {
    const onCase = options.onCase ?? (() => {});

    try {
      const outcome = await runJob(
        runner,
        {
          room,
          userName,
          files,
          config,
          onProgress: options.onProgress,
          signal: options.signal,
          kind: "tests",
        },
        async (job) => {
          let compileCached: boolean | undefined;
          // Known once there is a program to run (a debug build gets more).
          let timeLimitMs: number | undefined = undefined;
          let runLimits = limits.run;
          let systemError: string | null = null;
          let stopped = false;
          // The first failing test in full; the room state keeps a shorter copy.
          let firstFailure: TestCaseResult | null = null;

          const finish = (
            status: RunStatus,
            output: string,
            stats: Pick<
              RunResultMessage,
              "exitCode" | "cpuTimeMs" | "wallTimeMs" | "memoryKb" | "outputTruncated"
            >
          ): RunResultMessage => {
            const summary = `${run.passed}/${run.total} passed`;
            const message: RunResultMessage = {
              type: "run_result",
              output,
              stdout: "",
              stderr: "",
              timedOut: status === "time_limit",
              runner: userName,
              status,
              ...stats,
              compileCached,
              kind: "tests",
              profile,
              timeLimitMs,
              ...(stopped ? { stopped: true } : {}),
            };

            appendRunRecord(room, {
              runner: userName,
              filePath: solutionPath,
              language,
              startedAt: job.startedAt,
              finishedAt: new Date().toISOString(),
              output,
              stdout: "",
              stderr: "",
              exitCode: message.exitCode,
              timedOut: message.timedOut,
              // Each test reads its own input file.
              stdinMode: "file",
              stdinContent: "",
              status,
              cpuTimeMs: message.cpuTimeMs,
              wallTimeMs: message.wallTimeMs,
              memoryKb: message.memoryKb,
              outputTruncated: message.outputTruncated,
              compileCached,
              kind: "tests",
              summary,
              profile,
              timeLimitMs,
              ...(stopped ? { stopped: true } : {}),
            }, source);

            return message;
          };

          /** The run was stopped: what ran is kept, the rest is "not_run". */
          const finishStopped = (executed: readonly TestCaseResult[]): RunResultMessage => {
            const label = stopLabel(job.signal);
            const sync = job.syncBack();

            stopped = true;
            endRun(run, "finished", tests, {
              stopped: true,
              message: `${label} after ${executed.length} of ${run.total} tests.`,
            });

            const output =
              summaryText(run, {
                userName,
                profile,
                timeLimitMs,
                systemError: null,
                stopped: label,
                firstFailure: firstFailure && {
                  testCase: firstFailure,
                  input: contents.get(firstFailure.inputPath) ?? "",
                  answer: firstFailure.answerPath ? contents.get(firstFailure.answerPath) : undefined,
                },
                limits: { ...limits, run: runLimits },
              }) + syncNotes(compileCached, sync.incomplete);

            // A stop is reported with an existing status, as a program that
            // was killed: older clients do not know a "stopped" status.
            return finish("runtime_error", output, { exitCode: null });
          };

          job.progress(
            `[Running ${tests.length} test${tests.length === 1 ? "" : "s"} by ${userName}...]\n`
          );

          const build = await job.build(solutionPath, language);

          if (!build.ok) {
            const compile = build.compile;

            compileCached = false;

            if (compile.stopped) return finishStopped([]);

            if (compile.verdict === "system_error") {
              const reason = compile.systemError || "The compiler could not be started.";

              endRun(run, "system_error", tests, { message: reason });
              return finish("system_error", `[Run system error]\n${reason}\n`, {
                exitCode: compile.exitCode,
              });
            }

            endRun(run, "compile_error", tests, {
              compileOutput: clipText(
                compile.stderr || compile.stdout || "Compilation failed.",
                KEPT_COMPILE_OUTPUT
              ),
            });
            return finish("compile_error", compileFailureOutput(compile, profile), {
              exitCode: compile.exitCode,
              wallTimeMs: compile.wallTimeMs,
            });
          }

          const program = build.program;

          timeLimitMs = program.limits.cpuMs;
          runLimits = program.limits;

          if (program.compile !== "none") {
            compileCached = program.compile === "cached";
            run.compileCached = compileCached;
          }

          const executed: TestCaseResult[] = [];

          for (const [index, test] of tests.entries()) {
            if (index > 0) await job.yieldSlot();

            const result = await job.execute(program, {
              dir: solutionDir,
              stdin: contents.get(test.inputPath) ?? "",
            });

            // The test that was cut short has no verdict: it is "not_run",
            // like the ones after it.
            if (result.stopped) return finishStopped(executed);

            if (result.verdict === "system_error") {
              systemError = result.systemError || "The program could not be started.";
              break;
            }

            const testCase = judgeTest(
              test,
              result,
              test.answerPath ? contents.get(test.answerPath) : undefined
            );

            executed.push(testCase);
            run.cases.push(forRoomState(testCase));

            if (testCase.verdict === "accepted") run.passed += 1;

            if (!firstFailure && testCase.verdict !== "accepted" && testCase.verdict !== "no_answer") {
              firstFailure = testCase;
            }

            onCase({
              type: "test_case_result",
              runId: run.id,
              index,
              total: tests.length,
              case: testCase,
            });
          }

          const sync = job.syncBack();

          endRun(run, systemError ? "system_error" : "finished", tests, {
            ...(systemError ? { message: systemError } : {}),
          });

          const status: RunStatus = systemError ? "system_error" : testRunStatus(run.cases);
          const output =
            summaryText(run, {
              userName,
              profile,
              timeLimitMs,
              systemError,
              stopped: null,
              firstFailure: firstFailure && {
                testCase: firstFailure,
                input: contents.get(firstFailure.inputPath) ?? "",
                answer: firstFailure.answerPath ? contents.get(firstFailure.answerPath) : undefined,
              },
              // A debug build ran with its own, higher limits.
              limits: { ...limits, run: program.limits },
            }) + syncNotes(compileCached, sync.incomplete);
          const failed = executed.find((testCase) => !COMPLETED.has(testCase.verdict));
          const most = (pick: (testCase: TestCaseResult) => number | undefined) => {
            const values = executed.map(pick).filter((value): value is number => value !== undefined);

            return values.length > 0 ? Math.max(...values) : undefined;
          };

          return finish(status, output, {
            exitCode: failed ? failed.exitCode : executed.length > 0 ? 0 : null,
            cpuTimeMs: most((testCase) => testCase.cpuTimeMs),
            wallTimeMs: most((testCase) => testCase.wallTimeMs),
            memoryKb: most((testCase) => testCase.memoryKb),
            outputTruncated: executed.some((testCase) => testCase.verdict === "output_limit"),
          });
        }
      );

      if (!outcome.ok) {
        endRun(run, "rejected", tests, {
          message: outcome.stopped ? `${outcome.reason} before it started.` : outcome.reason,
          ...(outcome.stopped ? { stopped: true } : {}),
        });
        return notStartedResult(userName, outcome, "tests");
      }

      return outcome.value;
    } catch (error) {
      // The room must not show a run that is still going when it is not.
      if (run.state === "running") {
        endRun(run, "system_error", tests, {
          message: error instanceof Error ? error.message : String(error),
        });
      }

      throw error;
    }
  }

  return { ok: true, run, start };
}

/** Prepare and start a test run in one go; a "rejected" result when there are no tests. */
export async function runTestsInRoom(
  room: Room,
  userName: string,
  options: TestRunOptions = {},
  deps: RunnerDeps = {}
): Promise<RunResultMessage> {
  const prepared = prepareTestRun(room, userName, deps);

  return prepared.ok ? prepared.start(options) : rejectedResult(userName, prepared.reason, "tests");
}
