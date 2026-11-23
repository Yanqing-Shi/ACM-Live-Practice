// The review after practice: who had the keyboard and for how long, and the
// runs over time. Pure, so both clients share one implementation through
// `GET /rooms/:roomId/review`, which works for a room nobody is in.
import type {
  ControlEvent,
  KeyboardInterval,
  MemberKeyboardTime,
  Room,
  RoomReview,
  RunSummary,
} from "./types";

type Span = { start: number; end: number };

function time(iso: string): number {
  return Date.parse(iso);
}

/** When a contest that has started stops: its end, the scheduled end, or now. */
function contestSpan(room: Room, now: number): Span | null {
  const { startedAt, endedAt, durationMinutes } = room.contest;

  if (!startedAt || Number.isNaN(time(startedAt))) return null;

  const start = time(startedAt);
  const scheduledEnd = start + durationMinutes * 60_000;
  const end = endedAt && !Number.isNaN(time(endedAt)) ? time(endedAt) : Math.min(now, scheduledEnd);

  return { start, end: Math.max(start, end) };
}

/**
 * Who held control from when to when, from the timeline alone. Every event
 * that names a `nextController` hands the keyboard to that member (or to
 * nobody), so kinds of events added later count without changes here. When
 * older events were trimmed off, the first kept event's `previousController`
 * had the keyboard before it, since some unknown time.
 */
export function controlIntervals(
  timeline: readonly ControlEvent[],
  until: number
): Array<{ name: string } & Span> {
  const intervals: Array<{ name: string } & Span> = [];
  let holder: string | null = timeline[0]?.previousController ?? null;
  let since = -Infinity;

  const close = (end: number) => {
    if (holder !== null && end > since) intervals.push({ name: holder, start: since, end });
  };

  for (const event of timeline) {
    const at = time(event.createdAt);

    if (event.nextController === undefined || Number.isNaN(at)) continue;
    if (event.nextController === holder) continue;

    close(at);
    holder = event.nextController;
    since = at;
  }

  close(until);
  return intervals;
}

function clip(span: Span, window: Span): Span | null {
  const start = Math.max(span.start, window.start);
  const end = Math.min(span.end, window.end);

  return end > start ? { start, end } : null;
}

/**
 * The span the review covers. Once a contest has started, its window;
 * otherwise everything on record: from the first control event or run to
 * the last, or to now while someone holds the keyboard.
 */
function reviewWindow(room: Room, now: number): (Span & { contest: boolean }) | null {
  const contest = contestSpan(room, now);

  if (contest) return { ...contest, contest: true };

  const times = [
    ...room.controlTimeline.map((event) => time(event.createdAt)),
    ...room.runHistory.flatMap((run) => [time(run.startedAt), time(run.finishedAt)]),
  ].filter((value) => !Number.isNaN(value));

  if (times.length === 0) return null;

  const holding = room.currentController !== null;

  return {
    start: Math.min(...times),
    end: holding ? Math.max(now, ...times) : Math.max(...times),
    contest: false,
  };
}

function iso(value: number): string {
  return new Date(value).toISOString();
}

export function buildReview(room: Room, now: Date): RoomReview {
  const nowMs = now.getTime();
  const window = reviewWindow(room, nowMs);
  const byMember = new Map<string, KeyboardInterval[]>();
  const keyboard = new Map<string, number>();

  // Everyone with a seat is listed, with no time if they never had control.
  for (const name of room.members.map((member) => member.name)) byMember.set(name, []);

  if (window) {
    for (const interval of controlIntervals(room.controlTimeline, window.end)) {
      const span = clip(interval, window);

      if (!span) continue;

      const list = byMember.get(interval.name) ?? [];

      list.push({ start: iso(span.start), end: iso(span.end) });
      byMember.set(interval.name, list);
      keyboard.set(interval.name, (keyboard.get(interval.name) ?? 0) + span.end - span.start);
    }
  }

  const members: MemberKeyboardTime[] = Array.from(byMember, ([name, intervals]) => ({
    name,
    keyboardMs: keyboard.get(name) ?? 0,
    intervals,
  })).sort((a, b) => b.keyboardMs - a.keyboardMs || a.name.localeCompare(b.name));

  const runs: RunSummary[] = window
    ? room.runHistory.filter((run) => {
        const startedAt = time(run.startedAt);

        return startedAt >= window.start && startedAt <= window.end;
      })
    : [];

  return {
    generatedAt: now.toISOString(),
    window: window
      ? { start: iso(window.start), end: iso(window.end), contest: window.contest }
      : null,
    members,
    runs,
  };
}
