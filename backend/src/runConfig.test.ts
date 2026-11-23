import assert from "assert/strict";
import test from "node:test";
import { checkMessagePermission } from "./permissions";
import { buildRoomStateMessage } from "./roomBroadcast";
import { createDefaultRoom } from "./roomActions";
import { checkRunConfig, runOptionsFor, sanitizeRunConfig, updateRunConfig } from "./runConfig";
import { loadRunnerLimits } from "./sandbox/limits";
import { pypyAvailable, sanitizersAvailable } from "./sandbox/toolchain";
import type { RunConfig, RunOptions } from "./types";
import { parseClientMessage } from "./validation";

const DEFAULTS: RunConfig = { cppStandard: "17", buildMode: "release", pythonImpl: "cpython" };
/** A server with everything installed. */
const options: RunOptions = {
  cppStandards: ["17", "20", "23"],
  debugBuild: true,
  pypy: true,
  timeLimit: { defaultMs: 3000, minMs: 1000, maxMs: 10_000 },
};

test("a room starts with the defaults, which are how runs worked before there were settings", () => {
  const room = createDefaultRoom();

  assert.deepEqual(room.runConfig, DEFAULTS);
  // Every member's room state carries them, whatever the client.
  assert.deepEqual(buildRoomStateMessage("ABCDEF", room).runConfig, DEFAULTS);
});

test("the server offers what it has: debug builds with the sanitizer runtime, PyPy where installed", () => {
  // Without a sandbox, as here, PyPy is whatever PATH finds.
  assert.deepEqual(runOptionsFor({ limits: loadRunnerLimits({}, null) }), {
    cppStandards: ["17", "20", "23"],
    debugBuild: sanitizersAvailable(),
    pypy: pypyAvailable(false),
    timeLimit: { defaultMs: 3000, minMs: 1000, maxMs: 10_000 },
  });
  assert.equal(runOptionsFor({ features: { debugBuild: false } }).debugBuild, false);
  assert.equal(runOptionsFor({ features: { debugBuild: true } }).debugBuild, true);
  assert.equal(runOptionsFor({ features: { pypy: true } }).pypy, true);
  assert.equal(runOptionsFor({ features: { pypy: false } }).pypy, false);
});

test("saved settings are read defensively: a missing or unknown value takes the default", () => {
  assert.deepEqual(sanitizeRunConfig(undefined), DEFAULTS);
  assert.deepEqual(sanitizeRunConfig({ cppStandard: "23", buildMode: "debug", pythonImpl: "pypy" }), {
    cppStandard: "23",
    buildMode: "debug",
    pythonImpl: "pypy",
  });
  // A room saved before the build mode existed.
  assert.deepEqual(sanitizeRunConfig({ cppStandard: "20" }), { ...DEFAULTS, cppStandard: "20" });

  for (const saved of [
    null,
    [],
    "20",
    { cppStandard: 20 },
    { cppStandard: "98" },
    { cppStandard: "2b", buildMode: "fast" },
    { buildMode: true },
    { pythonImpl: "jython" },
  ]) {
    assert.deepEqual(sanitizeRunConfig(saved), DEFAULTS, JSON.stringify(saved));
  }
});

test("an update changes only what it names, and only to a value the server offers", () => {
  const room = createDefaultRoom();

  assert.deepEqual(updateRunConfig(room, { cppStandard: "20" }, options), { ok: true });
  assert.deepEqual(room.runConfig, { ...DEFAULTS, cppStandard: "20" });

  // Settings this server does not know, from a newer client, are ignored.
  assert.deepEqual(updateRunConfig(room, { somethingNew: true }, options), { ok: true });
  assert.deepEqual(room.runConfig, { ...DEFAULTS, cppStandard: "20" });

  for (const cppStandard of ["98", 23, null, "c++20", ""]) {
    const result = updateRunConfig(room, { cppStandard }, options);

    assert.equal(result.ok, false, JSON.stringify(cppStandard));
    assert.equal(result.error, "The C++ standard can be C++17, C++20 or C++23.");
  }

  assert.equal(room.runConfig.cppStandard, "20", "a refused update changes nothing");

  // A server that offers fewer standards refuses the others.
  const narrow = updateRunConfig(room, { cppStandard: "23" }, { ...options, cppStandards: ["17", "20"] });

  assert.deepEqual(narrow, { ok: false, error: "The C++ standard can be C++17 or C++20." });
});

