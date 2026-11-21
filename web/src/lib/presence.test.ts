import { describe, expect, test } from "vitest";
import type { RoomStateMessage, ServerMessage } from "../protocol";
import {
  addPointer,
  applyServerMessage,
  initialRoomClientState,
  type LocalEditContext,
  type RoomClientState,
} from "../state/roomReducer";
import {
  describeLines,
  escapeMarkdown,
  fromMonacoPosition,
  linesOfRange,
  mayPoint,
  nextPointerChange,
  pointerLifetime,
  pointerPhase,
  presenceColor,
  PRESENCE_COLORS,
  selectionsFromMonaco,
  toMonacoPosition,
} from "./presence";

describe("positions", () => {
  test("Monaco counts from 1, the protocol from 0, both in UTF-16 code units", () => {
    expect(fromMonacoPosition(1, 1)).toEqual({ line: 0, ch: 0 });
    expect(fromMonacoPosition(3, 7)).toEqual({ line: 2, ch: 6 });
    expect(toMonacoPosition({ line: 2, ch: 6 })).toEqual({ lineNumber: 3, column: 7 });
    // "😀x": the emoji is two code units, so x starts at column 3.
    expect(toMonacoPosition(fromMonacoPosition(1, 3))).toEqual({ lineNumber: 1, column: 3 });
  });

  test("selections keep their direction and the primary one comes first", () => {
    const backwards = {
      selectionStartLineNumber: 4,
      selectionStartColumn: 9,
      positionLineNumber: 2,
      positionColumn: 1,
    };
    const caret = {
      selectionStartLineNumber: 7,
      selectionStartColumn: 3,
      positionLineNumber: 7,
      positionColumn: 3,
    };

    expect(selectionsFromMonaco([backwards, caret])).toEqual([
      { anchor: { line: 3, ch: 8 }, head: { line: 1, ch: 0 } },
      { anchor: { line: 6, ch: 2 }, head: { line: 6, ch: 2 } },
    ]);
  });

  test("no more selections are sent than the server relays", () => {
    const many = Array.from({ length: 20 }, (_, index) => ({
      selectionStartLineNumber: index + 1,
      selectionStartColumn: 1,
      positionLineNumber: index + 1,
      positionColumn: 1,
    }));

    expect(selectionsFromMonaco(many)).toHaveLength(8);
    expect(selectionsFromMonaco(many)[0].head.line).toBe(0);
  });

  test("pointing covers the lines a selection touches", () => {
    // A click on line number 5 selects from the start of 5 to the start of 6.
    expect(linesOfRange({ startLineNumber: 5, endLineNumber: 6, endColumn: 1 })).toEqual({
      startLine: 4,
      endLine: 4,
    });
    // The last line has no next line to end on.
    expect(linesOfRange({ startLineNumber: 9, endLineNumber: 9, endColumn: 12 })).toEqual({
      startLine: 8,
      endLine: 8,
    });
    expect(linesOfRange({ startLineNumber: 2, endLineNumber: 4, endColumn: 5 })).toEqual({
      startLine: 1,
      endLine: 3,
    });
    // A caret in an empty line.
    expect(linesOfRange({ startLineNumber: 3, endLineNumber: 3, endColumn: 1 })).toEqual({
      startLine: 2,
      endLine: 2,
    });
    expect(describeLines(4, 4)).toBe("line 5");
    expect(describeLines(1, 3)).toBe("lines 2–4");
  });
});

describe("pointers over time", () => {
  test("a pointer is shown, then fades in its last second, then is gone", () => {
    const pointer = { expiresAt: 10_000 };

    expect(pointerPhase(pointer, 6000)).toBe("shown");
    expect(pointerPhase(pointer, 8999)).toBe("shown");
    expect(pointerPhase(pointer, 9000)).toBe("fading");
    expect(pointerPhase(pointer, 10_000)).toBe("gone");
  });

  test("the next change is the soonest start of a fade or end", () => {
    expect(nextPointerChange([], 0)).toBe(null);
    expect(nextPointerChange([{ expiresAt: 10_000 }, { expiresAt: 5000 }], 1000)).toBe(3000);
    expect(nextPointerChange([{ expiresAt: 10_000 }], 9500)).toBe(500);
    expect(nextPointerChange([{ expiresAt: 10_000 }], 10_000)).toBe(null);
  });

  test("the server's lifetime is used, within bounds", () => {
    expect(pointerLifetime(4000)).toBe(4000);
    expect(pointerLifetime(10 * 60_000)).toBe(60_000);
    expect(pointerLifetime(-1)).toBe(4000);
    expect(pointerLifetime("soon")).toBe(4000);
  });

  test("pointing is limited to 5 times in 10 seconds, like on the server", () => {
    expect(mayPoint([], 0)).toBe(true);
    expect(mayPoint([0, 1, 2, 3], 5)).toBe(true);
    expect(mayPoint([0, 1, 2, 3, 4], 5)).toBe(false);
    expect(mayPoint([0, 1, 2, 3, 4], 10_000)).toBe(true);
  });
});

