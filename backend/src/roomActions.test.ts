import assert from "assert/strict";
import test from "node:test";
import { recordControlHolder, timelineController } from "./events";
import type { ClientInfo } from "./types";
import {
  addClientToRoom,
  approveControl,
  createDefaultRoom,
  createFile,
  createFolder,
  deleteItem,
  detachClient,
  giveControl,
  markControllerActive,
  pickNextController,
  rejectControl,
  removeClientFromRoomState,
  renameItem,
  requestControl,
  switchActiveFile,
  transferControlFromAbsentController,
  transferControlFromIdleController,
  updateActiveFileContent,
} from "./roomActions";
import { claimSeat } from "./session";

function mockClient(userName: string): ClientInfo {
  return {
    socket: { readyState: 1 } as ClientInfo["socket"],
    userName,
  };
}

function lastControlEvent(room: ReturnType<typeof createDefaultRoom>) {
  return room.controlTimeline[room.controlTimeline.length - 1];
}

test("first joined user becomes controller", () => {
  const room = createDefaultRoom();

  const result = addClientToRoom(room, mockClient("Alice"));

  assert.equal(result.ok, true);
  assert.deepEqual(
    room.clients.map((client) => client.userName),
    ["Alice"]
  );
  assert.equal(room.currentController, "Alice");
  assert.deepEqual(room.files, []);
  assert.equal(room.activeFilePath, "");
  assert.equal(room.controlTimeline.length, 1);
  assert.equal(room.controlTimeline[0].type, "assigned");
  assert.equal(room.controlTimeline[0].nextController, "Alice");
});

test("duplicate username is rejected", () => {
  const room = createDefaultRoom();

  addClientToRoom(room, mockClient("Alice"));
  const result = addClientToRoom(room, mockClient("Alice"));

  assert.equal(result.ok, false);
  assert.equal(room.clients.length, 1);
});

test("controller leaving transfers control to next user", () => {
  const room = createDefaultRoom();
  const alice = mockClient("Alice");
  const bob = mockClient("Bob");

  addClientToRoom(room, alice);
  addClientToRoom(room, bob);
  const result = removeClientFromRoomState(room, alice);

  assert.equal(result.roomEmpty, false);
  assert.equal(result.controllerChanged, true);
  assert.equal(room.currentController, "Bob");
  assert.equal(lastControlEvent(room)?.type, "auto_transferred");
  assert.equal(lastControlEvent(room)?.nextController, "Bob");
});

test("control request can be approved and rejected", () => {
  const room = createDefaultRoom();

  addClientToRoom(room, mockClient("Alice"));
  addClientToRoom(room, mockClient("Bob"));

  assert.equal(requestControl(room, "Bob").ok, true);
  assert.deepEqual(room.controlRequests, ["Bob"]);
  assert.equal(lastControlEvent(room)?.type, "requested");

  assert.equal(approveControl(room, "Alice", "Bob").ok, true);
  assert.equal(room.currentController, "Bob");
  assert.deepEqual(room.controlRequests, []);
  assert.equal(lastControlEvent(room)?.type, "approved");
  assert.equal(lastControlEvent(room)?.previousController, "Alice");
  assert.equal(lastControlEvent(room)?.nextController, "Bob");

  assert.equal(requestControl(room, "Alice").ok, true);
  assert.equal(rejectControl(room, "Bob", "Alice").ok, true);
  assert.deepEqual(room.controlRequests, []);
  assert.equal(lastControlEvent(room)?.type, "rejected");
});

test("non-controller cannot approve or reject requests", () => {
  const room = createDefaultRoom();

  addClientToRoom(room, mockClient("Alice"));
  addClientToRoom(room, mockClient("Bob"));
  requestControl(room, "Bob");

  assert.equal(approveControl(room, "Bob", "Bob").ok, false);
  assert.equal(rejectControl(room, "Bob", "Bob").ok, false);
  assert.equal(room.currentController, "Alice");
});

test("the controller can give control to a teammate who has not asked", () => {
  const room = createDefaultRoom();

  addClientToRoom(room, mockClient("Alice"));
  addClientToRoom(room, mockClient("Bob"));

  assert.deepEqual(giveControl(room, "Alice", "Bob"), { ok: true });
  assert.equal(room.currentController, "Bob");
  assert.equal(lastControlEvent(room)?.type, "handed_over");
  assert.equal(lastControlEvent(room)?.actor, "Alice");
  assert.equal(lastControlEvent(room)?.targetUserName, "Bob");
  assert.equal(lastControlEvent(room)?.previousController, "Alice");
  assert.equal(lastControlEvent(room)?.nextController, "Bob");
});

