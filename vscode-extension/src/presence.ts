// The controller's cursor and the lines members point at, as this window
// sees them (capability "presence"). No `vscode` import: this is tested with
// plain Node, and extension.ts draws it.
import type {
  CursorSelection,
  CursorUpdatedMessage,
  PointedMessage,
  RoomStateMessage,
} from "./protocol";

/** A pointer's lifetime when no server set one: this window's own pointers. */
export const POINTER_TTL_MS = 4000;
/** The last part of a pointer's lifetime, during which it is drawn fainter. */
export const POINTER_FADE_MS = 1000;
/** The server relays at most this many selections per cursor update. */
export const MAX_CURSOR_SELECTIONS = 8;
/** The server drops pointing beyond 5 times in 10 seconds; so does this window. */
export const POINT_LIMIT = { max: 5, windowMs: 10_000 };

/** One colour per member, the same as in the web app. */
export const PRESENCE_COLORS = [
  "#e8590c",
  "#d6336c",
  "#9c36b5",
  "#1c7ed6",
  "#0ca678",
  "#e67700",
] as const;

export function presenceColor(userName: string): number {
  let hash = 0;

  for (let index = 0; index < userName.length; index++) {
    hash = (hash * 31 + userName.charCodeAt(index)) >>> 0;
  }

  return hash % PRESENCE_COLORS.length;
}

export type RemoteCursor = {
  userName: string;
  path: string;
  selections: CursorSelection[];
};

export type Pointer = {
  /** Increases with every pointer, so a new one can be told from older ones. */
  id: number;
  userName: string;
  path: string;
  /** Zero-based and inclusive. */
  startLine: number;
  endLine: number;
  /** Local clock, in ms. */
  expiresAt: number;
  /** "local": pointed from this window, or shown again on request. */
  source: "remote" | "local";
};

export type PresenceSnapshot = {
  cursor: RemoteCursor | null;
  pointers: Pointer[];
};

/** The parts of a VS Code selection used here. */
export type EditorSelectionLike = {
  anchor: { line: number; character: number };
  active: { line: number; character: number };
};

/**
 * VS Code's selections as the protocol sends them, the primary one first.
 * Both count lines from 0 and columns in UTF-16 code units.
 */
export function toWireSelections(selections: readonly EditorSelectionLike[]): CursorSelection[] {
  return selections.slice(0, MAX_CURSOR_SELECTIONS).map((selection) => ({
    anchor: { line: selection.anchor.line, ch: selection.anchor.character },
    head: { line: selection.active.line, ch: selection.active.character },
  }));
}

/**
 * The whole lines a selection covers. One that ends at the very start of a
 * line, as after selecting whole lines, does not include that line.
 */
export function linesOfSelection(selection: {
  start: { line: number; character: number };
  end: { line: number; character: number };
}): { startLine: number; endLine: number } {
  const endLine =
    selection.end.line > selection.start.line && selection.end.character === 0
      ? selection.end.line - 1
      : selection.end.line;

  return { startLine: selection.start.line, endLine };
}

/** "line 3" or "lines 3–5", counted from 1 as editors show them. */
export function describeLines(startLine: number, endLine: number): string {
  return startLine === endLine
    ? `line ${startLine + 1}`
    : `lines ${startLine + 1}–${endLine + 1}`;
}

export type PointerPhase = "shown" | "fading" | "gone";

export function pointerPhase(pointer: { expiresAt: number }, now: number): PointerPhase {
  if (now >= pointer.expiresAt) return "gone";

  return now >= pointer.expiresAt - POINTER_FADE_MS ? "fading" : "shown";
}

/** Milliseconds until a pointer starts fading or disappears; null if none will. */
export function nextPointerChange(
  pointers: readonly { expiresAt: number }[],
  now: number
): number | null {
  let next: number | null = null;

  for (const pointer of pointers) {
    for (const at of [pointer.expiresAt - POINTER_FADE_MS, pointer.expiresAt]) {
      if (at > now && (next === null || at < next)) next = at;
    }
  }

  return next === null ? null : next - now;
}

/** A pointer lifetime from the server, kept within sensible bounds. */
export function pointerLifetime(ttlMs: unknown): number {
  return typeof ttlMs === "number" && Number.isFinite(ttlMs) && ttlMs > 0
    ? Math.min(ttlMs, 60_000)
    : POINTER_TTL_MS;
}

/**
 * Whether this window may point again, given when it pointed before. At
 * least as strict as the server's limit, so a pointer shown here is one the
 * others see too.
 */
export function mayPoint(history: readonly number[], now: number): boolean {
  return history.filter((at) => now - at < POINT_LIMIT.windowMs).length < POINT_LIMIT.max;
}

/** What one window knows: the controller's cursor, and at most one pointer per member. */
export class PresenceModel {
  private cursorValue: RemoteCursor | null = null;
  private pointerList: Pointer[] = [];
  private nextId = 1;

  get cursor(): RemoteCursor | null {
    return this.cursorValue;
  }

  /** Pointers still on screen at `now`. */
  pointers(now: number): Pointer[] {
    return this.pointerList.filter((pointer) => pointerPhase(pointer, now) !== "gone");
  }

  snapshot(now: number): PresenceSnapshot {
    return { cursor: this.cursorValue, pointers: this.pointers(now) };
  }

  /** A `cursor_updated` message. Returns whether the cursor changed. */
  applyCursor(message: CursorUpdatedMessage, ownName: string): boolean {
    if (message.userName === ownName) return false;

    if (!Array.isArray(message.selections) || message.selections.length === 0) {
      if (this.cursorValue?.userName !== message.userName) return false;

      this.cursorValue = null;
      return true;
    }

    this.cursorValue = {
      userName: message.userName,
      path: message.path,
      selections: message.selections.slice(0, MAX_CURSOR_SELECTIONS),
    };
    return true;
  }

  /**
   * A room update. A cursor belongs to whoever holds control: the server
   * also says when it is gone, and this covers the moment in between.
   * Returns whether the cursor changed.
   */
  applyRoomState(state: RoomStateMessage | null): boolean {
    if (!this.cursorValue || this.cursorValue.userName === state?.currentController) return false;

    this.cursorValue = null;
    return true;
  }

  /** A `pointed` message, received at `now`. */
  applyPointed(message: PointedMessage, now: number): Pointer {
    return this.addPointer(
      {
        userName: message.userName,
        path: message.path,
        startLine: Math.min(message.startLine, message.endLine),
        endLine: Math.max(message.startLine, message.endLine),
        expiresAt: now + pointerLifetime(message.ttlMs),
        source: "remote",
      },
      now
    );
  }

  /** Someone points. Their earlier pointer, and expired ones, are dropped. */
  addPointer(pointer: Omit<Pointer, "id">, now: number): Pointer {
    const added = { ...pointer, id: this.nextId++ };

    this.pointerList = [
      ...this.pointerList.filter(
        (existing) =>
          existing.userName !== pointer.userName && pointerPhase(existing, now) !== "gone"
      ),
      added,
    ];
    return added;
  }

  /** Leaving the room: nothing is shown any more. */
  clear(): void {
    this.cursorValue = null;
    this.pointerList = [];
  }
}
