import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import type {
  ClientMessage,
  RoomStateMessage,
  ServerMessage,
  TestCaseResult,
  TestCaseResultMessage,
  TestRun,
} from "../protocol";
import { RoomClient, type TokenStore } from "../roomClient";

const tokens: TokenStore = {
  getToken: () => undefined,
  saveToken: () => {},
  forgetToken: () => {},
};

function roomState(testRun?: TestRun): RoomStateMessage {
  return {
    type: "room_state",
    roomId: "ABCDEF",
    members: ["Alice"],
    memberStates: [{ name: "Alice", connected: true }],
    currentController: "Alice",
    controlRequests: [],
    files: [{ path: "A/sol.py", content: "print(1)\n" }],
    folders: ["A"],
    activeFilePath: "A/sol.py",
    consoleInput: "",
    stdinMode: "console",
    runHistory: [],
    controlTimeline: [],
    contest: { durationMinutes: 300, startedAt: null, endedAt: null },
    running: testRun?.state === "running",
    serverTime: new Date().toISOString(),
    ...(testRun ? { testRun } : {}),
  };
}

function testCase(overrides: Partial<TestCaseResult> = {}): TestCaseResult {
  return {
    name: "1",
    inputPath: "A/1.in",
    answerPath: "A/1.ans",
    verdict: "accepted",
    exitCode: 0,
    stdout: "3\n",
    stderr: "",
    ...overrides,
  };
}

const run: TestRun = {
  id: "tests_1",
  runner: "Alice",
  solutionPath: "A/sol.py",
  startedAt: new Date().toISOString(),
  state: "running",
  passed: 0,
  total: 2,
  cases: [],
};

/** A stand-in server: it answers the join, then lets the test speak for it. */
async function fakeServer() {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  const received: ClientMessage[] = [];
  let socket: WebSocket | null = null;

  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  server.on("connection", (connection) => {
    socket = connection;
    connection.on("message", (raw) => {
      const message = JSON.parse(raw.toString()) as ClientMessage;

      received.push(message);

      if (message.type === "join_room") {
        connection.send(
          JSON.stringify({
            type: "session",
            roomId: "ABCDEF",
            userName: message.userName,
            sessionToken: "token",
            caps: ["tests"],
          } satisfies ServerMessage)
        );
        connection.send(JSON.stringify(roomState()));
      }
    });
  });

  return {
    serverUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    received,
    send: (message: ServerMessage) => socket?.send(JSON.stringify(message)),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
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

test("the client follows a test run: each test as it finishes, then the room's copy", async () => {
  const server = await fakeServer();
  const client = new RoomClient({ tokens, capabilities: ["tests"] });
  const cases: TestCaseResultMessage[] = [];
  const changes: Array<TestRun | null> = [];

  // Read through a function: an assertion would otherwise narrow the getter's type for good.
  const latest = (): TestRun | null => client.testRun;

  client.onDidReceiveTestCase((message) => cases.push(message));
  client.onDidChangeTestRun((testRun) => changes.push(testRun));

  try {
    await client.connect({ serverUrl: server.serverUrl, roomId: "ABCDEF", userName: "Alice" });

    const join = server.received.find((message) => message.type === "join_room");

    assert.ok(join && join.type === "join_room");
    assert.deepEqual(join.caps, ["tests"]);
    assert.equal(client.can("tests"), true);
    assert.equal(latest(), null);

    // The run starts, as every member sees it in the room state.
    server.send(roomState(run));
    await until(() => latest()?.id === "tests_1", "the run to start");

    // The first test arrives live with all its output.
    const full = testCase({ stdout: "x".repeat(5000) });

    server.send({ type: "test_case_result", runId: "tests_1", index: 0, total: 2, case: full });
    await until(() => latest()?.cases.length === 1, "the first test");
    assert.equal(cases.length, 1);
    assert.equal(latest()?.passed, 1);

    // The room state that ends the run has a shortened copy of that test.
    server.send(
      roomState({
        ...run,
        state: "finished",
        passed: 1,
        finishedAt: new Date().toISOString(),
        cases: [
          testCase({ stdout: "x".repeat(2048) + "\n[... shortened]\n" }),
          testCase({ name: "2", verdict: "wrong_answer", stdout: "4\n" }),
        ],
      })
    );
    await until(() => latest()?.state === "finished", "the run to end");

    assert.equal(latest()?.cases[0].stdout.length, 5000, "the live copy is kept");
    assert.equal(latest()?.cases[1].verdict, "wrong_answer");
    assert.deepEqual(
      changes.map((change) => change && [change.state, change.cases.length]),
      [
        ["running", 0],
        ["running", 1],
        ["finished", 2],
      ]
    );

    // A room update that changes nothing about the run is not a change.
    server.send(roomState(latest() as TestRun));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(changes.length, 3);
  } finally {
    client.disconnect();
    await server.close();
  }
});