test("the debug build can be chosen only where the sanitizers are installed", () => {
  const room = createDefaultRoom();

  assert.deepEqual(updateRunConfig(room, { buildMode: "debug" }, options), { ok: true });
  assert.equal(room.runConfig.buildMode, "debug");

  assert.deepEqual(updateRunConfig(room, { buildMode: "fast" }, options), {
    ok: false,
    error: "The build can be release or debug.",
  });

  const without = { ...options, debugBuild: false };

  assert.deepEqual(updateRunConfig(room, { buildMode: "release" }, without), { ok: true });
  assert.deepEqual(updateRunConfig(room, { buildMode: "debug", cppStandard: "23" }, without), {
    ok: false,
    error: "Debug builds are not available on this server: the sanitizer runtime is not installed.",
  });
  assert.deepEqual(room.runConfig, DEFAULTS, "nothing of a refused update is applied");

  // A room that brought the setting from elsewhere is told what to do.
  const debug: RunConfig = { ...DEFAULTS, buildMode: "debug" };

  assert.throws(() => checkRunConfig("cpp", debug, without), /Choose Release in the run settings\./);
  assert.throws(() => checkRunConfig("c", debug, without), /Debug builds are not available/);
  assert.doesNotThrow(() => checkRunConfig("python", debug, without));
  assert.doesNotThrow(() => checkRunConfig("cpp", debug, options));
});

test("PyPy can be chosen only where it is installed", () => {
  const room = createDefaultRoom();

  assert.deepEqual(updateRunConfig(room, { pythonImpl: "pypy" }, options), { ok: true });
  assert.equal(room.runConfig.pythonImpl, "pypy");

  assert.deepEqual(updateRunConfig(room, { pythonImpl: "jython" }, options), {
    ok: false,
    error: "Python can run as CPython or PyPy.",
  });

  const without = { ...options, pypy: false };

  assert.deepEqual(updateRunConfig(room, { pythonImpl: "cpython" }, without), { ok: true });
  assert.deepEqual(updateRunConfig(room, { pythonImpl: "pypy" }, without), {
    ok: false,
    error: "PyPy is not installed on this server.",
  });
  assert.equal(room.runConfig.pythonImpl, "cpython");

  const pypy: RunConfig = { ...DEFAULTS, pythonImpl: "pypy" };

  assert.throws(() => checkRunConfig("python", pypy, without), /Choose CPython in the run settings\./);
  assert.doesNotThrow(() => checkRunConfig("cpp", pypy, without));
  assert.doesNotThrow(() => checkRunConfig("python", pypy, options));
});

test("the time limit can be chosen from one second up to the server's maximum", () => {
  const custom = loadRunnerLimits({ RUN_TIME_LIMIT_MS: "2000", RUN_TIME_LIMIT_MAX_MS: "20000" }, null);

  assert.deepEqual(runOptionsFor({ limits: custom }).timeLimit, {
    defaultMs: 2000,
    minMs: 1000,
    maxMs: 20_000,
  });

  const room = createDefaultRoom();

  assert.deepEqual(updateRunConfig(room, { timeLimitMs: 5000 }, options), { ok: true });
  assert.equal(room.runConfig.timeLimitMs, 5000);
  assert.deepEqual(updateRunConfig(room, { timeLimitMs: 1500 }, options), { ok: true });
  assert.equal(room.runConfig.timeLimitMs, 1500);

  for (const timeLimitMs of [999, 10_001, 2500.5, "5000", null, Number.NaN]) {
    assert.deepEqual(
      updateRunConfig(room, { timeLimitMs }, options),
      { ok: false, error: "The time limit can be from 1 to 10 seconds." },
      String(timeLimitMs)
    );
  }

  assert.equal(room.runConfig.timeLimitMs, 1500, "a refused update changes nothing");

  // The server's default is not stored: the room then follows the server.
  assert.deepEqual(updateRunConfig(room, { timeLimitMs: 3000 }, options), { ok: true });
  assert.equal("timeLimitMs" in room.runConfig, false);

  // Saved values are kept as they are; each run clamps them.
  assert.equal(sanitizeRunConfig({ timeLimitMs: 25_000 }).timeLimitMs, 25_000);
  for (const timeLimitMs of [0, -5, 2.5, "3000", null]) {
    assert.equal("timeLimitMs" in sanitizeRunConfig({ timeLimitMs }), false, String(timeLimitMs));
  }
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
