import type { ControlCountdownMessage } from "../protocol";

/** A running hand-over countdown: who gets control from an idle controller, and when. */
export type ControlCountdown = {
  requester: string;
  /** Server time, in ms since the epoch. */
  deadlineMs: number;
};

/** The countdown a `control_countdown` message describes, or null when none runs. */
export function readCountdown(message: ControlCountdownMessage): ControlCountdown | null {
  const deadlineMs = typeof message.deadline === "string" ? Date.parse(message.deadline) : NaN;

  return typeof message.requester === "string" && !Number.isNaN(deadlineMs)
    ? { requester: message.requester, deadlineMs }
    : null;
}

/** "0:42": minutes and seconds left, rounded up, never below 0:00. */
export function formatCountdown(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));

  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
