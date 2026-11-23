import { useEffect, useRef, useState } from "react";
import type {
  ControlEvent,
  FileItem,
  RunStatus,
  RunSummary,
  StdinMode,
  StressRun,
  TestRun,
} from "../protocol";
import type { RunOutput } from "../state/roomReducer";
import { StressPanel } from "./StressPanel";
import { TestsPanel } from "./TestsPanel";

export const STATUS_LABELS: Record<RunStatus, string> = {
  queued: "Queued",
  running: "Running",
  ok: "Finished",
  compile_error: "Compile error",
  runtime_error: "Runtime error",
  time_limit: "Time limit",
  memory_limit: "Memory limit",
  output_limit: "Output limit",
  rejected: "Not run",
  system_error: "System error",
};

function statusTone(status: RunStatus): string {
  if (status === "ok") return "ok";
  if (status === "queued" || status === "running") return "busy";
  if (status === "rejected") return "neutral";
  return "bad";
}

/**
 * A run's status. A stopped run carries an existing status for older
 * clients ("runtime_error", or "rejected" before it started), but here it
 * reads as what happened.
 */
export function StatusBadge({ status, stopped = false }: { status: RunStatus; stopped?: boolean }) {
  return stopped ? (
    <span className="badge neutral">Stopped</span>
  ) : (
    <span className={`badge ${statusTone(status)}`}>{STATUS_LABELS[status]}</span>
  );
}

