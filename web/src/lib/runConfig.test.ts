import { describe, expect, test } from "vitest";
import type { RoomStateMessage } from "../protocol";
import { applyServerMessage, initialRoomClientState } from "../state/roomReducer";
import {
  DEFAULT_RUN_CONFIG,
  describeRunConfig,
  effectiveTimeLimitMs,
  formatSeconds,
  parseTimeLimitSeconds,
  readRunConfig,
  readRunOptions,
} from "./runConfig";

const range = { defaultMs: 3000, minMs: 1000, maxMs: 10_000 };
const options = { cppStandards: ["17" as const], debugBuild: true, pypy: false, timeLimit: range };

function roomState(overrides: Partial<RoomStateMessage> = {}): RoomStateMessage {
  return {
    type: "room_state",
    roomId: "ABCDEF",
    members: ["Alice"],
    memberStates: [{ name: "Alice", connected: true }],
    currentController: "Alice",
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

const context = { userName: "Alice", unackedPaths: new Set<string>(), consoleUnacked: false };

describe("run settings", () => {
  test("the room's settings are read with defaults for anything an older server leaves out", () => {
    expect(readRunConfig(undefined)).toEqual(DEFAULT_RUN_CONFIG);
    expect(readRunConfig({})).toEqual(DEFAULT_RUN_CONFIG);
    // From a server that has the C++ standard but not yet the build mode.
    expect(readRunConfig({ cppStandard: "23" })).toEqual({ ...DEFAULT_RUN_CONFIG, cppStandard: "23" });
    expect(readRunConfig({ cppStandard: "98" as never, buildMode: "fast" as never })).toEqual(
      DEFAULT_RUN_CONFIG
    );
    expect(readRunConfig({ cppStandard: "20", buildMode: "debug", pythonImpl: "pypy" })).toEqual({
      cppStandard: "20",
      buildMode: "debug",
      pythonImpl: "pypy",
    });
    expect(readRunConfig({ pythonImpl: "jython" as never }).pythonImpl).toBe("cpython");
    expect(readRunConfig({ timeLimitMs: 5000 }).timeLimitMs).toBe(5000);
    expect("timeLimitMs" in readRunConfig({ timeLimitMs: -1 })).toBe(false);
  });

  test("the server's choices are read defensively from its session message", () => {
    expect(readRunOptions(undefined)).toBeNull();
    expect(readRunOptions("all")).toBeNull();
    expect(readRunOptions([])).toBeNull();
    expect(readRunOptions({})).toEqual({ cppStandards: [], debugBuild: false, pypy: false });
    expect(readRunOptions({ cppStandards: ["17", "20", 23, "26", "23"], debugBuild: "yes" })).toEqual({
      cppStandards: ["17", "20", "23"],
      debugBuild: false,
      pypy: false,
    });
    expect(readRunOptions({ cppStandards: [], pypy: true })?.pypy).toBe(true);
    expect(readRunOptions({ timeLimit: range })?.timeLimit).toEqual(range);
    // A range that makes no sense is left out, as from a server without one.
    expect(readRunOptions({ timeLimit: { defaultMs: 3000, minMs: 5000, maxMs: 10_000 } })?.timeLimit).toBeUndefined();
    expect(readRunOptions({ timeLimit: "3 s" })?.timeLimit).toBeUndefined();
    expect(readRunOptions({ cppStandards: ["17"], debugBuild: true })?.debugBuild).toBe(true);
  });

  test("the button beside Run names the C++ standard, the build, and PyPy when chosen", () => {
    expect(describeRunConfig({ ...DEFAULT_RUN_CONFIG, cppStandard: "20", buildMode: "debug" })).toBe(
      "C++20 · debug"
    );
    expect(describeRunConfig(DEFAULT_RUN_CONFIG)).toBe("C++17 · release");
    // PyPy is named when chosen; the usual CPython is not.
    expect(describeRunConfig({ ...DEFAULT_RUN_CONFIG, pythonImpl: "pypy" })).toBe("C++17 · release · PyPy");
    // With a server that has the time limit setting: the room's, or the server's default.
    expect(describeRunConfig(DEFAULT_RUN_CONFIG, options)).toBe("C++17 · release · 3 s");
    expect(
      describeRunConfig({ ...DEFAULT_RUN_CONFIG, buildMode: "debug", timeLimitMs: 2500 }, options)
    ).toBe("C++17 · debug · 2.5 s");
  });

  test("the time limit is shown as the server will use it, and typed in seconds", () => {
    expect(effectiveTimeLimitMs(DEFAULT_RUN_CONFIG, null)).toBeNull();
    expect(effectiveTimeLimitMs(DEFAULT_RUN_CONFIG, options)).toBe(3000);
    expect(effectiveTimeLimitMs({ ...DEFAULT_RUN_CONFIG, timeLimitMs: 50_000 }, options)).toBe(10_000);
    expect(formatSeconds(1500)).toBe("1.5");
    expect(formatSeconds(10_000)).toBe("10");

    expect(parseTimeLimitSeconds("2.5", range)).toEqual({ ok: true, ms: 2500 });
    expect(parseTimeLimitSeconds(" 4,5 ", range)).toEqual({ ok: true, ms: 4500 });
    expect(parseTimeLimitSeconds("0.5", range)).toEqual({
      ok: false,
      error: "The time limit can be from 1 to 10 seconds.",
    });
    expect(parseTimeLimitSeconds("11", range).ok).toBe(false);
    expect(parseTimeLimitSeconds("", range)).toEqual({
      ok: false,
      error: "Enter the time limit in seconds, for example 2 or 2.5.",
    });
    expect(parseTimeLimitSeconds("fast", range).ok).toBe(false);
  });

  test("room updates carry the settings into the room the views show", () => {
    const state = applyServerMessage(
      initialRoomClientState,
      roomState({ runConfig: { cppStandard: "20", buildMode: "debug", pythonImpl: "pypy" } }),
      0,
      context
    );

    expect(readRunConfig(state.room?.runConfig)).toEqual({
      cppStandard: "20",
      buildMode: "debug",
      pythonImpl: "pypy",
    });

    // A server without run settings sends none: the defaults apply.
    const older = applyServerMessage(initialRoomClientState, roomState(), 0, context);

    expect(readRunConfig(older.room?.runConfig)).toEqual(DEFAULT_RUN_CONFIG);
  });
});
