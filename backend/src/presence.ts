// The controller's cursor, and pointing at lines (capability "presence").
// Nothing here is saved: the last cursor lives in memory while the room is
// loaded, and a pointer is relayed and forgotten.
import { sendToRoom } from "./roomBroadcast";
import type { CursorSelection, PointedMessage, Room } from "./types";

/** How long a pointer stays on screen. Clients take it from `pointed.ttlMs`. */
export const POINTER_TTL_MS = 4000;

/** The most selections one cursor update may carry. Clients send no more. */
export const MAX_CURSOR_SELECTIONS = 8;

/** A copy holding only the protocol's fields, so nothing else is relayed. */
export function copySelections(selections: readonly CursorSelection[]): CursorSelection[] {
  return selections.map(({ anchor, head }) => ({
    anchor: { line: anchor.line, ch: anchor.ch },
    head: { line: head.line, ch: head.ch },
  }));
}

/** `userName` points at lines given in either order. */
export function pointedMessage(
  userName: string,
  path: string,
  startLine: number,
  endLine: number
): PointedMessage {
  return {
    type: "pointed",
    userName,
    path,
    startLine: Math.min(startLine, endLine),
    endLine: Math.max(startLine, endLine),
    ttlMs: POINTER_TTL_MS,
  };
}

/**
 * Forget the cursor of a member who no longer holds control, and tell the
 * others to remove it. This runs after every room update, so it covers every
 * way control can move: approval, leaving, the grace period, an import.
 */
export function dropStaleCursor(room: Room): void {
  const cursor = room.controllerCursor;

  if (!cursor || cursor.userName === room.currentController) return;

  delete room.controllerCursor;
  sendToRoom(
    room,
    { type: "cursor_updated", userName: cursor.userName, path: cursor.path, selections: [] },
    { cap: "presence" }
  );
}
