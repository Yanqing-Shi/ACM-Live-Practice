import assert from "node:assert/strict";
import test from "node:test";
import type { Capability, RoomStateMessage } from "../protocol";
import {
  roomMenuItems,
  teammatesWhoCanTakeControl,
  type RoomMenuItem,
  type RoomMenuViewer,
} from "../roomMenu";

function state(overrides: Partial<RoomStateMessage> = {}): RoomStateMessage {
  return {
    type: "room_state",
    roomId: "ABCDEF",
    members: ["Ada", "Grace", "Linus"],
    memberStates: [
      { name: "Ada", connected: true },
      { name: "Grace", connected: true },
      { name: "Linus", connected: true },
      { name: "Ken", connected: false },
    ],
    currentController: "Ada",
    controlRequests: [],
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

function viewer(userName: string, caps: Capability[] = []): RoomMenuViewer {
  return {
    userName,
    isController: userName === "Ada",
    can: (cap) => caps.includes(cap),
  };
}

const runs = (items: { run: string }[]) => items.map((item) => item.run);

test("the controller can give control to each connected teammate", () => {
  const items = roomMenuItems(state({ controlRequests: ["Grace"] }), viewer("Ada", ["handoff"]));

  // Grace is asking: she gets the approve entry, not a second one.
  assert.deepEqual(
    runs(items).filter((run) => run.includes(":")),
    ["approve:Grace", "give:Linus"]
  );
  assert.equal(
    items.find((item) => item.run === "give:Linus")?.label,
    "$(key) Give control to Linus"
  );
});

test("any member can lock the room from the menu, and unlock it once locked", () => {
  // "icpcLive.lockRoom" or "icpcLive.unlockRoom".
  const lockEntry = (items: RoomMenuItem[]) => items.find((item) => item.run.endsWith("lockRoom"));

  assert.deepEqual(lockEntry(roomMenuItems(state(), viewer("Grace", ["lock"]))), {
    label: "$(lock) Lock room",
    description: "keep new people out",
    run: "icpcLive.lockRoom",
  });
  assert.equal(
    lockEntry(roomMenuItems(state({ locked: true }), viewer("Grace", ["lock"])))?.label,
    "$(unlock) Unlock room"
  );
  assert.equal(
    lockEntry(roomMenuItems(state({ locked: true }), viewer("Ada", ["lock"])))?.run,
    "icpcLive.unlockRoom"
  );
  // A server without the feature gets no entry.
  assert.equal(lockEntry(roomMenuItems(state(), viewer("Grace"))), undefined);
  // Leaving stays the last entry.
  assert.equal(roomMenuItems(state(), viewer("Grace", ["lock"])).at(-1)?.run, "icpcLive.leaveRoom");
});

test("control is never offered to a coach", () => {
  const withCoach = state({
    members: ["Ada", "Grace", "Coach"],
    memberStates: [
      { name: "Ada", connected: true },
      { name: "Grace", connected: true },
      { name: "Coach", connected: true, role: "coach" },
    ],
  });

  assert.deepEqual(teammatesWhoCanTakeControl(withCoach, "Ada"), ["Grace"]);
  assert.deepEqual(
    runs(roomMenuItems(withCoach, viewer("Ada", ["handoff"]))).filter((run) => run.startsWith("give:")),
    ["give:Grace"]
  );
});

test("a coach is offered neither control nor the lock", () => {
  const coach: RoomMenuViewer = { ...viewer("Coach", ["handoff", "lock"]), isCoach: true };
  const entries = runs(roomMenuItems(state(), coach));

  assert.equal(entries.includes("icpcLive.requestControl"), false);
  assert.equal(entries.some((run) => run.endsWith("lockRoom")), false);
  assert.equal(entries.includes("icpcLive.clockMenu"), true, "the clock is for everyone");
  assert.equal(entries.at(-1), "icpcLive.leaveRoom");
});

test("without the server feature, or without control, nothing can be given", () => {
  assert.equal(
    runs(roomMenuItems(state(), viewer("Ada"))).some((run) => run.startsWith("give:")),
    false
  );

  const observer = runs(roomMenuItems(state(), viewer("Grace", ["handoff"])));

  assert.equal(observer.some((run) => run.startsWith("give:")), false);
  assert.equal(observer.includes("icpcLive.requestControl"), true);
});

test("the controller can stop a run, run tests and stress test where the server can", () => {
  const all: Capability[] = ["tests", "stop", "stress"];

  assert.deepEqual(runs(roomMenuItems(state({ running: true }), viewer("Ada", all))).slice(0, 4), [
    "icpcLive.stopRun",
    "icpcLive.runCode",
    "icpcLive.runTests",
    "icpcLive.stressTest",
  ]);
  // Stop only while something runs; nothing the server cannot do.
  assert.equal(runs(roomMenuItems(state(), viewer("Ada", all))).includes("icpcLive.stopRun"), false);
  assert.deepEqual(
    runs(roomMenuItems(state({ running: true }), viewer("Ada"))).filter((run) =>
      ["icpcLive.stopRun", "icpcLive.runTests", "icpcLive.stressTest"].includes(run)
    ),
    []
  );
  // Only the controller runs anything.
  assert.equal(runs(roomMenuItems(state({ running: true }), viewer("Grace", all))).includes("icpcLive.stopRun"), false);
});

test("the controller finds the run settings in the menu, with the room's", () => {
  const items = roomMenuItems(
    state({ runConfig: { cppStandard: "20", buildMode: "debug", pythonImpl: "cpython" } }),
    viewer("Ada", ["run_config"])
  );
  const entry = items.find((item) => item.run === "icpcLive.runSettings");

  assert.equal(entry?.label, "$(settings-gear) Run settings…");
  assert.equal(entry?.description, "C++20 · debug");
  assert.equal(
    runs(roomMenuItems(state(), viewer("Grace", ["run_config"]))).includes("icpcLive.runSettings"),
    false,
    "only the controller changes them"
  );
});