test("control can only be given by the controller, to someone else who is connected", () => {
  const room = createDefaultRoom();
  const carol = mockClient("Carol");

  addClientToRoom(room, mockClient("Alice"));
  addClientToRoom(room, mockClient("Bob"));
  addClientToRoom(room, carol);
  removeClientFromRoomState(room, carol);

  const events = room.controlTimeline.length;

  assert.equal(giveControl(room, "Bob", "Bob").ok, false, "an observer cannot take it");
  assert.match(giveControl(room, "Alice", "Alice").error || "", /already have control/);
  assert.match(giveControl(room, "Alice", "Carol").error || "", /not in this room/);
  assert.equal(giveControl(room, "Alice", "Nobody").ok, false);
  assert.equal(room.currentController, "Alice");
  assert.equal(room.controlTimeline.length, events, "a refusal records nothing");
});

test("giving control settles the target's request and leaves the others", () => {
  const room = createDefaultRoom();

  addClientToRoom(room, mockClient("Alice"));
  addClientToRoom(room, mockClient("Bob"));
  addClientToRoom(room, mockClient("Carol"));
  requestControl(room, "Bob");
  requestControl(room, "Carol");

  assert.equal(giveControl(room, "Alice", "Bob").ok, true);
  assert.deepEqual(room.controlRequests, ["Carol"]);
  assert.equal(lastControlEvent(room)?.type, "handed_over");

  // Approving still needs a request: it is not a second way to give control.
  assert.equal(approveControl(room, "Bob", "Alice").ok, false);
  assert.equal(approveControl(room, "Bob", "Carol").ok, true);
  assert.equal(lastControlEvent(room)?.type, "approved");
});

test("when control must move on, the first teammate who asked gets it", () => {
  const room = createDefaultRoom();
  const alice = mockClient("Alice");

  addClientToRoom(room, alice);
  addClientToRoom(room, mockClient("Bob"));
  addClientToRoom(room, mockClient("Carol"));
  addClientToRoom(room, mockClient("Dave"));

  assert.equal(pickNextController(room), "Bob", "nobody asked: connected longest");

  requestControl(room, "Dave");
  requestControl(room, "Carol");
  assert.equal(pickNextController(room), "Dave");

  // Alice's connection drops and her grace period ends.
  detachClient(room, alice);
  assert.deepEqual(transferControlFromAbsentController(room), {
    controllerChanged: true,
    newController: "Dave",
  });
  assert.deepEqual(room.controlRequests, ["Carol"]);
  assert.equal(lastControlEvent(room)?.type, "auto_transferred");

  // Leaving for good prefers the next requester too.
  const dave = room.clients.find((client) => client.userName === "Dave") as ClientInfo;

  assert.equal(removeClientFromRoomState(room, dave).newController, "Carol");
});

test("an idle controller's control passes only to someone who asked", () => {
  const room = createDefaultRoom();

  addClientToRoom(room, mockClient("Alice"));
  addClientToRoom(room, mockClient("Bob"));

  assert.equal(transferControlFromIdleController(room, "Bob").ok, false);
  assert.equal(room.currentController, "Alice");

  requestControl(room, "Bob");
  assert.equal(transferControlFromIdleController(room, "Bob").ok, true);
  assert.equal(room.currentController, "Bob");
  assert.deepEqual(room.controlRequests, []);
  assert.equal(lastControlEvent(room)?.type, "idle_transferred");
  assert.equal(lastControlEvent(room)?.actor, "system");
  assert.equal(lastControlEvent(room)?.previousController, "Alice");
  assert.equal(lastControlEvent(room)?.nextController, "Bob");
});

test("every change of controller, and every action of the controller, resets the idle time", () => {
  const room = createDefaultRoom();

  addClientToRoom(room, mockClient("Alice"));
  addClientToRoom(room, mockClient("Bob"));
  assert.equal(typeof room.controllerActiveAt, "number", "the first joiner starts active");

  room.controllerActiveAt = 0;
  assert.equal(markControllerActive(room, "Bob"), false, "observers do not count");
  assert.equal(room.controllerActiveAt, 0);
  assert.equal(markControllerActive(room, "Alice"), true);
  assert.ok((room.controllerActiveAt ?? 0) > 0);

  room.controllerActiveAt = 0;
  giveControl(room, "Alice", "Bob");
  assert.ok((room.controllerActiveAt ?? 0) > 0, "the new controller starts active");
});

test("a coach never takes control: not by arriving first, being given it, or when it moves on", () => {
  const room = createDefaultRoom();
  const alice = mockClient("Alice");
  const bob = mockClient("Bob");

  claimSeat(room, "Coach", undefined, { role: "coach" });
  addClientToRoom(room, mockClient("Coach"));
  assert.equal(room.currentController, null, "with only a coach in, nobody has control");

  addClientToRoom(room, alice);
  assert.equal(room.currentController, "Alice", "the first member of the team gets it");
  addClientToRoom(room, bob);

  const events = room.controlTimeline.length;

  assert.match(giveControl(room, "Alice", "Coach").error || "", /coach/);
  assert.equal(room.currentController, "Alice");
  assert.equal(room.controlTimeline.length, events, "a refusal records nothing");

  // Alice's grace period ends: Bob, not the coach who has been there longer.
  detachClient(room, alice);
  assert.equal(transferControlFromAbsentController(room).newController, "Bob");

  // The last member of the team leaves: nobody has control.
  assert.equal(removeClientFromRoomState(room, bob).newController, null);
  assert.equal(room.currentController, null);
  assert.equal(pickNextController(room), null);
});