function formatTime(iso: string): string {
  const date = new Date(iso);

  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function formatEvent(event: ControlEvent): string {
  const { actor, targetUserName: target, previousController, nextController } = event;

  switch (event.type) {
    case "assigned":
      return `${target} took control`;
    case "requested":
      return `${actor} asked for control`;
    case "approved":
    case "handed_over":
      return `${actor} gave control to ${target}`;
    case "rejected":
      return `${actor} declined ${target}'s request`;
    case "auto_transferred":
      return target
        ? `Control moved to ${target} (${previousController} left)`
        : `${previousController} left; nobody has control`;
    case "idle_transferred":
      return `Control moved to ${target} (${previousController} was idle)`;
    default:
      // A kind of change this version does not know yet.
      return nextController ? `${nextController} has control` : "Control changed";
  }
}

/**
 * What a running program has printed so far, laid out as its final result
 * will be. Only what it flushed is here: output a program keeps in its
 * buffer arrives when it exits.
 */
function LiveText({ live }: { live: { stdout: string; stderr: string } }) {
  const gap = (text: string) => (text.endsWith("\n") ? "" : "\n");

  return (
    <>
      {live.stdout ? `stdout:\n${live.stdout}${gap(live.stdout)}` : null}
      {live.stderr ? <span className="live-stderr">{`stderr:\n${live.stderr}${gap(live.stderr)}`}</span> : null}
    </>
  );
}

type Tab = "input" | "output" | "tests" | "stress" | "history" | "activity";

export function BottomPanel({
  canControl,
  stdinMode,
  consoleInput,
  inputFilePath,
  inputFileExists,
  output,
  running,
  runs,
  controlTimeline,
  testRun,
  stressRun,
  showStress = false,
  files,
  onConsoleInput,
  onStdinMode,
  onShowRun,
  onReuseInput,
  onOpenFile,
}: {
  canControl: boolean;
  stdinMode: StdinMode;
  consoleInput: string;
  /** Where file-mode stdin is read from, e.g. "A/input.in". */
  inputFilePath: string;
  inputFileExists: boolean;
  output: RunOutput | null;
  running: boolean;
  /** The run history, oldest first. */
  runs: RunSummary[];
  controlTimeline: ControlEvent[];
  /** The room's latest test run. */
  testRun: TestRun | undefined;
  /** The room's latest stress test; its tab shows only when the server has them. */
  stressRun: StressRun | undefined;
  /** Whether the server stress tests, so the Stress tab is worth showing. */
  showStress?: boolean;
  files: FileItem[];
  onConsoleInput: (value: string) => void;
  onStdinMode: (mode: StdinMode) => void;
  onShowRun: (run: RunSummary) => void;
  /** Puts the run's input back in the input box; resolves to whether it did. */
  onReuseInput: (run: RunSummary) => Promise<boolean>;
  /** Open a file in the editor, such as a stress test's saved case. */
  onOpenFile: (path: string) => void;
}) {
  const [tab, setTab] = useState<Tab>("input");
  // The run whose input is being fetched for "Reuse input".
  const [reusing, setReusing] = useState<string | null>(null);
  const lastOutputAt = useRef(output?.receivedAt ?? 0);
  const lastTestRunId = useRef(testRun?.id);
  const lastStressRunId = useRef(stressRun?.id);
  const testsRunning = testRun?.state === "running";
  const stressRunning = stressRun?.outcome === "running";

  // A new result is what people are waiting for: bring it to the front. Test
  // runs and stress tests have their own tabs, unless refused outright.
  useEffect(() => {
    if (output && output.receivedAt !== lastOutputAt.current) {
      lastOutputAt.current = output.receivedAt;

      if (output.kind === undefined || output.status === "rejected") setTab("output");
    }
  }, [output]);

  // Everyone watches a test run that starts. (A run that was already there
  // when this member joined is not news.) Its state is not checked: a quick
  // run may have started and ended by the time this renders.
  useEffect(() => {
    if (testRun && testRun.id !== lastTestRunId.current) {
      lastTestRunId.current = testRun.id;
      setTab("tests");
    }
  }, [testRun]);

  // The same for a stress test that starts.
  useEffect(() => {
    if (stressRun && stressRun.id !== lastStressRunId.current) {
      lastStressRunId.current = stressRun.id;
      setTab("stress");
    }
  }, [stressRun]);

  // While a program prints, the Output tab keeps its newest lines in view,
  // unless the member scrolled up to read.
  const outputBody = useRef<HTMLDivElement>(null);
  const followOutput = useRef(true);
  const liveText = output?.live ? output.live.stdout.length + output.live.stderr.length : -1;

  useEffect(() => {
    const body = outputBody.current;

    if (body && liveText >= 0 && followOutput.current) body.scrollTop = body.scrollHeight;
  }, [liveText]);


  const history = runs.slice().reverse();

  async function reuseInput(run: RunSummary) {
    setReusing(run.id);

    const reused = await onReuseInput(run);

    setReusing((current) => (current === run.id ? null : current));
    if (reused) setTab("input");
  }

  const testsLabel =
    testRun && testRun.state === "finished" && !testRun.stopped
      ? `Tests (${testRun.passed}/${testRun.total})`
      : "Tests";

  return (
    <section
      className={tab === "tests" ? "panel bottom-panel expanded" : "panel bottom-panel"}
      aria-label="Console"
    >
      <header className="tabs" role="tablist">
        {(
          [
            ["input", "Input"],
            ["output", "Output"],
            ["tests", testsLabel],
            ...(showStress || stressRun ? ([["stress", "Stress"]] as const) : []),
            ["history", `History${history.length ? ` (${history.length})` : ""}`],
            ["activity", "Activity"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={tab === id ? "tab selected" : "tab"}
            onClick={() => setTab(id)}
          >
            {label}
            {(id === "output" && running && !testsRunning && !stressRunning) ||
            (id === "tests" && testsRunning) ||
            (id === "stress" && stressRunning) ? (
              <span className="spinner" aria-label="running" />
            ) : null}
          </button>
        ))}
      </header>

      {tab === "input" ? (
        <div className="tab-body input-tab" role="tabpanel">
          <div className="segmented" role="radiogroup" aria-label="Where input comes from">
            {(
              [
                ["console", "Typed here"],
                ["file", "input.in file"],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={stdinMode === mode}
                className={stdinMode === mode ? "segment selected" : "segment"}
                disabled={!canControl}
                onClick={() => onStdinMode(mode)}
              >
                {label}
              </button>
            ))}
          </div>

          {stdinMode === "console" ? (
            <textarea
              className="console-input"
              aria-label="Program input"
              value={consoleInput}
              readOnly={!canControl}
              spellCheck={false}
              placeholder={
                canControl
                  ? "Type the program's input here, e.g.\n2 3"
                  : "The controller types the program's input here."
              }
              onChange={(event) => onConsoleInput(event.target.value)}
            />
          ) : (
            <p className="file-mode-note">
              Input is read from <code>{inputFilePath}</code>, next to the file being run.{" "}
              {inputFileExists
                ? "Edit that file to change the input."
                : "That file does not exist yet, so the program gets empty input."}
            </p>
          )}
        </div>
      ) : null}

      {tab === "output" ? (
        <div
          className="tab-body output-tab"
          role="tabpanel"
          ref={outputBody}
          onScroll={(event) => {
            const body = event.currentTarget;

            followOutput.current = body.scrollHeight - body.scrollTop - body.clientHeight < 24;
          }}
        >
          {output ? (
            <>
              <div className="output-meta">
                <StatusBadge status={output.status} stopped={output.stopped} />
                {output.runner ? <span className="muted">run by {output.runner}</span> : null}
                {output.live && output.status === "running" ? (
                  <span
                    className="muted live-note"
                    title="A program's output reaches the pipe when it is flushed (flush=True in Python, endl or fflush in C++); the rest arrives when it exits."
                  >
                    · live: output appears as the program flushes it
                  </span>
                ) : null}
              </div>
              <pre className="console-output" data-testid="run-output">
                {output.text}
                {output.live ? <LiveText live={output.live} /> : null}
              </pre>
            </>
          ) : (
            <p className="muted pad">
              Nothing has been run yet. The controller runs the open file with the Run
              button or Ctrl+Enter.
            </p>
          )}
        </div>
      ) : null}

      {tab === "tests" ? (
        <TestsPanel
          run={testRun}
          files={files}
          waiting={testsRunning && output?.kind === "tests" && output.status === "queued"}
        />
      ) : null}

      {tab === "stress" ? (
        <StressPanel
          run={stressRun}
          waiting={stressRunning && output?.kind === "stress" && output.status === "queued"}
          onOpenFile={onOpenFile}
        />
      ) : null}

      {tab === "history" ? (
        <div className="tab-body history-tab" role="tabpanel">
          {history.length === 0 ? (
            <p className="muted pad">No runs yet.</p>
          ) : (
            <ul className="history-list">
              {history.map((run) => (
                <li key={run.id}>
                  <button
                    type="button"
                    className="history-row"
                    onClick={() => {
                      onShowRun(run);
                      setTab("output");
                    }}
                  >
                    <span className="history-time">{formatTime(run.finishedAt)}</span>
                    <StatusBadge status={run.status} stopped={run.stopped} />
                    <span className="history-file">{run.filePath}</span>
                    {run.kind ? (
                      <span className="history-kind">
                        {run.kind === "tests" ? "tests" : "stress test"}
                        {run.summary ? `: ${run.summary}` : ""}
                      </span>
                    ) : null}
                    <span className="muted">{run.runner}</span>
                  </button>
                  {canControl && run.stdinMode === "console" ? (
                    <button
                      type="button"
                      className="button small"
                      title="Put this run's input back in the input box"
                      disabled={reusing === run.id}
                      onClick={() => void reuseInput(run)}
                    >
                      {reusing === run.id ? "Loading…" : "Reuse input"}
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}

      {tab === "activity" ? (
        <div className="tab-body" role="tabpanel">
          {controlTimeline.length === 0 ? (
            <p className="muted pad">No control changes yet.</p>
          ) : (
            <ol className="timeline">
              {controlTimeline
                .slice()
                .reverse()
                .map((event) => (
                  <li key={event.id}>
                    <time dateTime={event.createdAt}>{formatTime(event.createdAt)}</time>
                    <span>{formatEvent(event)}</span>
                  </li>
                ))}
            </ol>
          )}
        </div>
      ) : null}
    </section>
  );
}
