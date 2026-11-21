import assert from "node:assert/strict";
import test from "node:test";
import {
  countdownNote,
  formatCountdown,
  idleLossMessage,
  readCountdown,
} from "../controlCountdown";
import type { ControlEvent, RoomStateMessage } from "../protocol";

function state(overrides: Partial<RoomStateMessage> = {}): RoomStateMessage {
  return {
    type: "room_state",
    roomId: "ABCDEF",
    members: ["Ada", "Grace", "Linus"],
    memberStates: [],
    currentController: "Ada",
    controlRequests: ["Grace"],
    files: [],
    folders: [],
    activeFilePath: "",
    consoleInput: "",
    stdinMode: "console",
    runHistory: [],
    controlTimeline: [],
    contest: { durationMinutes: 300, startedAt: null, endedAt: null },
    running: false,
    serverTime: "2026-11-01T10:00:00.000Z",
    ...overrides,
  };
}

const deadline = Date.parse("2026-11-01T10:00:42.000Z");
const now = Date.parse("2026-11-01T10:00:00.000Z");

test("a countdown message is read defensively", () => {
  assert.deepEqual(readCountdown("Grace", "2026-11-01T10:00:42.000Z"), { requester: "Grace", deadline });
  assert.equal(readCountdown(null, null), null, "no countdown is running");
  assert.equal(readCountdown("Grace", "soon"), null);
  assert.equal(readCountdown(7, "2026-11-01T10:00:42.000Z"), null);
});

test("time left reads as minutes and seconds, rounded up", () => {
  assert.equal(formatCountdown(42_000), "0:42");
  assert.equal(formatCountdown(41_001), "0:42");
  assert.equal(formatCountdown(60_000), "1:00");
  assert.equal(formatCountdown(-5), "0:00");
});

test("the member asking and the controller each read the countdown their way", () => {
  const countdown = { requester: "Grace", deadline };

  assert.equal(countdownNote(countdown, state(), "Grace", now), "passes to you in 0:42");
  assert.equal(countdownNote(countdown, state(), "Ada", now), "passes to Grace in 0:42 unless you act");
  assert.equal(countdownNote(countdown, state(), "Linus", now), null, "not their business");
});

test("a countdown that no longer matches the room is not shown", () => {
  const countdown = { requester: "Grace", deadline };

  assert.equal(countdownNote(null, state(), "Grace", now), null);
  assert.equal(countdownNote(countdown, null, "Grace", now), null);
  assert.equal(countdownNote(countdown, state({ controlRequests: [] }), "Grace", now), null);
  assert.equal(
    countdownNote(countdown, state({ currentController: "Grace", controlRequests: [] }), "Grace", now),
    null
  );
});

test("losing control by standing idle is explained; other hand-overs are not", () => {
  const event = (overrides: Partial<ControlEvent>): ControlEvent => ({
    id: "e1",
    type: "idle_transferred",
    createdAt: "2026-11-01T10:00:42.000Z",
    actor: "system",
    targetUserName: "Grace",
    previousController: "Ada",
    nextController: "Grace",
    ...overrides,
  });
  const before = state();
  const after = (timeline: ControlEvent[]) =>
    state({ currentController: "Grace", controlRequests: [], controlTimeline: timeline });

  assert.equal(
    idleLossMessage(before, after([event({})]), "Ada"),
    "Control passed to Grace while you were idle."
  );
  assert.equal(idleLossMessage(before, after([event({ type: "approved", actor: "Ada" })]), "Ada"), null);
  assert.equal(idleLossMessage(before, after([event({})]), "Linus"), null, "only for who had it");
  assert.equal(idleLossMessage(null, after([event({})]), "Ada"), null);
  assert.equal(idleLossMessage(before, before, "Ada"), null);
});
