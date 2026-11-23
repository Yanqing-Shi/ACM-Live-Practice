// Loaded only when the review is opened, from the room menu.
import { Fragment, useEffect, useState } from "react";
import { fetchReview } from "../lib/api";
import {
  axisPercent,
  formatClockTime,
  formatSpan,
  reviewSpan,
  runLanes,
  VERDICT_GROUP_LABELS,
  verdictGroup,
  type ReviewSpan,
  type VerdictGroup,
} from "../lib/review";
import { errorText, type RunDetailsCache } from "../lib/runs";
import type { RoomReview, RunDetails, RunSummary } from "../protocol";
import { STATUS_LABELS, StatusBadge } from "./BottomPanel";
import { Modal } from "./Dialogs";

type Loaded<T> = { state: "loading" } | { state: "ready"; value: T } | { state: "failed"; error: string };

/** A run's full record, from the room's cache of run details. */
function useRunRecord(runDetails: RunDetailsCache, runId: string): Loaded<RunDetails> {
  const [record, setRecord] = useState<Loaded<RunDetails>>({ state: "loading" });

  useEffect(() => {
    let current = true;

    runDetails.load(runId).then(
      (value) => {
        if (current) setRecord({ state: "ready", value });
      },
      (error: unknown) => {
        if (current) setRecord({ state: "failed", error: errorText(error) });
      }
    );

    return () => {
      current = false;
    };
  }, [runDetails, runId]);

  return record;
}

function runMoment(run: RunSummary): string {
  return `${formatClockTime(run.startedAt)} by ${run.runner}`;
}

function SourceDialog({
  run,
  runDetails,
  onClose,
}: {
  run: RunSummary;
  runDetails: RunDetailsCache;
  onClose: () => void;
}) {
  const record = useRunRecord(runDetails, run.id);
  const source = record.state === "ready" ? record.value.source : undefined;

  return (
    <Modal title={`${run.filePath}, run at ${runMoment(run)}`} wide onClose={onClose}>
      {record.state === "loading" ? (
        <p className="muted">Loading the file…</p>
      ) : record.state === "failed" ? (
        <p className="modal-text" role="alert">
          Could not load this run: {record.error}
        </p>
      ) : source ? (
        <pre className="source-view" data-testid="run-source">
          {source.content}
        </pre>
      ) : (
        <p className="modal-text">This run is older than saved files, so its file was not kept.</p>
      )}
    </Modal>
  );
}

function RestoreDialog({
  run,
  runDetails,
  onCancel,
  onRestore,
}: {
  run: RunSummary;
  runDetails: RunDetailsCache;
  onCancel: () => void;
  onRestore: (asCopy: boolean) => void;
}) {
  const record = useRunRecord(runDetails, run.id);
  const source = record.state === "ready" ? record.value.source : undefined;

  return (
    <Modal title={`Restore ${run.filePath}?`} onClose={onCancel}>
      {record.state === "loading" ? (
        <p className="muted">Loading the file…</p>
      ) : record.state === "failed" ? (
        <p className="modal-text" role="alert">
          Could not load this run: {record.error}
        </p>
      ) : source ? (
        <p className="modal-text">
          <code>{source.path}</code> goes back to how it was when run at {runMoment(run)}, for the
          whole team; its current text is replaced. Restore as a copy to keep both: the copy goes
          next to it under a new name.
        </p>
      ) : (
        <p className="modal-text">
          This run is older than saved files, so its file was not kept and cannot be restored.
        </p>
      )}
      <footer className="modal-actions">
        <button type="button" className="button" onClick={onCancel} autoFocus>
          {source ? "Cancel" : "Close"}
        </button>
        {source ? (
          <>
            <button type="button" className="button" onClick={() => onRestore(true)}>
              Restore as a copy
            </button>
            <button type="button" className="button danger" onClick={() => onRestore(false)}>
              Restore
            </button>
          </>
        ) : null}
      </footer>
    </Modal>
  );
}

/** Times under a time axis, lined up with the lanes above it. */
function AxisRow({ span }: { span: ReviewSpan }) {
  const middle = new Date((span.start + span.end) / 2).toISOString();

  return (
    <>
      <span />
      <span className="review-axis" aria-hidden="true">
        <span>{formatClockTime(new Date(span.start).toISOString())}</span>
        <span>{formatClockTime(middle)}</span>
        <span>{formatClockTime(new Date(span.end).toISOString())}</span>
      </span>
      <span />
    </>
  );
}

const LEGEND: VerdictGroup[] = ["ok", "compile", "error", "time", "other"];

