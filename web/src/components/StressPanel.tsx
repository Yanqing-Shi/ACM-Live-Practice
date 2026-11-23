import type { StressRun } from "../protocol";
import {
  formatSeconds,
  STRESS_HINT,
  stressFoundCase,
  stressOutcomeLabel,
  stressProgressText,
  stressTone,
} from "../lib/stressTests";

/** The Stress tab: the room's latest stress test, live while it runs. */
export function StressPanel({
  run,
  waiting,
  onOpenFile,
}: {
  run: StressRun | undefined;
  /** The search is queued behind other rooms' runs. */
  waiting: boolean;
  /** Open a saved file in the editor. */
  onOpenFile: (path: string) => void;
}) {
  if (!run) {
    return (
      <div className="tab-body" role="tabpanel">
        <p className="muted pad">
          No stress test yet. {STRESS_HINT} The controller starts one with Stress test, next to
          Run tests: it runs the generator with seed after seed until the two solutions disagree.
        </p>
      </div>
    );
  }

  const running = run.outcome === "running";
  const share = run.budgetMs > 0 ? Math.min(1, run.elapsedMs / run.budgetMs) : 0;

  return (
    <div className="tab-body stress-tab" role="tabpanel">
      <div className="tests-summary">
        <span className={`badge ${stressTone(run.outcome)}`} data-testid="stress-outcome">
          {stressOutcomeLabel(run.outcome)}
        </span>
        <span className="muted tests-meta">
          {run.solutionPath} · run by {run.runner}
        </span>
      </div>

      <div className="stress-body">
        <p className="stress-progress" data-testid="stress-progress">
          {running && waiting ? "Waiting for a free runner… " : null}
          {stressProgressText(run)}
          {run.failingSeed !== undefined ? ` · seed ${run.failingSeed}` : ""}
        </p>
        {running ? (
          <div
            className="stress-bar"
            role="progressbar"
            aria-label="Time spent of the budget"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(share * 100)}
          >
            <span style={{ width: `${share * 100}%` }} />
          </div>
        ) : null}

        {run.detail ? (
          <p className="stress-detail" data-testid="stress-detail">
            {run.detail}
          </p>
        ) : null}
        {run.warning ? <p className="stress-warning">{run.warning}</p> : null}

        {stressFoundCase(run) ? (
          <div className="stress-files">
            <span className="muted">Saved:</span>
            {run.savedPaths?.map((path) => (
              <button key={path} type="button" className="link-button" onClick={() => onOpenFile(path)}>
                {path}
              </button>
            ))}
            <span className="muted">
              The input with the brute force's answer is a sample test now: Run tests checks a fix.
            </span>
          </div>
        ) : null}

        <dl className="stress-programs">
          <dt>Generator</dt>
          <dd>{run.generatorPath}</dd>
          <dt>Brute force</dt>
          <dd>{run.brutePath}</dd>
          <dt>Seeds</dt>
          <dd>
            from {run.seed}
            {run.iterations > 1 ? ` to ${run.seed + run.iterations - 1}` : ""}
          </dd>
          <dt>Budget</dt>
          <dd>{formatSeconds(run.budgetMs)}</dd>
        </dl>
      </div>
    </div>
  );
}
