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
    expect(readRunConfig({})).toEqual({ cppStandard: "17" });
    expect(readRunConfig({ cppStandard: "23" })).toEqual({ cppStandard: "23" });
    expect(readRunConfig({ cppStandard: "98" as never })).toEqual({ cppStandard: "17" });
  });

  test("the server's choices are read defensively from its session message", () => {
    expect(readRunOptions(undefined)).toBeNull();
    expect(readRunOptions("all")).toBeNull();
    expect(readRunOptions([])).toBeNull();
    expect(readRunOptions({})).toEqual({ cppStandards: [] });
    expect(readRunOptions({ cppStandards: ["17", "20", 23, "26", "23"] })).toEqual({
      cppStandards: ["17", "20", "23"],
    });
  });

  test("the button beside Run names the C++ standard", () => {
    expect(describeRunConfig({ cppStandard: "20" })).toBe("C++20");
  });

  test("room updates carry the settings into the room the views show", () => {
    const state = applyServerMessage(
      initialRoomClientState,
      roomState({ runConfig: { cppStandard: "20" } }),
      0,
      context
    );

    expect(readRunConfig(state.room?.runConfig)).toEqual({ cppStandard: "20" });

    // A server without run settings sends none: the defaults apply.
    const older = applyServerMessage(initialRoomClientState, roomState(), 0, context);

    expect(readRunConfig(older.room?.runConfig)).toEqual({ cppStandard: "17" });
  });
});
