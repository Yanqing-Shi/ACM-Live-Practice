import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import type { ClientMessage, RoomStateMessage, ServerMessage, StressRun } from "../protocol";
import { parseServerMessage } from "../protocolHelpers";
import { RoomClient, type TokenStore } from "../roomClient";
import {
  findStressProgram,
  mergeStressRun,
  runnableFiles,
  stressCaseFiles,
  stressFoundCase,
  stressOutcomeMessage,
  stressProgressText,
} from "../stressResults";

function stressRun(overrides: Partial<StressRun> = {}): StressRun {
  return {
    id: "stress_1",
    runner: "Alice",
    solutionPath: "A/sol.py",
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

const files = (...paths: string[]) => paths.map((path) => ({ path }));

test("gen.* and brute.* are found next to the solution, as the server finds them", () => {
  assert.equal(findStressProgram(files("A/sol.cpp", "A/gen.py", "A/gen.kt"), "A/sol.cpp", "gen"), "A/gen.py");
  // The added languages come after the old ones.
  assert.equal(findStressProgram(files("A/sol.go", "A/gen.rs", "A/gen.js"), "A/sol.go", "gen"), "A/gen.js");
  assert.equal(findStressProgram(files("A/sol.go", "A/brute.go"), "A/sol.go", "brute"), "A/brute.go");
  assert.equal(findStressProgram(files("A/sol.cpp", "A/gen.py", "A/gen.cpp"), "A/sol.cpp", "gen"), "A/gen.cpp");
  assert.equal(findStressProgram(files("sol.py", "brute.java"), "sol.py", "brute"), "brute.java");
  assert.equal(findStressProgram(files("A/sol.py", "gen.py", "A/B/gen.py"), "A/sol.py", "gen"), undefined);
  assert.deepEqual(runnableFiles(files("B/x.py", "A/sol.cpp", "A/gen.py", "A/1.in"), "A/sol.cpp"), ["A/gen.py", "B/x.py"]);
});

test("a stress test reads well in a progress notification and when it ends", () => {
  assert.equal(stressProgressText(stressRun({ iterations: 120, elapsedMs: 3210 })), "120 runs, 3.2 s of 10.0 s");

  const found = stressRun({
    outcome: "difference",
    iterations: 3,
    failingSeed: 102,
    savedPaths: ["A/stress.in", "A/stress.ans", "A/stress.out"],
    detail: 'Seed 102: Line 1: expected "204", found "205".',
  });

  assert.equal(
    stressOutcomeMessage(found),
    'Stress test of A/sol.py: difference found (3 runs). Seed 102: Line 1: expected "204", found "205".'
  );
  assert.equal(stressFoundCase(found), true);
  assert.deepEqual(stressCaseFiles(found), { input: "A/stress.in", answer: "A/stress.ans", output: "A/stress.out" });
  assert.equal(stressFoundCase(stressRun({ outcome: "brute_failed" })), false);
  assert.equal(stressCaseFiles(stressRun({ outcome: "difference" })), null);
  assert.equal(
    stressOutcomeMessage(stressRun({ outcome: "no_difference", iterations: 1 })),
    "Stress test of A/sol.py: no difference (1 run)."
  );
});

test("progress messages are recognised; a running search keeps the larger counts", () => {
  const message = { type: "stress_progress", runId: "stress_1", iterations: 5, elapsedMs: 200 };

  assert.deepEqual(parseServerMessage(JSON.stringify(message)), { kind: "stress_progress", message });

  const local = stressRun({ iterations: 50, elapsedMs: 2000 });

  assert.equal(mergeStressRun(local, stressRun({ iterations: 20 }))?.iterations, 50);
  assert.equal(mergeStressRun(local, stressRun({ outcome: "difference", iterations: 41 }))?.iterations, 41);
  assert.equal(mergeStressRun(local, stressRun({ id: "stress_2", iterations: 1 }))?.iterations, 1);
  assert.equal(mergeStressRun(local, undefined), null);
});

const tokens: TokenStore = { getToken: () => undefined, saveToken: () => {}, forgetToken: () => {} };

function roomState(run?: StressRun): RoomStateMessage {
  return {
    type: "room_state",
    roomId: "ABCDEF",
    members: ["Alice"],
    memberStates: [{ name: "Alice", connected: true }],
    currentController: "Alice",
    controlRequests: [],
    files: [{ path: "A/sol.py", content: "" }],
    folders: ["A"],
    activeFilePath: "A/sol.py",
    consoleInput: "",
    stdinMode: "console",
    runHistory: [],
    controlTimeline: [],
    contest: { durationMinutes: 300, startedAt: null, endedAt: null },
    running: run?.outcome === "running",
    serverTime: new Date().toISOString(),
    ...(run ? { stressRun: run } : {}),
  };
}

function until(check: () => boolean, label: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = () => {
      if (check()) resolve();
      else if (Date.now() - started > 3000) reject(new Error(`Timed out waiting for ${label}`));
      else setTimeout(poll, 5);
    };

    poll();
  });
}

test("the client follows a stress test: progress as it comes, then the room's result", async () => {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  let socket: WebSocket | null = null;

  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  server.on("connection", (connection) => {
    socket = connection;
    connection.on("message", (raw) => {
      const message = JSON.parse(raw.toString()) as ClientMessage;

      if (message.type === "join_room") {
        connection.send(
          JSON.stringify({
            type: "session",
            roomId: "ABCDEF",
            userName: message.userName,
            sessionToken: "token",
            caps: ["stop", "stress"],
          } satisfies ServerMessage)
        );
        connection.send(JSON.stringify(roomState()));
      }
    });
  });

  const send = (message: ServerMessage) => (socket as WebSocket | null)?.send(JSON.stringify(message));
  const client = new RoomClient({ tokens, capabilities: ["stop", "stress"] });
  const changes: Array<[string, number] | null> = [];
  const latest = (): StressRun | null => client.stressRun;

  client.onDidChangeStressRun((run) => changes.push(run && [run.outcome, run.iterations]));

  try {
    await client.connect({
      serverUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      roomId: "ABCDEF",
      userName: "Alice",
    });
    assert.equal(client.can("stress"), true);

    send(roomState(stressRun()));
    await until(() => latest()?.id === "stress_1", "the search to start");

    send({ type: "stress_progress", runId: "stress_1", iterations: 30, elapsedMs: 800 });
    await until(() => latest()?.iterations === 30, "progress");

    // Another run's progress changes nothing.
    send({ type: "stress_progress", runId: "stress_0", iterations: 99, elapsedMs: 900 });
    send(roomState(stressRun({ outcome: "no_difference", iterations: 300, elapsedMs: 10_000 })));
    await until(() => latest()?.outcome === "no_difference", "the end");

    assert.deepEqual(changes, [
      ["running", 0],
      ["running", 30],
      ["no_difference", 300],
    ]);
  } finally {
    client.disconnect();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
