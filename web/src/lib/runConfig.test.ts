import { describe, expect, test } from "vitest";
import type { RoomStateMessage } from "../protocol";
import { applyServerMessage, initialRoomClientState } from "../state/roomReducer";
import { DEFAULT_RUN_CONFIG, describeRunConfig, readRunConfig, readRunOptions } from "./runConfig";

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
    expect(readRunOptions({ cppStandards: ["17"], debugBuild: true })?.debugBuild).toBe(true);
  });

  test("the button beside Run names the C++ standard, the build, and PyPy when chosen", () => {
    expect(describeRunConfig({ ...DEFAULT_RUN_CONFIG, cppStandard: "20", buildMode: "debug" })).toBe(
      "C++20 · debug"
    );
    expect(describeRunConfig(DEFAULT_RUN_CONFIG)).toBe("C++17 · release");
    // PyPy is named when chosen; the usual CPython is not.
    expect(describeRunConfig({ ...DEFAULT_RUN_CONFIG, pythonImpl: "pypy" })).toBe("C++17 · release · PyPy");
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
