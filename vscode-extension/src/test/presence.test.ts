import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  describeLines,
  linesOfSelection,
  mayPoint,
  nextPointerChange,
  pointerLifetime,
  pointerPhase,
  presenceColor,
  PRESENCE_COLORS,
  PresenceModel,
  toWireSelections,
} from "../presence";
import type { CursorUpdatedMessage, PointedMessage, RoomStateMessage } from "../protocol";

const repoRoot = path.join(__dirname, "..", "..", "..");

const position = (line: number, character: number) => ({ line, character });

test("VS Code selections go out as the protocol's, direction kept, primary first", () => {
  const backwards = { anchor: position(4, 8), active: position(1, 0) };
  const caret = { anchor: position(6, 2), active: position(6, 2) };

  assert.deepEqual(toWireSelections([backwards, caret]), [
    { anchor: { line: 4, ch: 8 }, head: { line: 1, ch: 0 } },
    { anchor: { line: 6, ch: 2 }, head: { line: 6, ch: 2 } },
  ]);

  const many = Array.from({ length: 20 }, (_, line) => ({
    anchor: position(line, 0),
    active: position(line, 0),
  }));

  assert.equal(toWireSelections(many).length, 8);
});

test("pointing covers the lines a selection touches", () => {
  const range = (startLine: number, startCh: number, endLine: number, endCh: number) => ({
    start: position(startLine, startCh),
    end: position(endLine, endCh),
  });

  // Whole lines selected end at the start of the next line.
  assert.deepEqual(linesOfSelection(range(2, 0, 4, 0)), { startLine: 2, endLine: 3 });
  assert.deepEqual(linesOfSelection(range(2, 3, 4, 1)), { startLine: 2, endLine: 4 });
  assert.deepEqual(linesOfSelection(range(5, 2, 5, 2)), { startLine: 5, endLine: 5 });
  assert.deepEqual(linesOfSelection(range(5, 0, 5, 0)), { startLine: 5, endLine: 5 });
  assert.equal(describeLines(0, 0), "line 1");
  assert.equal(describeLines(2, 3), "lines 3–4");
});

test("a pointer is shown, fades in its last second, then is gone", () => {
  const pointer = { expiresAt: 10_000 };

  assert.equal(pointerPhase(pointer, 8999), "shown");
  assert.equal(pointerPhase(pointer, 9000), "fading");
  assert.equal(pointerPhase(pointer, 10_000), "gone");
  assert.equal(nextPointerChange([pointer, { expiresAt: 5000 }], 1000), 3000);
  assert.equal(nextPointerChange([pointer], 10_000), null);
  assert.equal(pointerLifetime(4000), 4000);
  assert.equal(pointerLifetime(undefined), 4000);
  assert.equal(pointerLifetime(3_600_000), 60_000);
});

test("pointing is limited to 5 times in 10 seconds, like on the server", () => {
  assert.equal(mayPoint([0, 1, 2, 3], 5), true);
  assert.equal(mayPoint([0, 1, 2, 3, 4], 5), false);
  assert.equal(mayPoint([0, 1, 2, 3, 4], 10_000), true);
});

test("members have the same colours as in the web app", () => {
  const web = fs.readFileSync(path.join(repoRoot, "web", "src", "lib", "presence.ts"), "utf8");
  const webColors = /PRESENCE_COLORS = \[([^\]]*)\]/.exec(web)?.[1].match(/#[0-9a-f]{6}/gi);

  assert.deepEqual(webColors, [...PRESENCE_COLORS]);
  // The web app's tests pin the same slots.
  assert.equal(presenceColor("Alice"), 4);
  assert.equal(presenceColor("Bob"), 5);
  assert.equal(presenceColor("Dave"), 0);
});

function cursorMessage(overrides: Partial<CursorUpdatedMessage> = {}): CursorUpdatedMessage {
  return {
    type: "cursor_updated",
    userName: "Ada",
    path: "A/main.cpp",
    selections: [{ anchor: { line: 0, ch: 1 }, head: { line: 0, ch: 4 } }],
    ...overrides,
  };
}

function pointed(userName: string, startLine: number, endLine = startLine): PointedMessage {
  return { type: "pointed", userName, path: "A/main.cpp", startLine, endLine, ttlMs: 4000 };
}

test("the model keeps the controller's cursor until it is cleared or control moves", () => {
  const model = new PresenceModel();

  assert.equal(model.applyCursor(cursorMessage({ userName: "Grace" }), "Grace"), false, "own cursor");
  assert.equal(model.applyCursor(cursorMessage(), "Grace"), true);
  assert.deepEqual(model.cursor, {
    userName: "Ada",
    path: "A/main.cpp",
    selections: [{ anchor: { line: 0, ch: 1 }, head: { line: 0, ch: 4 } }],
  });

  // Someone else's clearing leaves Ada's cursor alone.
  assert.equal(model.applyCursor(cursorMessage({ userName: "Lin", selections: [] }), "Grace"), false);
  assert.notEqual(model.cursor, null);

  const stillAda = { currentController: "Ada" } as RoomStateMessage;
  const nowGrace = { currentController: "Grace" } as RoomStateMessage;

  assert.equal(model.applyRoomState(stillAda), false);
  assert.equal(model.applyRoomState(nowGrace), true);
  assert.equal(model.cursor, null);

  model.applyCursor(cursorMessage(), "Grace");
  assert.equal(model.applyCursor(cursorMessage({ selections: [] }), "Grace"), true);
  assert.equal(model.cursor, null);
});

test("the model keeps one pointer per member and forgets expired ones", () => {
  const model = new PresenceModel();
  const first = model.applyPointed(pointed("Ada", 3, 1), 1000);

  assert.deepEqual(first, {
    id: 1,
    userName: "Ada",
    path: "A/main.cpp",
    startLine: 1,
    endLine: 3,
    expiresAt: 5000,
    source: "remote",
  });

  model.applyPointed(pointed("Lin", 2), 2000);
  model.applyPointed(pointed("Ada", 7), 3000);
  assert.deepEqual(
    model.pointers(3000).map((pointer) => [pointer.userName, pointer.startLine]),
    [
      ["Lin", 2],
      ["Ada", 7],
    ]
  );
  assert.deepEqual(
    model.pointers(6500).map((pointer) => pointer.userName),
    ["Ada"]
  );

  model.applyCursor(cursorMessage(), "Grace");
  model.clear();
  assert.deepEqual(model.snapshot(3000), { cursor: null, pointers: [] });
});
