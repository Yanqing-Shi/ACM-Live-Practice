import assert from "assert/strict";
import test from "node:test";
import {
  idleCountdown,
  idleHandoverDeadline,
  REQUEST_NOTICE_MS,
  trackRequestTimes,
} from "./idleHandover";
import { addClientToRoom, createDefaultRoom, requestControl } from "./roomActions";
import type { ClientInfo } from "./types";

const MINUTE = 60_000;

function mockClient(userName: string): ClientInfo {
  return { socket: { readyState: 1 } as ClientInfo["socket"], userName };
}

/** Alice holds control (active at `activeAt`); the others are connected. */
function roomWith(names: string[], activeAt = 0) {
  const room = createDefaultRoom();

  for (const name of names) addClientToRoom(room, mockClient(name));
  room.controllerActiveAt = activeAt;
  return room;
}

test("control passes a full idle period after the controller's last action", () => {
  // Active 5 s before the request: a minute after that.
  assert.equal(idleHandoverDeadline(100_000, 95_000, MINUTE), 155_000);
  // Active after the request: activity always pushes the deadline back.
  assert.equal(idleHandoverDeadline(100_000, 130_000, MINUTE), 190_000);
});

test("a controller who was already idle still gets ten seconds' notice", () => {
  assert.equal(REQUEST_NOTICE_MS, 10_000);
  assert.equal(idleHandoverDeadline(100_000, 0, MINUTE), 110_000);
  assert.equal(idleHandoverDeadline(100_000, 49_000, MINUTE), 110_000);
  assert.equal(idleHandoverDeadline(100_000, 51_000, MINUTE), 111_000);
});

test("an idle time shorter than the notice shortens the notice; 0 turns it off", () => {
  assert.equal(idleHandoverDeadline(1000, 0, 300), 1300);
  assert.equal(idleHandoverDeadline(1000, 1200, 300), 1500);
  assert.equal(idleHandoverDeadline(1000, 0, 0), null);
});

test("the countdown is for the earliest connected requester", () => {
  const room = roomWith(["Alice", "Bob", "Carol", "Dave"], 1000);

  assert.equal(idleCountdown(room, MINUTE, 2000), null, "nobody is asking");

  requestControl(room, "Carol");
  requestControl(room, "Bob");
  trackRequestTimes(room, 2000);

  assert.deepEqual(idleCountdown(room, MINUTE, 3000), { requester: "Carol", deadline: 61_000 });

  // Carol's connection dropped (normally her request goes with it).
  room.clients = room.clients.filter((client) => client.userName !== "Carol");
  assert.equal(idleCountdown(room, MINUTE, 3000)?.requester, "Bob");
});

test("no countdown runs during a run, without a controller, or when it is off", () => {
  const room = roomWith(["Alice", "Bob"]);

  requestControl(room, "Bob");
  trackRequestTimes(room, 0);
  assert.notEqual(idleCountdown(room, MINUTE, 0), null);

  room.runInProgress = true;
  assert.equal(idleCountdown(room, MINUTE, 0), null, "a run counts as activity");
  room.runInProgress = false;

  assert.equal(idleCountdown(room, 0, 0), null);

  room.currentController = null;
  assert.equal(idleCountdown(room, MINUTE, 0), null);
});

test("request times follow the pending requests: new ones from now, settled ones forgotten", () => {
  const room = roomWith(["Alice", "Bob", "Carol"]);

  requestControl(room, "Bob");
  trackRequestTimes(room, 1000);
  requestControl(room, "Carol");
  trackRequestTimes(room, 5000);
  assert.deepEqual([...(room.controlRequestedAt || [])], [["Bob", 1000], ["Carol", 5000]]);

  // Bob is declined and asks again later: his new request counts from then.
  room.controlRequests = ["Carol"];
  trackRequestTimes(room, 6000);
  requestControl(room, "Bob");
  trackRequestTimes(room, 9000);
  assert.deepEqual([...(room.controlRequestedAt || [])], [["Carol", 5000], ["Bob", 9000]]);
});