test("file creation adds parent folders and switches active file", () => {
  const room = createDefaultRoom();

  const result = createFile(room, "A/main.cpp");

  assert.equal(result.ok, true);
  assert.equal(room.activeFilePath, "A/main.cpp");
  assert.deepEqual(room.folders, ["A"]);
  assert.equal(room.files.some((file) => file.path === "A/main.cpp"), true);
});

test("a file created with activate false leaves the active file alone", () => {
  const room = createDefaultRoom();

  createFile(room, "A/main.cpp");
  const result = createFile(room, "A/tests/1.in", "1 2\n", { activate: false });

  assert.equal(result.ok, true);
  assert.equal(room.activeFilePath, "A/main.cpp");
  assert.equal(room.files.find((file) => file.path === "A/tests/1.in")?.content, "1 2\n");
  assert.deepEqual(room.folders, ["A", "A/tests"]);

  // Only false opts out; leaving it out or true still switches.
  createFile(room, "B/main.cpp", "", { activate: true });
  assert.equal(room.activeFilePath, "B/main.cpp");
});

test("folder creation creates missing parents", () => {
  const room = createDefaultRoom();

  const result = createFolder(room, "A/tests");

  assert.equal(result.ok, true);
  assert.deepEqual(room.folders, ["A", "A/tests"]);
});

test("rename folder moves nested files and active file", () => {
  const room = createDefaultRoom();

  createFile(room, "A/main.cpp");
  createFolder(room, "A/tests");
  switchActiveFile(room, "A/main.cpp");

  const result = renameItem(room, "folder", "A", "B");

  assert.equal(result.ok, true);
  assert.equal(room.activeFilePath, "B/main.cpp");
  assert.equal(room.files.some((file) => file.path === "B/main.cpp"), true);
  assert.equal(room.folders.includes("B/tests"), true);
});

test("a folder cannot be moved into one of its own folders", () => {
  const room = createDefaultRoom();

  createFile(room, "A/sub/main.cpp");
  const result = renameItem(room, "folder", "A", "A/sub/A");

  assert.equal(result.ok, false);
  assert.deepEqual(room.folders, ["A", "A/sub"]);
  assert.deepEqual(room.files.map((file) => file.path), ["A/sub/main.cpp"]);

  // Moving it next to itself, or a file into a folder, still works.
  assert.equal(renameItem(room, "folder", "A/sub", "B/sub").ok, true);
  assert.equal(renameItem(room, "file", "B/sub/main.cpp", "A/main.cpp").ok, true);
  assert.equal(room.activeFilePath, "A/main.cpp");
});

test("delete active file chooses the next available file", () => {
  const room = createDefaultRoom();

  createFile(room, "main.cpp");
  createFile(room, "A/main.cpp");
  const result = deleteItem(room, "file", "A/main.cpp");

  assert.equal(result.ok, true);
  assert.equal(room.activeFilePath, "main.cpp");
});

test("update active file content edits only the active file", () => {
  const room = createDefaultRoom();

  createFile(room, "A/main.cpp");
  const result = updateActiveFileContent(room, "hello");

  assert.equal(result.ok, true);
  assert.equal(
    room.files.find((file) => file.path === "A/main.cpp")?.content,
    "hello"
  );
  assert.equal(room.files.length, 1);
});

test("the timeline is brought in line with who holds control", () => {
  const room = createDefaultRoom();

  // Nothing to record: nobody held control and nobody does.
  recordControlHolder(room, "nothing changed");
  assert.equal(room.controlTimeline.length, 0);

  addClientToRoom(room, mockClient("Alice"));
  assert.equal(timelineController(room.controlTimeline), "Alice");

  // Control was cleared without an event, as when the room closes.
  room.currentController = null;
  recordControlHolder(room, "Everyone left", new Date("2026-11-21T12:00:00.000Z"));

  assert.deepEqual(
    {
      type: lastControlEvent(room)?.type,
      createdAt: lastControlEvent(room)?.createdAt,
      previousController: lastControlEvent(room)?.previousController,
      nextController: lastControlEvent(room)?.nextController,
      note: lastControlEvent(room)?.note,
    },
    {
      type: "auto_transferred",
      createdAt: "2026-11-21T12:00:00.000Z",
      previousController: "Alice",
      nextController: null,
      note: "Everyone left",
    }
  );

  // Someone was given control without an event, as after an import.
  room.currentController = "Bob";
  recordControlHolder(room, "Snapshot imported");
  assert.equal(lastControlEvent(room)?.type, "assigned");
  assert.equal(lastControlEvent(room)?.targetUserName, "Bob");
  assert.equal(timelineController(room.controlTimeline), "Bob");

  const length = room.controlTimeline.length;

  recordControlHolder(room, "nothing changed");
  assert.equal(room.controlTimeline.length, length);
});
