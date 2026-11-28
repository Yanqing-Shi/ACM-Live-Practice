import { describe, expect, test } from "vitest";
import type { RoomStateMessage, StressRun } from "../protocol";
import { applyServerMessage, initialRoomClientState, type LocalEditContext } from "../state/roomReducer";
import {
  findStressProgram,
  mergeStressRun,
  runnableFiles,
  stressFoundCase,
  stressOutcomeLabel,
  stressProgressText,
  stressTone,
} from "./stressTests";

function stressRun(overrides: Partial<StressRun> = {}): StressRun {
  return {
    id: "stress_1",
    runner: "Alice",
    solutionPath: "A/sol.cpp",
    generatorPath: "A/gen.py",
    brutePath: "A/brute.py",
    startedAt: "2026-11-21T10:00:00.000Z",
    outcome: "running",
    seed: 100,
    iterations: 0,
    elapsedMs: 0,
    budgetMs: 10_000,
    ...overrides,
  };
}

function roomState(overrides: Partial<RoomStateMessage> = {}): RoomStateMessage {
  return {
    type: "room_state",
    roomId: "ABCDEF",
    members: ["Alice", "Bob"],
    memberStates: [],
    currentController: "Alice",
    controlRequests: [],
    files: [{ path: "A/sol.cpp", content: "" }],
    folders: ["A"],
    activeFilePath: "A/sol.cpp",
    consoleInput: "",
    stdinMode: "console",
    runHistory: [],
    controlTimeline: [],
    contest: { durationMinutes: 300, startedAt: null, endedAt: null },
    running: true,
    serverTime: "2026-11-21T10:00:00.000Z",
    ...overrides,
  };
}

const bob: LocalEditContext = { userName: "Bob", unackedPaths: new Set(), consoleUnacked: false };
const files = (...paths: string[]) => paths.map((path) => ({ path }));

describe("finding the programs", () => {
  test("gen.* and brute.* are looked for next to the solution, as the server does", () => {
    expect(findStressProgram(files("A/sol.cpp", "A/gen.py", "A/gen.kt"), "A/sol.cpp", "gen")).toBe("A/gen.py");
    // The added languages come after the old ones.
    expect(findStressProgram(files("A/sol.go", "A/gen.rs", "A/gen.js"), "A/sol.go", "gen")).toBe("A/gen.js");
    expect(findStressProgram(files("A/sol.go", "A/brute.go"), "A/sol.go", "brute")).toBe("A/brute.go");
    expect(findStressProgram(files("A/sol.cpp", "A/gen.py", "A/gen.cpp"), "A/sol.cpp", "gen")).toBe("A/gen.cpp");
    expect(findStressProgram(files("sol.py", "brute.java"), "sol.py", "brute")).toBe("brute.java");
    expect(findStressProgram(files("A/sol.py", "gen.py", "A/B/gen.py"), "A/sol.py", "gen")).toBeUndefined();
  });

  test("the programs to choose from are the files that run, the solution's folder first", () => {
    expect(runnableFiles(files("B/x.py", "A/sol.cpp", "A/gen.py", "A/1.in", "A/brute.c"), "A/sol.cpp")).toEqual([
      "A/brute.c",
      "A/gen.py",
      "B/x.py",
    ]);
  });
});

describe("describing a stress test", () => {
  test("each outcome has a label and a badge style", () => {
    expect(stressOutcomeLabel("difference")).toBe("Difference found");
    expect(stressTone("difference")).toBe("bad");
    expect(stressTone("solution_failed")).toBe("bad");
    expect(stressTone("no_difference")).toBe("ok");
    expect(stressTone("running")).toBe("busy");
    expect(stressTone("stopped")).toBe("neutral");
    expect(stressOutcomeLabel("brute_failed")).toBe("Brute force failed");
  });

  test("progress reads as runs and time", () => {
    expect(stressProgressText(stressRun({ iterations: 1, elapsedMs: 250 }))).toBe("1 run in 0.3 s of 10.0 s");
    expect(stressProgressText(stressRun({ iterations: 120, elapsedMs: 3210 }))).toBe("120 runs in 3.2 s of 10.0 s");
  });

  test("only a finding with saved files points at them", () => {
    const saved = ["A/stress.in", "A/stress.ans", "A/stress.out"];

    expect(stressFoundCase(stressRun({ outcome: "difference", savedPaths: saved }))).toBe(true);
    expect(stressFoundCase(stressRun({ outcome: "solution_failed", savedPaths: saved }))).toBe(true);
    expect(stressFoundCase(stressRun({ outcome: "difference" }))).toBe(false);
    expect(stressFoundCase(stressRun({ outcome: "brute_failed" }))).toBe(false);
  });
});

describe("stress tests in the room state", () => {
  const started = applyServerMessage(initialRoomClientState, roomState({ stressRun: stressRun() }), 1, bob);

  test("progress moves the running search forward; other runs' progress is ignored", () => {
    const progressed = applyServerMessage(
      started,
      { type: "stress_progress", runId: "stress_1", iterations: 40, elapsedMs: 1000 },
      2,
      bob
    );

    expect(progressed.room?.stressRun?.iterations).toBe(40);
    expect(progressed.room?.stressRun?.elapsedMs).toBe(1000);

    const other = applyServerMessage(
      progressed,
      { type: "stress_progress", runId: "stress_0", iterations: 99, elapsedMs: 9000 },
      3,
      bob
    );

    expect(other).toBe(progressed);

    // A room update made before the last progress does not move it back.
    const update = applyServerMessage(
      progressed,
      roomState({ stressRun: stressRun({ iterations: 10, elapsedMs: 300 }) }),
      4,
      bob
    );

    expect(update.room?.stressRun?.iterations).toBe(40);

    // The end comes from the room, as it is.
    const ended = applyServerMessage(
      update,
      roomState({ running: false, stressRun: stressRun({ outcome: "difference", iterations: 41, elapsedMs: 1100 }) }),
      5,
      bob
    );

    expect(ended.room?.stressRun?.outcome).toBe("difference");
    expect(ended.room?.stressRun?.iterations).toBe(41);
  });

  test("merging keeps the larger counts only while the same search runs", () => {
    const local = stressRun({ iterations: 50, elapsedMs: 2000 });

    expect(mergeStressRun(local, stressRun({ iterations: 20 }))?.iterations).toBe(50);
    expect(mergeStressRun(local, stressRun({ id: "stress_2", iterations: 1 }))?.iterations).toBe(1);
    expect(mergeStressRun(local, undefined)).toBeUndefined();
  });

  test("results of a stress test are marked as such in the output", () => {
    const result = applyServerMessage(
      started,
      {
        type: "run_result",
        output: "[Stress test by Alice: no difference in 3 runs]\n",
        stdout: "",
        stderr: "",
        exitCode: 0,
        timedOut: false,
        runner: "Alice",
        status: "ok",
        kind: "stress",
      },
      6,
      bob
    );

    expect(result.output?.kind).toBe("stress");
  });
});
