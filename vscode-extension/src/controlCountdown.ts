// The automatic hand-over from an idle controller, as this window shows it.
// No `vscode` import, so it can be unit tested.
import type { RoomStateMessage } from "./protocol";

/** When control passes from an idle controller to the teammate who asked. */
export type ControlCountdown = {
  requester: string;
  /** Server time, in ms since the epoch. */
  deadline: number;
};

/** The countdown a `control_countdown` message describes, or null when none runs. */
export function readCountdown(requester: unknown, deadline: unknown): ControlCountdown | null {
  const ms = typeof deadline === "string" ? Date.parse(deadline) : NaN;

  return typeof requester === "string" && !Number.isNaN(ms) ? { requester, deadline: ms } : null;
}

/** "0:42": minutes and seconds left, rounded up, never below 0:00. */
export function formatCountdown(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));

  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * How the countdown reads for this member, or null when it does not concern
 * them or no longer matches the room. The member asking reads "passes to you
 * in 0:42"; the controller reads "passes to Bob in 0:42 unless you act".
 * `now` is server time.
 */
export function countdownNote(
  countdown: ControlCountdown | null,
  state: RoomStateMessage | null,
  userName: string,
  now: number
): string | null {
  if (!countdown || !state) return null;

  const { requester } = countdown;
  const controller = state.currentController;

  if (!state.controlRequests.includes(requester) || !controller || controller === requester) {
    return null;
  }

  const left = formatCountdown(countdown.deadline - now);

  if (userName === requester) return `passes to you in ${left}`;
  if (userName === controller) return `passes to ${requester} in ${left} unless you act`;
  return null;
}

/**
 * What to tell a member whose control just passed to a teammate because they
 * were idle, or null when that is not what happened.
 */
export function idleLossMessage(
  previous: RoomStateMessage | null,
  current: RoomStateMessage | null,
  userName: string
): string | null {
  if (!previous || !current || previous.currentController !== userName) return null;
  if (current.currentController === userName) return null;

  const event = current.controlTimeline[current.controlTimeline.length - 1];

  if (event?.type !== "idle_transferred" || event.previousController !== userName) return null;

  return `Control passed to ${event.nextController ?? "a teammate"} while you were idle.`;
}