describe("names and colours", () => {
  test("each member has a colour, the same in every client", () => {
    // The extension computes the same slots; see its presence tests.
    expect(presenceColor("Alice")).toBe(4);
    expect(presenceColor("Bob")).toBe(5);
    expect(presenceColor("Dave")).toBe(0);
    expect(presenceColor("")).toBe(0);
    expect(PRESENCE_COLORS).toHaveLength(6);
  });

  test("names are shown as written in hover messages", () => {
    expect(escapeMarkdown("**Bob** [x](y)")).toBe("\\*\\*Bob\\*\\* \\[x\\]\\(y\\)");
    expect(escapeMarkdown("Alice")).toBe("Alice");
  });
});

function roomState(overrides: Partial<RoomStateMessage> = {}): RoomStateMessage {
  return {
    type: "room_state",
    roomId: "ABCDEF",
    members: ["Alice", "Bob"],
    memberStates: [],
    currentController: "Alice",
    controlRequests: [],
    files: [{ path: "main.cpp", content: "int main() {}\n" }],
    folders: [],
    activeFilePath: "main.cpp",
    consoleInput: "",
    stdinMode: "console",
    runHistory: [],
    controlTimeline: [],
    contest: { durationMinutes: 300, startedAt: null, endedAt: null },
    running: false,
    serverTime: "2026-11-21T10:00:00.000Z",
    ...overrides,
  };
}

const asBob: LocalEditContext = { userName: "Bob", unackedPaths: new Set(), consoleUnacked: false };

function receive(state: RoomClientState, message: ServerMessage, at = 0): RoomClientState {
  return applyServerMessage(state, message, at, asBob);
}

describe("presence in the room state", () => {
  const joined = receive(initialRoomClientState, roomState());
  const cursor = {
    type: "cursor_updated" as const,
    userName: "Alice",
    path: "main.cpp",
    selections: [{ anchor: { line: 0, ch: 4 }, head: { line: 0, ch: 8 } }],
  };

  test("the controller's cursor is kept until it is cleared", () => {
    const withCursor = receive(joined, cursor);

    expect(withCursor.cursor).toEqual({
      userName: "Alice",
      path: "main.cpp",
      selections: cursor.selections,
    });
    expect(receive(withCursor, { ...cursor, selections: [] }).cursor).toBe(null);
    // Someone else's clearing does not remove Alice's cursor.
    expect(receive(withCursor, { ...cursor, userName: "Carol", selections: [] }).cursor).toBe(
      withCursor.cursor
    );
  });

  test("a cursor goes as soon as a room update shows control has moved", () => {
    const withCursor = receive(joined, cursor);

    expect(receive(withCursor, roomState()).cursor).toBe(withCursor.cursor);
    expect(receive(withCursor, roomState({ currentController: "Bob" })).cursor).toBe(null);
  });

  test("this member's own cursor is never drawn from the server", () => {
    expect(receive(joined, { ...cursor, userName: "Bob" }).cursor).toBe(null);
  });

  test("pointers expire after the server's lifetime; one per member", () => {
    const pointed = (userName: string, startLine: number) =>
      ({
        type: "pointed",
        userName,
        path: "main.cpp",
        startLine,
        endLine: startLine,
        ttlMs: 4000,
      }) as const;

    let state = receive(joined, pointed("Alice", 0), 1000);

    expect(state.pointers).toEqual([
      {
        id: 1,
        userName: "Alice",
        path: "main.cpp",
        startLine: 0,
        endLine: 0,
        expiresAt: 5000,
        source: "remote",
      },
    ]);

    state = receive(state, pointed("Carol", 2), 2000);
    state = receive(state, pointed("Alice", 3), 3000);

    expect(state.pointers.map((pointer) => [pointer.id, pointer.userName, pointer.startLine])).toEqual([
      [2, "Carol", 2],
      [3, "Alice", 3],
    ]);

    // Expired pointers are dropped when the next one arrives.
    state = receive(state, pointed("Dave", 1), 6500);
    expect(state.pointers.map((pointer) => pointer.userName)).toEqual(["Alice", "Dave"]);
  });

  test("this member's own pointers are added locally", () => {
    const state = addPointer(
      joined,
      {
        userName: "Bob",
        path: "main.cpp",
        startLine: 1,
        endLine: 2,
        expiresAt: 4000,
        source: "local",
      },
      0
    );

    expect(state.pointers).toHaveLength(1);
    expect(state.pointers[0].source).toBe("local");
    expect(state.nextPointerId).toBe(joined.nextPointerId + 1);
  });
});
