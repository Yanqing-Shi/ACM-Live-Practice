// The controller's cursor and pointing at lines (capability "presence").
// Plain functions without Monaco, so they can be tested in Node.
import type { CursorSelection, TextPosition } from "../protocol";

/** A pointer's lifetime when no server set one: this client's own pointers. */
export const POINTER_TTL_MS = 4000;
/** The last part of a pointer's lifetime, during which it fades out. */
export const POINTER_FADE_MS = 1000;
/** The server relays at most this many selections per cursor update. */
export const MAX_CURSOR_SELECTIONS = 8;
/** The server drops pointing beyond 5 times in 10 seconds; so does this client. */
export const POINT_LIMIT = { max: 5, windowMs: 10_000 };

/**
 * One colour per member, the same in every client. The CSS classes
 * `presence-c0` to `presence-c5` in styles.css use these, in this order.
 */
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

/** Monaco positions count lines and columns from 1; the protocol from 0. */
export function fromMonacoPosition(lineNumber: number, column: number): TextPosition {
  return { line: Math.max(0, lineNumber - 1), ch: Math.max(0, column - 1) };
}

export function toMonacoPosition(position: TextPosition): { lineNumber: number; column: number } {
  return { lineNumber: position.line + 1, column: position.ch + 1 };
}

/** The fields of a Monaco selection used here. */
export type MonacoSelectionLike = {
  selectionStartLineNumber: number;
  selectionStartColumn: number;
  positionLineNumber: number;
  positionColumn: number;
};

/** Monaco's selections as the protocol sends them, the primary one first. */
export function selectionsFromMonaco(
  selections: readonly MonacoSelectionLike[]
): CursorSelection[] {
  return selections.slice(0, MAX_CURSOR_SELECTIONS).map((selection) => ({
    anchor: fromMonacoPosition(selection.selectionStartLineNumber, selection.selectionStartColumn),
    head: fromMonacoPosition(selection.positionLineNumber, selection.positionColumn),
  }));
}

/**
 * The whole lines a Monaco range covers, from 0. A range that ends at the
 * very start of a line, as when line numbers are clicked or dragged over,
 * does not include that line.
 */
export function linesOfRange(range: {
  startLineNumber: number;
  endLineNumber: number;
  endColumn: number;
}): { startLine: number; endLine: number } {
  const lastLine =
    range.endLineNumber > range.startLineNumber && range.endColumn === 1
      ? range.endLineNumber - 1
      : range.endLineNumber;

  return { startLine: range.startLineNumber - 1, endLine: lastLine - 1 };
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
 * Whether this client may point again, given when it pointed before. At
 * least as strict as the server's limit, so a pointer this client shows is
 * one the others see too.
 */
export function mayPoint(history: readonly number[], now: number): boolean {
  return history.filter((at) => now - at < POINT_LIMIT.windowMs).length < POINT_LIMIT.max;
}

/** Text for a Markdown hover message, shown as written. */
export function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!|<>~]/g, "\\$&");
}
