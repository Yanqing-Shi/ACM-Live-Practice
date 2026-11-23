import assert from "assert/strict";
import test from "node:test";
import {
  checkMessagePermission,
  isControllerOnlyMessageType,
  MESSAGE_RULES,
  validateControllerAction,
} from "./permissions";
import {
  addClientToRoom,
  approveControl,
  createDefaultRoom,
  rejectControl,
  requestControl,
} from "./roomActions";
import { claimSeat } from "./session";
import type { ClientInfo, ClientMessage } from "./types";

function mockClient(userName: string): ClientInfo {
  return {
    socket: { readyState: 1 } as ClientInfo["socket"],
    userName,
  };
}

test("controller-only mutation message types reject observers", () => {
  const room = createDefaultRoom();
  addClientToRoom(room, mockClient("Alice"));
  addClientToRoom(room, mockClient("Bob"));

  const controllerOnlyTypes: ClientMessage["type"][] = [
    "update_file",
    "create_file",
    "create_folder",
    "rename_item",
    "delete_item",
    "update_console_input",
    "update_stdin_mode",
    "run_code",
    "restore_run_file",
    "run_tests",
    "run_interactive",
    "stop_run",
    "stress_start",
  ];

  for (const messageType of controllerOnlyTypes) {
    assert.equal(isControllerOnlyMessageType(messageType), true);
    const result = validateControllerAction(room, "Bob", messageType);
    assert.equal(result.ok, false, messageType);
    assert.match(result.error, /Only controller can/);
  }
});

test("controller can perform controller-only mutation message types", () => {
  const room = createDefaultRoom();
  addClientToRoom(room, mockClient("Alice"));

  const controllerOnlyTypes: ClientMessage["type"][] = [
    "update_file",
    "switch_file",
    "create_file",
    "create_folder",
    "rename_item",
    "delete_item",
    "update_console_input",
    "update_stdin_mode",
    "run_code",
    "run_tests",
    "run_interactive",
    "stop_run",
    "stress_start",
  ];

  for (const messageType of controllerOnlyTypes) {
    assert.deepEqual(
      validateControllerAction(room, "Alice", messageType),
      { ok: true },
      messageType
    );
  }
});

test("control request is observer-allowed, approval and rejection remain controller-only", () => {
  const room = createDefaultRoom();
  addClientToRoom(room, mockClient("Alice"));
  addClientToRoom(room, mockClient("Bob"));

  assert.equal(isControllerOnlyMessageType("request_control"), false);
  assert.equal(requestControl(room, "Bob").ok, true);
  assert.deepEqual(room.controlRequests, ["Bob"]);
  assert.equal(approveControl(room, "Bob", "Bob").ok, false);
  assert.equal(rejectControl(room, "Bob", "Bob").ok, false);
  assert.equal(room.currentController, "Alice");

  assert.equal(approveControl(room, "Alice", "Bob").ok, true);
  assert.equal(room.currentController, "Bob");

  assert.equal(requestControl(room, "Alice").ok, true);
  assert.equal(rejectControl(room, "Bob", "Alice").ok, true);
  assert.deepEqual(room.controlRequests, []);
});

test("every room message type has a rule, and refusals carry their reason", () => {
  for (const [type, rule] of Object.entries(MESSAGE_RULES)) {
    assert.ok(["member", "player", "controller"].includes(rule.who), type);
    assert.ok(rule.refusal === "error" || rule.refusal === "drop", type);

    if (rule.who !== "member") {
      assert.equal(typeof rule.error, "string", `${type} explains its refusal`);
    }
  }

  const room = createDefaultRoom();
  addClientToRoom(room, mockClient("Alice"));
  addClientToRoom(room, mockClient("Bob"));

  assert.deepEqual(checkMessagePermission(room, "Bob", "contest_start"), { ok: true });
  assert.deepEqual(checkMessagePermission(room, "Bob", "approve_control"), {
    ok: false,
    error: "Only the current controller can approve control requests",
    refusal: "error",
  });
  // A type without a rule can only appear through a cast; it is refused.
  assert.equal(
    checkMessagePermission(room, "Alice", "made_up" as ClientMessage["type"]).ok,
    false
  );
});

test("a coach may send only what any member may: the clock, not the lock or control", () => {
  const room = createDefaultRoom();

  addClientToRoom(room, mockClient("Alice"));
  addClientToRoom(room, mockClient("Bob"));
  claimSeat(room, "Coach", undefined, { role: "coach" });
  addClientToRoom(room, mockClient("Coach"));

  for (const [type, rule] of Object.entries(MESSAGE_RULES)) {
    const messageType = type as ClientMessage["type"];
    const coach = checkMessagePermission(room, "Coach", messageType);
    const observer = checkMessagePermission(room, "Bob", messageType);

    assert.equal(coach.ok, rule.who === "member", `a coach sending ${type}`);
    assert.equal(observer.ok, rule.who !== "controller", `a player without control sending ${type}`);
    assert.deepEqual(checkMessagePermission(room, "Alice", messageType), { ok: true }, type);
  }

  assert.deepEqual(checkMessagePermission(room, "Coach", "request_control"), {
    ok: false,
    error: "Coaches watch the room; they cannot take control",
    refusal: "error",
  });
  assert.equal(checkMessagePermission(room, "Coach", "contest_start").ok, true);
  assert.equal(checkMessagePermission(room, "Coach", "set_room_lock").ok, false);
  assert.equal(checkMessagePermission(room, "Coach", "point").ok, true);
  assert.equal(checkMessagePermission(room, "Coach", "update_cursor").ok, false);
});

test("only the controller shares a cursor, anyone may point, and refusals are silent", () => {
  const room = createDefaultRoom();
  addClientToRoom(room, mockClient("Alice"));
  addClientToRoom(room, mockClient("Bob"));

  assert.deepEqual(checkMessagePermission(room, "Alice", "update_cursor"), { ok: true });
  assert.equal(checkMessagePermission(room, "Bob", "update_cursor").ok, false);
  assert.equal(MESSAGE_RULES.update_cursor.refusal, "drop");
  assert.deepEqual(checkMessagePermission(room, "Bob", "point"), { ok: true });
  assert.deepEqual(checkMessagePermission(room, "Alice", "point"), { ok: true });
});
