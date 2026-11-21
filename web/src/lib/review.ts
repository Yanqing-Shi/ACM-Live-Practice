import type { RoomReview, RunStatus, RunSummary } from "../protocol";

/** The review's window in milliseconds; at least 1 ms long. */
export type ReviewSpan = { start: number; end: number };

export function reviewSpan(review: RoomReview): ReviewSpan | null {
  if (!review.window) return null;

  const start = Date.parse(review.window.start);
  const end = Date.parse(review.window.end);

  if (Number.isNaN(start) || Number.isNaN(end)) return null;

  return { start, end: Math.max(end, start + 1) };
}

/** Where a moment falls on the time axis, in percent of its width. */
export function axisPercent(iso: string, span: ReviewSpan): number {
  const value = ((Date.parse(iso) - span.start) / (span.end - span.start)) * 100;

  return Number.isNaN(value) ? 0 : Math.min(100, Math.max(0, value));
}

/** "2 h 5 min", "12 min", "40 s". */
export function formatSpan(ms: number): string {
  const seconds = Math.round(ms / 1000);

  if (seconds < 60) return `${seconds} s`;

  const minutes = Math.round(seconds / 60);
  const hours = Math.floor(minutes / 60);

  return hours > 0 ? `${hours} h ${minutes % 60} min` : `${minutes} min`;
}

/** "14:05", in the viewer's time zone. */
export function formatClockTime(iso: string): string {
  const date = new Date(iso);

  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** One lane per file on the time axis, in the order the files were first run. */
export function runLanes(runs: readonly RunSummary[]): Array<{ filePath: string; runs: RunSummary[] }> {
  const lanes = new Map<string, RunSummary[]>();

  for (const run of runs) {
    const lane = lanes.get(run.filePath);

    if (lane) lane.push(run);
    else lanes.set(run.filePath, [run]);
  }

  return Array.from(lanes, ([filePath, laneRuns]) => ({ filePath, runs: laneRuns }));
}

export type VerdictGroup = "ok" | "compile" | "error" | "time" | "other";

/** Verdicts grouped for colour on the time axis. */
export function verdictGroup(status: RunStatus): VerdictGroup {
  switch (status) {
    case "ok":
      return "ok";
    case "compile_error":
      return "compile";
    case "time_limit":
      return "time";
    case "runtime_error":
    case "memory_limit":
    case "output_limit":
    case "system_error":
      return "error";
    default:
      return "other";
  }
}

export const VERDICT_GROUP_LABELS: Record<VerdictGroup, string> = {
  ok: "Finished",
  compile: "Compile error",
  error: "Runtime or other error",
  time: "Time limit",
  other: "Not run",
};
