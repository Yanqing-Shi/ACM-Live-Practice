import { useEffect, useRef, useState } from "react";
import type { ControlEvent, RunStatus, RunSummary, StdinMode } from "../protocol";
import type { RunOutput } from "../state/roomReducer";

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

export function StatusBadge({ status }: { status: RunStatus }) {
  return <span className={`badge ${statusTone(status)}`}>{STATUS_LABELS[status]}</span>;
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

type Tab = "input" | "output" | "history" | "activity";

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
  onConsoleInput,
  onStdinMode,
  onShowRun,
  onReuseInput,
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
  onConsoleInput: (value: string) => void;
  onStdinMode: (mode: StdinMode) => void;
  onShowRun: (run: RunSummary) => void;
  /** Puts the run's input back in the input box; resolves to whether it did. */
  onReuseInput: (run: RunSummary) => Promise<boolean>;
}) {
  const [tab, setTab] = useState<Tab>("input");
  // The run whose input is being fetched for "Reuse input".
  const [reusing, setReusing] = useState<string | null>(null);
  const lastOutputAt = useRef(output?.receivedAt ?? 0);

  // A new result is what people are waiting for: bring it to the front.
  useEffect(() => {
    if (output && output.receivedAt !== lastOutputAt.current) {
      lastOutputAt.current = output.receivedAt;
      setTab("output");
    }
  }, [output]);

  const history = runs.slice().reverse();

  async function reuseInput(run: RunSummary) {
    setReusing(run.id);

    const reused = await onReuseInput(run);

    setReusing((current) => (current === run.id ? null : current));
    if (reused) setTab("input");
  }

  return (
    <section className="panel bottom-panel" aria-label="Console">
      <header className="tabs" role="tablist">
        {(
          [
            ["input", "Input"],
            ["output", "Output"],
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
            {id === "output" && running ? <span className="spinner" aria-label="running" /> : null}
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
        <div className="tab-body output-tab" role="tabpanel">
          {output ? (
            <>
              <div className="output-meta">
                <StatusBadge status={output.status} />
                <span className="muted">run by {output.runner}</span>
              </div>
              <pre className="console-output" data-testid="run-output">
                {output.text}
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
                    <StatusBadge status={run.status} />
                    <span className="history-file">{run.filePath}</span>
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
