// The review after practice as a plain-text report, and the names of the
// read-only documents that show a review or a run's file. No `vscode`
// import, so this is tested with plain Node.
import type { RoomReview, RunSource, RunStatus, RunSummary } from "./protocol";
import { getRoomJson, roomHttpUrl, type HttpGet } from "./runDetails";

const STATUS_WORDS: Record<RunStatus, string> = {
  queued: "queued",
  running: "running",
  ok: "finished",
  compile_error: "compile error",
  runtime_error: "runtime error",
  time_limit: "time limit",
  memory_limit: "memory limit",
  output_limit: "output limit",
  rejected: "not run",
  system_error: "system error",
};

/** Who had the keyboard and the runs over time, read with this seat's token. */
export async function fetchReview(
  serverUrl: string,
  roomId: string,
  token: string,
  fetchImpl?: HttpGet
): Promise<RoomReview> {
  const url = roomHttpUrl(serverUrl, `/rooms/${encodeURIComponent(roomId)}/review`);
  const body = (await getRoomJson(url, token, fetchImpl)) as Partial<RoomReview> | null;

  if (!body || !Array.isArray(body.members) || !Array.isArray(body.runs)) {
    throw new Error("The ICPC Live server sent a review that could not be read");
  }

  return body as RoomReview;
}

/** "2 h 5 min", "12 min", "40 s". */
export function formatSpan(ms: number): string {
  const seconds = Math.round(ms / 1000);

  if (seconds < 60) return `${seconds} s`;

  const minutes = Math.round(seconds / 60);
  const hours = Math.floor(minutes / 60);

  return hours > 0 ? `${hours} h ${minutes % 60} min` : `${minutes} min`;
}

/** "14:05", in local time. */
export function localTime(iso: string): string {
  const date = new Date(iso);

  return Number.isNaN(date.getTime())
    ? "?"
    : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

function pad(text: string, width: number): string {
  return text.length >= width ? text : text + " ".repeat(width - text.length);
}

/**
 * The review as text: the window, keyboard time per member with the
 * stretches behind it, and every run with its verdict and time.
 */
export function formatReviewReport(
  review: RoomReview,
  roomCode: string,
  time: (iso: string) => string = localTime
): string {
  const lines = [`ICPC Live review of room ${roomCode}`, ""];
  const window = review.window;

  if (!window) {
    lines.push("Nothing to review yet: nobody has held control and no code has been run.");
    return `${lines.join("\n")}\n`;
  }

  const length = Date.parse(window.end) - Date.parse(window.start);

  lines.push(
    `${window.contest ? "The contest" : "Everything on record"}: ${time(window.start)} to ${time(
      window.end
    )} (${formatSpan(length)})`,
    "",
    "Keyboard time"
  );

  const nameWidth = Math.max(4, ...review.members.map((member) => member.name.length)) + 2;

  for (const member of review.members) {
    const stretches = member.intervals
      .map((interval) => `${time(interval.start)}-${time(interval.end)}`)
      .join(", ");

    lines.push(
      `  ${pad(member.name, nameWidth)}${pad(formatSpan(member.keyboardMs), 12)}${stretches}`.trimEnd()
    );
  }

  lines.push("", `Runs (${review.runs.length})`);

  if (review.runs.length === 0) {
    lines.push("  No code was run in this time.");
  }

  const fileWidth = Math.max(4, ...review.runs.map((run) => run.filePath.length)) + 2;
  const runnerWidth = Math.max(4, ...review.runs.map((run) => run.runner.length)) + 2;

  for (const run of review.runs) {
    lines.push(
      `  ${pad(time(run.startedAt), 7)}${pad(run.filePath, fileWidth)}${pad(run.runner, runnerWidth)}${pad(
        // A stopped run keeps an existing status for older clients.
        run.stopped ? "stopped" : (STATUS_WORDS[run.status] ?? run.status),
        15
      )}${run.cpuTimeMs !== undefined ? `${run.cpuTimeMs} ms` : ""}`.trimEnd()
    );
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Where a run's file is shown: its own name with the time of the run, so the
 * tab cannot be mistaken for the room's file, and the same extension, so it
 * is highlighted as code. "A/main.cpp" at 14:05:33 gives
 * "/A/main (as run at 14.05.33).cpp".
 */
export function runSourcePath(
  run: Pick<RunSummary, "id" | "startedAt">,
  source: RunSource
): string {
  const slash = source.path.lastIndexOf("/");
  const dir = source.path.slice(0, slash + 1);
  const name = source.path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  const date = new Date(run.startedAt);
  const clock = Number.isNaN(date.getTime())
    ? run.id
    : [date.getHours(), date.getMinutes(), date.getSeconds()]
        .map((part) => String(part).padStart(2, "0"))
        .join(".");

  return `/${dir}${stem} (as run at ${clock})${extension}`;
}
