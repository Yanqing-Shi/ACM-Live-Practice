import { useEffect, useRef, useState } from "react";
import { createClockNotifyPref } from "../lib/clockNotify";
import {
  CLOCK_ALERT_MINUTES,
  clockAlertDecision,
  describeClockAlert,
  getContestClock,
  type ClockAlertMemory,
  type ContestClock,
} from "../lib/contest";
import { browserLocalStorage } from "../lib/editorPrefs";
import type { ContestState } from "../protocol";

/** This member's choice of desktop notifications for clock alerts. */
export const clockNotifyPref = createClockNotifyPref(browserLocalStorage());

/** Server time, read again once a second while `active`. */
function useServerNow(offsetMs: number, active: boolean): number {
  const [now, setNow] = useState(() => Date.now() + offsetMs);

  useEffect(() => {
    setNow(Date.now() + offsetMs);

    if (!active) return;

    const timer = window.setInterval(() => setNow(Date.now() + offsetMs), 1000);

    return () => window.clearInterval(timer);
  }, [offsetMs, active]);

  return now;
}

/**
 * The room's contest clock, ticking once a second while the contest runs.
 * The one tick drives the clock in the top bar, the tab title and the alerts.
 */
export function useContestClock(
  contest: ContestState,
  serverTimeOffsetMs: number
): { now: number; clock: ContestClock } {
  const running = contest.startedAt !== null && contest.endedAt === null;
  const now = useServerNow(serverTimeOffsetMs, running);

  return { now, clock: getContestClock(contest, now) };
}

function showNotification(text: string): void {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;

  try {
    new Notification("ICPC Live", { body: text, tag: "icpc-live-clock" });
  } catch {
    // Some mobile browsers only show notifications from a service worker.
  }
}

/**
 * Announces 60, 15, 5 and 1 minutes left and time up, each as it is
 * reached while this page is open: a toast, and a desktop notification when
 * the member turned those on and the tab is in the background.
 */
export function useClockAlerts(
  contest: ContestState,
  now: number,
  toast: (text: string) => void
): void {
  const memory = useRef<ClockAlertMemory>(null);

  useEffect(() => {
    const decision = clockAlertDecision(contest, now, CLOCK_ALERT_MINUTES, memory.current);

    memory.current = decision.memory;

    if (decision.alert === null) return;

    const text = describeClockAlert(decision.alert);

    toast(text);
    if (document.hidden && clockNotifyPref.get()) showNotification(text);
  }, [contest, now, toast]);
}
