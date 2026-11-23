import assert from "assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import test, { after } from "node:test";
import { loadRoomFromDisk } from "./persistence";
import { buildReview, controlIntervals } from "./review";
import {
  addClientToRoom,
  createDefaultRoom,
  giveControl,
  requestControl,
  transferControlFromIdleController,
} from "./roomActions";
import { claimSeat } from "./session";
import type { ClientInfo, ControlEvent, Room, RoomReview, RunSummary } from "./types";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "icpc-review-test-"));
process.env.ICPC_DATA_DIR = dataDir;

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const day = "2026-11-21";

function at(clock: string): string {
  return `${day}T${clock}:00.000Z`;
}

function event(
  clock: string,
  nextController: string | null,
  overrides: Partial<ControlEvent> = {}
): ControlEvent {
  return {
    id: `control-${clock}`,
    type: "approved",
    createdAt: at(clock),
    actor: "system",
    nextController,
    ...overrides,
  };
}

function run(id: string, clock: string, overrides: Partial<RunSummary> = {}): RunSummary {
  return {
    id,
    runner: "Alice",
    filePath: "A/main.cpp",
    language: "cpp",
    startedAt: at(clock),
    finishedAt: at(clock),
    exitCode: 0,
    timedOut: false,
    stdinMode: "console",
    status: "ok",
    ...overrides,
  };
}

function roomWith(
  timeline: ControlEvent[],
  options: { controller?: string | null; members?: string[]; runs?: RunSummary[] } = {}
): Room {
  const room = createDefaultRoom();

  for (const name of options.members ?? ["Alice", "Bob"]) claimSeat(room, name, undefined);
  room.controlTimeline = timeline;
  room.currentController = options.controller ?? null;
  room.runHistory = options.runs ?? [];
  return room;
}

/** Each member's intervals as "hh:mm-hh:mm", and total minutes. */
function summary(review: RoomReview): Record<string, string> {
  return Object.fromEntries(
    review.members.map((member) => [
      member.name,
      `${member.keyboardMs / 60_000} min: ${member.intervals
        .map((interval) => `${interval.start.slice(11, 16)}-${interval.end.slice(11, 16)}`)
        .join(" ")}`.trim(),
    ])
  );
}

test("keyboard time follows control, ending when the room closes", () => {
  const room = roomWith(
    [
      event("10:00", "Alice", { type: "assigned", previousController: null }),
      event("10:10", "Alice", { type: "requested" }),
      event("10:30", "Bob"),
      // Everyone left and the room unloaded: nobody holds control.
      event("11:00", null, { type: "auto_transferred" }),
      event("12:00", "Alice", { type: "assigned" }),
    ],
    { controller: "Alice", members: ["Alice", "Bob", "Carol"] }
  );
  const review = buildReview(room, new Date(at("12:30")));

  assert.deepEqual(review.window, { start: at("10:00"), end: at("12:30"), contest: false });
  assert.deepEqual(summary(review), {
    Alice: "60 min: 10:00-10:30 12:00-12:30",
    Bob: "30 min: 10:30-11:00",
    Carol: "0 min:",
  });
  // Most keyboard time first.
  assert.deepEqual(review.members.map((member) => member.name), ["Alice", "Bob", "Carol"]);
});

test("a room nobody is in ends its review with its last event or run", () => {
  const room = roomWith(
    [event("10:00", "Alice", { type: "assigned" }), event("10:20", null, { type: "auto_transferred" })],
    { runs: [run("run-1", "10:40")] }
  );
  const review = buildReview(room, new Date(at("18:00")));

  assert.deepEqual(review.window, { start: at("10:00"), end: at("10:40"), contest: false });
  assert.equal(review.members[0].keyboardMs, 20 * 60_000);
  assert.deepEqual(review.runs.map((item) => item.id), ["run-1"]);
});

test("after a restart, the keyboard time of whoever held control ends when the room was saved", () => {
  const filePath = path.join(dataDir, "rooms", "RESTART.json");

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      savedAt: at("10:45"),
      currentController: "Alice",
      members: [{ name: "Alice", tokenHash: "x", joinedAt: at("10:00"), lastSeenAt: at("10:45") }],
      files: [],
      controlTimeline: [event("10:00", "Alice", { type: "assigned" })],
    })
  );

  // The server came back much later; the room is read again.
  const review = buildReview(loadRoomFromDisk("RESTART") as Room, new Date(at("16:00")));

  assert.deepEqual(summary(review), { Alice: "45 min: 10:00-10:45" });
  assert.deepEqual(review.window, { start: at("10:00"), end: at("10:45"), contest: false });
});

