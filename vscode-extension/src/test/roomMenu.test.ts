import assert from "node:assert/strict";
import test from "node:test";
import type { Capability, RoomStateMessage } from "../protocol";
import { roomMenuItems, type RoomMenuViewer } from "../roomMenu";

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

test("without the server feature, or without control, nothing can be given", () => {
  assert.equal(
    runs(roomMenuItems(state(), viewer("Ada"))).some((run) => run.startsWith("give:")),
    false
  );

  const observer = runs(roomMenuItems(state(), viewer("Grace", ["handoff"])));

  assert.equal(observer.some((run) => run.startsWith("give:")), false);
  assert.equal(observer.includes("icpcLive.requestControl"), true);
});
