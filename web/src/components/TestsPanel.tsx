import { lazy, Suspense, useState } from "react";
import {
  defaultTestIndex,
  describeTest,
  formatTestMemory,
  formatTestTime,
  INTERACTIVE_HINT,
  TEST_NAMING_HINT,
  testRunHeadline,
  testRunTone,
  verdictLabel,
  verdictTone,
} from "../lib/sampleTests";
import type { FileItem, TestCaseResult, TestRun } from "../protocol";

const OutputDiff = lazy(() => import("./OutputDiff"));

function TextBlock({ title, text }: { title: string; text: string }) {
  return (
    <section className="test-block">
      <h3>{title}</h3>
      <pre className="test-text">{text || "(empty)"}</pre>
    </section>
  );
}

/** An interactive test's conversation, line by line, saying who wrote each. */
function Transcript({ testCase }: { testCase: TestCaseResult }) {
  const lines = testCase.transcript ?? [];

  return (
    <section className="test-block">
      <h3>Conversation</h3>
      {lines.length === 0 ? (
        <pre className="test-text">(Neither program wrote a line to the other.)</pre>
      ) : (
        <ol className="transcript" data-testid="transcript">
          {lines.map((line, index) => (
            <li key={index} className={`transcript-line from-${line.from}`}>
              <span className="transcript-who">{line.from === "solution" ? "solution →" : "← interactor"}</span>
              <code className="transcript-text">{line.text || " "}</code>
            </li>
          ))}
        </ol>
      )}
      {testCase.transcriptOmitted ? (
        <p className="muted">
          … and {testCase.transcriptOmitted} more line{testCase.transcriptOmitted === 1 ? "" : "s"}.
        </p>
      ) : null}
    </section>
  );
}

function TestDetails({ testCase, files }: { testCase: TestCaseResult; files: FileItem[] }) {
  const contentOf = (path: string | undefined) =>
    path === undefined ? undefined : files.find((file) => file.path === path)?.content;
  const expected = contentOf(testCase.answerPath);
  const input = contentOf(testCase.inputPath);
  const ran = testCase.verdict !== "not_run";
  // When the program crashed or was stopped, its error output says most.
  const stderrFirst = verdictTone(testCase.verdict) === "bad" && testCase.verdict !== "wrong_answer";
  const stderr = testCase.stderr ? <TextBlock title="stderr" text={testCase.stderr} /> : null;
  // An interactive test: the conversation instead of outputs to compare,
  // and its input file is the interactor's (none for a folder without tests).
  const interactive = testCase.transcript !== undefined;

  return (
    <div className="test-details" aria-label={`Test ${testCase.name}`}>
      <p className="test-verdict-line" data-testid="test-difference">
        <strong>Test {testCase.name}:</strong> {describeTest(testCase)}
      </p>

      {stderrFirst ? stderr : null}

      {interactive ? (
        ran ? <Transcript testCase={testCase} /> : null
      ) : ran && testCase.answerPath && expected !== undefined ? (
        <section className="test-block">
          <div className="test-diff-titles">
            <h3>Expected ({testCase.answerPath})</h3>
            <h3>Output</h3>
          </div>
          <Suspense fallback={<p className="muted">Loading the comparison…</p>}>
            <OutputDiff expected={expected} actual={testCase.stdout} />
          </Suspense>
        </section>
      ) : ran ? (
        <>
          {testCase.answerPath ? (
            <p className="muted">{testCase.answerPath} is no longer in the room.</p>
          ) : null}
          <TextBlock title="Output" text={testCase.stdout} />
        </>
      ) : null}

      {testCase.inputPath ? (
        <TextBlock
          title={interactive ? `Input of the interactor (${testCase.inputPath})` : `Input (${testCase.inputPath})`}
          text={input ?? "(This file is no longer in the room.)"}
        />
      ) : null}
      {stderrFirst ? null : stderr}
    </div>
  );
}

export function TestsPanel({
  run,
  files,
  waiting,
}: {
  run: TestRun | undefined;
  /** The room's files, for each test's input and expected output. */
  files: FileItem[];
  /** The run is queued behind other rooms' runs. */
  waiting: boolean;
}) {
  // A test picked by hand stays picked until the next run.
  const [picked, setPicked] = useState<{ runId: string; index: number } | null>(null);

  if (!run) {
    return (
      <div className="tab-body" role="tabpanel">
        <p className="muted pad">
          No tests have been run yet. {TEST_NAMING_HINT} The controller runs them all with
          Run tests (Ctrl+Shift+Enter). {INTERACTIVE_HINT}
        </p>
      </div>
    );
  }

  const index = picked?.runId === run.id ? picked.index : defaultTestIndex(run);
  const selected = run.cases[index];
  const showList = run.state !== "compile_error" && run.state !== "rejected";
  // Only the sandbox measures memory; without it the column stays out of the way.
  const showMemory = run.cases.some((testCase) => testCase.memoryKb !== undefined);

  return (
    <div className="tab-body tests-tab" role="tabpanel">
      <div className="tests-summary">
        <span className={`badge ${testRunTone(run)}`} data-testid="tests-headline">
          {testRunHeadline(run)}
        </span>
        <span className="muted tests-meta">
          {run.solutionPath}
          {run.interactorPath ? ` with ${run.interactorPath}` : ""} · run by {run.runner}
          {run.compileCached ? " · compile skipped, code unchanged" : ""}
        </span>
      </div>

      {run.omitted ? (
        <p className="tests-note">
          Only the first {run.total} of {run.total + run.omitted} tests were run.
        </p>
      ) : null}
      {run.message && (run.state === "system_error" || run.state === "rejected" || run.stopped) ? (
        <p className="tests-note">{run.message}</p>
      ) : null}
      {run.state === "compile_error" ? (
        <pre className="console-output">{run.compileOutput}</pre>
      ) : null}

      {showList ? (
        <div className="tests-body">
          <ul className={showMemory ? "tests-list" : "tests-list no-memory"} aria-label="Tests">
            {run.cases.map((testCase, position) => (
              <li key={position}>
                <button
                  type="button"
                  className={position === index ? "test-row selected" : "test-row"}
                  aria-pressed={position === index}
                  onClick={() => setPicked({ runId: run.id, index: position })}
                >
                  <span className="test-name">{testCase.name}</span>
                  <span
                    className={`badge ${verdictTone(testCase.verdict)}`}
                    title={
                      testCase.approximate
                        ? "Accepted after ignoring letter case or numeric differences up to 1e-6"
                        : undefined
                    }
                  >
                    {verdictLabel(testCase)}
                  </span>
                  <span className="test-stat">{formatTestTime(testCase)}</span>
                  {showMemory ? (
                    <span className="test-stat">{formatTestMemory(testCase)}</span>
                  ) : null}
                </button>
              </li>
            ))}
            {run.state === "running" && run.cases.length < run.total ? (
              <li className="test-pending">
                <span className="spinner" aria-hidden="true" />
                {waiting
                  ? "Waiting for a free runner…"
                  : `Running test ${run.cases.length + 1} of ${run.total}…`}
              </li>
            ) : null}
          </ul>

          {selected ? <TestDetails testCase={selected} files={files} /> : null}
        </div>
      ) : null}
    </div>
  );
}
