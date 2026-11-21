import assert from "assert/strict";
import test from "node:test";
import { checkMessagePermission } from "./permissions";
import { buildRoomStateMessage } from "./roomBroadcast";
import { createDefaultRoom } from "./roomActions";
import { runOptionsFor, sanitizeRunConfig, updateRunConfig } from "./runConfig";
import { parseClientMessage } from "./validation";

test("a room starts with the defaults, which are how runs worked before there were settings", () => {
  const room = createDefaultRoom();

  assert.deepEqual(room.runConfig, { cppStandard: "17" });
  assert.deepEqual(runOptionsFor(), { cppStandards: ["17", "20", "23"] });
  // Every member's room state carries them, whatever the client.
  assert.deepEqual(buildRoomStateMessage("ABCDEF", room).runConfig, { cppStandard: "17" });
});

test("saved settings are read defensively: a missing or unknown value takes the default", () => {
  assert.deepEqual(sanitizeRunConfig(undefined), { cppStandard: "17" });
  assert.deepEqual(sanitizeRunConfig({ cppStandard: "23" }), { cppStandard: "23" });

  for (const saved of [null, [], "20", { cppStandard: 20 }, { cppStandard: "98" }, { cppStandard: "2b" }]) {
    assert.deepEqual(sanitizeRunConfig(saved), { cppStandard: "17" }, JSON.stringify(saved));
  }
});

test("an update changes only what it names, and only to a value the server offers", () => {
  const room = createDefaultRoom();

  assert.deepEqual(updateRunConfig(room, { cppStandard: "20" }), { ok: true });
  assert.equal(room.runConfig.cppStandard, "20");

  // Settings this server does not know, from a newer client, are ignored.
  assert.deepEqual(updateRunConfig(room, { somethingNew: true }), { ok: true });
  assert.deepEqual(room.runConfig, { cppStandard: "20" });

  for (const cppStandard of ["98", 23, null, "c++20", ""]) {
    const result = updateRunConfig(room, { cppStandard });

    assert.equal(result.ok, false, JSON.stringify(cppStandard));
    assert.equal(result.error, "The C++ standard can be C++17, C++20 or C++23.");
  }

  assert.equal(room.runConfig.cppStandard, "20", "a refused update changes nothing");

  // A server that offers fewer standards refuses the others.
  const narrow = updateRunConfig(room, { cppStandard: "23" }, { cppStandards: ["17", "20"] });

  assert.deepEqual(narrow, { ok: false, error: "The C++ standard can be C++17 or C++20." });
});

test("update_run_config needs a config object and is for the controller only", () => {
  assert.equal(parseClientMessage({ type: "update_run_config", config: { cppStandard: "20" } }).ok, true);
  assert.equal(parseClientMessage({ type: "update_run_config", config: {} }).ok, true);

  for (const bad of [
    { type: "update_run_config" },
    { type: "update_run_config", config: "20" },
    { type: "update_run_config", config: ["20"] },
    { type: "update_run_config", config: null },
  ]) {
    assert.equal(parseClientMessage(bad).ok, false, JSON.stringify(bad));
  }

  const room = createDefaultRoom();

  room.currentController = "Alice";

  assert.deepEqual(checkMessagePermission(room, "Alice", "update_run_config"), { ok: true });
  assert.deepEqual(checkMessagePermission(room, "Bob", "update_run_config"), {
    ok: false,
    error: "Only controller can change the run settings",
    refusal: "error",
  });
});