test("a contest's review covers its window only", () => {
  const room = roomWith(
    [
      event("09:00", "Alice", { type: "assigned" }),
      event("11:00", "Bob"),
      event("13:30", "Alice"),
    ],
    {
      controller: "Alice",
      runs: [run("before", "09:30"), run("during", "10:15"), run("after", "12:30")],
    }
  );

  room.contest = { durationMinutes: 120, startedAt: at("10:00"), endedAt: null };

  // Running: up to now.
  const running = buildReview(room, new Date(at("11:30")));

  assert.deepEqual(running.window, { start: at("10:00"), end: at("11:30"), contest: true });
  assert.deepEqual(summary(running), { Alice: "60 min: 10:00-11:00", Bob: "30 min: 11:00-11:30" });
  assert.deepEqual(running.runs.map((item) => item.id), ["during"]);

  // Time is up without anyone ending it: the scheduled end.
  const timeUp = buildReview(room, new Date(at("15:00")));

  assert.equal(timeUp.window?.end, at("12:00"));
  assert.deepEqual(summary(timeUp), { Alice: "60 min: 10:00-11:00", Bob: "60 min: 11:00-12:00" });

  // Ended early.
  room.contest.endedAt = at("11:15");
  assert.deepEqual(summary(buildReview(room, new Date(at("15:00")))), {
    Alice: "60 min: 10:00-11:00",
    Bob: "15 min: 11:00-11:15",
  });
});

test("when the oldest events were trimmed, the first kept event says who had control before", () => {
  const room = roomWith([event("11:00", "Bob", { previousController: "Alice" })], {
    controller: "Bob",
  });

  room.contest = { durationMinutes: 120, startedAt: at("10:00"), endedAt: at("12:00") };

  assert.deepEqual(summary(buildReview(room, new Date(at("12:30")))), {
    Alice: "60 min: 10:00-11:00",
    Bob: "60 min: 11:00-12:00",
  });
});

test("any kind of event that names the next controller counts", () => {
  const intervals = controlIntervals(
    [
      event("10:00", "Alice", { type: "assigned" }),
      // Kinds added by later features count without changes to the review.
      event("10:20", "Bob", { type: "handed_over" }),
      event("10:50", "Alice", { type: "idle_transferred" }),
      // Events without a next controller say nothing about control.
      { ...event("10:55", null), nextController: undefined },
    ],
    Date.parse(at("11:00"))
  );

  assert.deepEqual(
    intervals.map((interval) => [interval.name, new Date(interval.start).toISOString().slice(11, 16)]),
    [
      ["Alice", "10:00"],
      ["Bob", "10:20"],
      ["Alice", "10:50"],
    ]
  );
});

test("control given unasked, or passed on from an idle controller, moves keyboard time", () => {
  const room = createDefaultRoom();

  for (const userName of ["Alice", "Bob"]) {
    claimSeat(room, userName, undefined);
    addClientToRoom(room, { socket: { readyState: 1 } as ClientInfo["socket"], userName });
  }

  assert.equal(giveControl(room, "Alice", "Bob").ok, true);
  assert.equal(requestControl(room, "Alice").ok, true);
  assert.equal(transferControlFromIdleController(room, "Alice").ok, true);

  // The actions stamp their events with the current time; give them clock times.
  const clocks = ["10:00", "10:20", "10:30", "10:50"];

  room.controlTimeline = room.controlTimeline.map((entry, index) => ({
    ...entry,
    createdAt: at(clocks[index]),
  }));

  assert.deepEqual(
    room.controlTimeline.map((entry) => entry.type),
    ["assigned", "handed_over", "requested", "idle_transferred"]
  );
  assert.deepEqual(summary(buildReview(room, new Date(at("11:00")))), {
    Alice: "30 min: 10:00-10:20 10:50-11:00",
    Bob: "30 min: 10:20-10:50",
  });
});

test("an empty room has nothing to review but lists its seats", () => {
  const review = buildReview(roomWith([]), new Date(at("12:00")));

  assert.equal(review.window, null);
  assert.deepEqual(review.runs, []);
  assert.deepEqual(summary(review), { Alice: "0 min:", Bob: "0 min:" });
});
