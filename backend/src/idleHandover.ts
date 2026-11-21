import { isCoach } from "./session";
import type { Room } from "./types";

/**
 * The least warning a controller gets: control never passes sooner than this
 * after the request, so someone who was reading a problem statement has a
 * moment to notice the request and keep the keyboard.
 */
export const REQUEST_NOTICE_MS = 10_000;

/** Who gets control from an idle controller, and when (ms since the epoch). */
export type IdleCountdown = { requester: string; deadline: number };

/**
 * When control passes from an idle controller: `idleMs` after their last
 * action, but never sooner than 10 seconds after the request. A shorter
 * `idleMs` shortens that notice to match (tests use a fraction of a second).
 * Null when the automatic hand-over is off (`idleMs` is 0).
 */
export function idleHandoverDeadline(
  requestedAt: number,
  activeAt: number,
  idleMs: number
): number | null {
  if (!(idleMs > 0)) return null;

  return Math.max(requestedAt + Math.min(REQUEST_NOTICE_MS, idleMs), activeAt + idleMs);
}

/**
 * Remember when each pending request was made, for exactly the requests the
 * room has now: a new one counts from `now`, a settled one is forgotten.
 * Every change of the room is followed by this, so a request's time is the
 * moment it arrived.
 */
export function trackRequestTimes(room: Room, now: number): void {
  const times = new Map<string, number>();

  for (const name of room.controlRequests) {
    times.set(name, room.controlRequestedAt?.get(name) ?? now);
  }

  room.controlRequestedAt = times;
}

/**
 * The countdown running in `room`, if any: unless the controller acts first,
 * the earliest connected teammate who asked gets control at the deadline.
 * Nothing runs while a program runs, which counts as activity.
 */
export function idleCountdown(room: Room, idleMs: number, now: number): IdleCountdown | null {
  const controller = room.currentController;

  if (!(idleMs > 0) || controller === null || room.runInProgress) return null;

  const connected = new Set(room.clients.map((client) => client.userName));
  const requester = room.controlRequests.find(
    (name) => name !== controller && connected.has(name) && !isCoach(room, name)
  );

  if (requester === undefined) return null;

  const requestedAt = room.controlRequestedAt?.get(requester) ?? now;
  // Every change of controller sets the time; without one, the controller
  // is taken to have been active when the request came.
  const activeAt = room.controllerActiveAt ?? requestedAt;
  const deadline = idleHandoverDeadline(requestedAt, activeAt, idleMs);

  return deadline === null ? null : { requester, deadline };
}
