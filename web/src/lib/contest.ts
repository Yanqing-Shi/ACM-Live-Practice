import type { ContestState } from "../protocol";

/** Matches the server: any length from one minute up to thirty days. */
export const MAX_DURATION_MINUTES = 30 * 24 * 60;

/**
 * Total minutes for what was typed into the hours and minutes boxes, or an
 * error message. Either box may be left empty; minutes may exceed 59.
 */
export function parseDuration(
  hours: string,
  minutes: string
): { ok: true; minutes: number } | { ok: false; error: string } {
  const h = hours.trim() === "" ? 0 : Number(hours);
  const m = minutes.trim() === "" ? 0 : Number(minutes);

  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || m < 0) {
    return { ok: false, error: "Use whole numbers for hours and minutes" };
  }

  const total = h * 60 + m;

  if (total < 1) {
    return { ok: false, error: "The contest must last at least 1 minute" };
  }

  if (total > MAX_DURATION_MINUTES) {
    return { ok: false, error: "The contest can last at most 30 days" };
  }

  return { ok: true, minutes: total };
}

export type ContestPhase = "not_started" | "running" | "finished";

export type ContestClock = {
  phase: ContestPhase;
  /** Milliseconds since the start, clamped to the contest length. */
  elapsedMs: number;
  remainingMs: number;
  /** True when the scheduled time ran out without anyone pressing End. */
  timeUp: boolean;
};

/** `now` is server time: local time corrected by the offset from room updates. */
export function getContestClock(contest: ContestState, now: number): ContestClock {
  const totalMs = contest.durationMinutes * 60_000;

  if (!contest.startedAt) {
    return { phase: "not_started", elapsedMs: 0, remainingMs: totalMs, timeUp: false };
  }

  const startMs = Date.parse(contest.startedAt);
  const stopMs = contest.endedAt ? Date.parse(contest.endedAt) : now;
  const elapsedMs = Math.max(0, Math.min(totalMs, stopMs - startMs));
  const timeUp = elapsedMs >= totalMs;

  return {
    phase: contest.endedAt || timeUp ? "finished" : "running",
    elapsedMs,
    remainingMs: totalMs - elapsedMs,
    timeUp,
  };
}

/** 4:59:07 style, always with hours. Long contests simply show more hours. */
export function formatClock(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export function formatDuration(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;

  if (hours === 0) return `${rest} min`;
  if (rest === 0) return `${hours} h`;
  return `${hours} h ${rest} min`;
}

/** Minutes left at which members are alerted; 0 is when time is up. */
export const CLOCK_ALERT_MINUTES: readonly number[] = [60, 15, 5, 1, 0];

/**
 * The alert due as the time left went from `previousRemainingMs` to
 * `currentRemainingMs`: the threshold passed on the way, in minutes (0 for
 * time up), or null. When several were passed at once, for example while
 * the computer slept, only the smallest, the most urgent, is reported.
 */
export function crossedThresholds(
  previousRemainingMs: number,
  currentRemainingMs: number,
  thresholdsMinutes: readonly number[]
): number | null {
  let smallest: number | null = null;

  for (const minutes of thresholdsMinutes) {
    const at = minutes * 60_000;

    if (previousRemainingMs > at && currentRemainingMs <= at) {
      smallest = smallest === null ? minutes : Math.min(smallest, minutes);
    }
  }

  return smallest;
}

/** What the alert check remembers from one tick to the next. */
export type ClockAlertMemory = {
  /** The contest watched: its start and its length. */
  key: string;
  /** The least time left seen so far. */
  remainingMs: number;
} | null;

/**
 * Whether to alert now, and what to remember for the next tick. A contest
 * seen for the first time (joined late, page reloaded, length changed, or
 * started again after a reset) only sets the starting point, so thresholds
 * passed before this page was watching are never announced late.
 */
export function clockAlertDecision(
  contest: ContestState | null,
  now: number,
  thresholdsMinutes: readonly number[],
  previous: ClockAlertMemory
): { alert: number | null; memory: ClockAlertMemory } {
  // A contest that was not started, or was ended by hand, has nothing to announce.
  if (!contest?.startedAt || contest.endedAt) return { alert: null, memory: null };

  const key = `${contest.startedAt}|${contest.durationMinutes}`;
  const { remainingMs } = getContestClock(contest, now);

  if (!previous || previous.key !== key) {
    return { alert: null, memory: { key, remainingMs } };
  }

  return {
    alert: crossedThresholds(previous.remainingMs, remainingMs, thresholdsMinutes),
    // A clock correction that adds a moment back must not announce a threshold twice.
    memory: { key, remainingMs: Math.min(previous.remainingMs, remainingMs) },
  };
}

/** "15 minutes left in the contest.", "1 hour left in the contest.", or time up. */
export function describeClockAlert(minutes: number): string {
  if (minutes <= 0) return "Time is up. The contest is over.";

  const amount =
    minutes % 60 === 0
      ? `${minutes / 60} hour${minutes === 60 ? "" : "s"}`
      : `${minutes} minute${minutes === 1 ? "" : "s"}`;

  return `${amount} left in the contest.`;
}