function ReviewBody({
  review,
  canRestore,
  restoreHint,
  onView,
  onRestore,
}: {
  review: RoomReview;
  canRestore: boolean;
  restoreHint: string;
  onView: (run: RunSummary) => void;
  onRestore: (run: RunSummary) => void;
}) {
  const span = reviewSpan(review);

  if (!span || !review.window) {
    return (
      <p className="muted">
        Nothing to review yet: nobody has held control and no code has been run.
      </p>
    );
  }

  const lanes = runLanes(review.runs);
  const runCount = `${review.runs.length} run${review.runs.length === 1 ? "" : "s"}`;

  return (
    <div className="review">
      <p className="review-summary">
        {review.window.contest ? "The contest" : "Everything on record"},{" "}
        {formatClockTime(review.window.start)} to {formatClockTime(review.window.end)} (
        {formatSpan(span.end - span.start)}) · {runCount}
      </p>

      <section aria-label="Keyboard time">
        <h3>Keyboard time</h3>
        <div className="review-lanes">
          {review.members.map((member) => (
            <Fragment key={member.name}>
              <span className="review-lane-label">{member.name}</span>
              <span
                className="review-track"
                role="img"
                aria-label={`${member.name} had the keyboard for ${formatSpan(member.keyboardMs)}`}
              >
                {member.intervals.map((interval) => {
                  const left = axisPercent(interval.start, span);

                  return (
                    <span
                      key={interval.start}
                      className="review-segment"
                      style={{ left: `${left}%`, width: `${axisPercent(interval.end, span) - left}%` }}
                      title={`${formatClockTime(interval.start)} to ${formatClockTime(interval.end)}`}
                    />
                  );
                })}
              </span>
              <span className="review-lane-total" data-testid="keyboard-time">
                {formatSpan(member.keyboardMs)}
              </span>
            </Fragment>
          ))}
          <AxisRow span={span} />
        </div>
      </section>

      <section aria-label="Runs over time">
        <h3>Runs over time</h3>
        {lanes.length === 0 ? (
          <p className="muted">No code was run in this time.</p>
        ) : (
          <>
            <div className="review-lanes">
              {lanes.map((lane) => (
                <Fragment key={lane.filePath}>
                  <span className="review-lane-label" title={lane.filePath}>
                    {lane.filePath}
                  </span>
                  <span className="review-track runs">
                    {lane.runs.map((run) => (
                      <span
                        key={run.id}
                        className={`review-dot verdict-${verdictGroup(run.status)}`}
                        style={{ left: `${axisPercent(run.startedAt, span)}%` }}
                        title={`${formatClockTime(run.startedAt)} · ${STATUS_LABELS[run.status]} · ${run.runner}`}
                      />
                    ))}
                  </span>
                  <span className="review-lane-total">
                    {lane.runs.length} run{lane.runs.length === 1 ? "" : "s"}
                  </span>
                </Fragment>
              ))}
              <AxisRow span={span} />
            </div>
            <ul className="review-legend" aria-label="Colours">
              {LEGEND.map((group) => (
                <li key={group}>
                  <span className={`review-dot static verdict-${group}`} />
                  {VERDICT_GROUP_LABELS[group]}
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      {review.runs.length > 0 ? (
        <section aria-label="Runs">
          <h3>Runs</h3>
          <div className="review-table-wrap">
            <table className="review-table">
              <thead>
                <tr>
                  <th scope="col">Time</th>
                  <th scope="col">File</th>
                  <th scope="col">By</th>
                  <th scope="col">Verdict</th>
                  <th scope="col">CPU</th>
                  <th scope="col">
                    <span className="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {review.runs
                  .slice()
                  .reverse()
                  .map((run) => (
                    <tr key={run.id}>
                      <td>{formatClockTime(run.startedAt)}</td>
                      <td className="review-file">{run.filePath}</td>
                      <td>{run.runner}</td>
                      <td>
                        <StatusBadge status={run.status} stopped={run.stopped} />
                      </td>
                      <td>{run.cpuTimeMs !== undefined ? `${run.cpuTimeMs} ms` : ""}</td>
                      <td>
                        <span className="review-actions">
                          <button type="button" className="button small" onClick={() => onView(run)}>
                            View source
                          </button>
                          {canRestore ? (
                            <button
                              type="button"
                              className="button small"
                              onClick={() => onRestore(run)}
                            >
                              Restore
                            </button>
                          ) : null}
                        </span>
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
          {canRestore ? null : <p className="muted">{restoreHint}</p>}
        </section>
      ) : null}
    </div>
  );
}

export default function ReviewPanel({
  roomId,
  sessionToken,
  runDetails,
  canRestore,
  restoreHint,
  onRestore,
  onClose,
}: {
  roomId: string;
  sessionToken: string;
  runDetails: RunDetailsCache;
  /** The viewer holds control and the server can restore files. */
  canRestore: boolean;
  /** Why Restore is not offered. */
  restoreHint: string;
  onRestore: (run: RunSummary, asCopy: boolean) => void;
  onClose: () => void;
}) {
  const [review, setReview] = useState<Loaded<RoomReview>>({ state: "loading" });
  const [refreshes, setRefreshes] = useState(0);
  const [viewing, setViewing] = useState<RunSummary | null>(null);
  const [restoring, setRestoring] = useState<RunSummary | null>(null);

  useEffect(() => {
    let current = true;

    // A refresh keeps showing the review it replaces until the new one is in.
    fetchReview(roomId, sessionToken).then(
      (value) => {
        if (current) setReview({ state: "ready", value });
      },
      (error: unknown) => {
        if (current) setReview({ state: "failed", error: errorText(error) });
      }
    );

    return () => {
      current = false;
    };
  }, [roomId, sessionToken, refreshes]);

  // The dialogs are siblings of the review, not inside it, so that each
  // handles its own Escape and backdrop clicks.
  return (
    <>
      <Modal
        title="Review"
        wide
        onClose={onClose}
        actions={
          <button type="button" className="button small" onClick={() => setRefreshes((count) => count + 1)}>
            Refresh
          </button>
        }
      >
        {review.state === "loading" ? (
          <p className="muted">Loading the review…</p>
        ) : review.state === "failed" ? (
          <p className="modal-text" role="alert">
            Could not load the review: {review.error}
          </p>
        ) : (
          <ReviewBody
            review={review.value}
            canRestore={canRestore}
            restoreHint={restoreHint}
            onView={setViewing}
            onRestore={setRestoring}
          />
        )}
      </Modal>

      {viewing ? (
        <SourceDialog run={viewing} runDetails={runDetails} onClose={() => setViewing(null)} />
      ) : null}

      {restoring ? (
        <RestoreDialog
          run={restoring}
          runDetails={runDetails}
          onCancel={() => setRestoring(null)}
          onRestore={(asCopy) => {
            setRestoring(null);
            onRestore(restoring, asCopy);
          }}
        />
      ) : null}
    </>
  );
}
