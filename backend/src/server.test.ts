import assert from "assert/strict";
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import test, { after } from "node:test";
import WebSocket from "ws";
import { SERVER_CAPABILITIES } from "./capabilities";
import { createRateLimiter } from "./rateLimit";
import type { RunnerDeps } from "./runJob";
import { getDefaultBuildCache } from "./sandbox/buildCache";
import { DirectExecutor } from "./sandbox/directExecutor";
import type { Executor, OutputStream } from "./sandbox/executor";
import { loadRunnerLimits, type RunnerLimits } from "./sandbox/limits";
import { createRunQueue } from "./sandbox/runQueue";
import { createIcpcServer, type IcpcServer, type IcpcServerOptions } from "./server";
import type {
  ClientMessage,
  ErrorMessage,
  FileUpdatedMessage,
  RoomStateMessage,
  RunOutputMessage,
  RunResultMessage,
  ServerMessage,
  SessionMessage,
  StressProgressMessage,
  TestCaseResultMessage,
} from "./types";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "icpc-server-test-"));
process.env.ICPC_DATA_DIR = dataDir;

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

type TestClient = {
  socket: WebSocket;
  messages: ServerMessage[];
  send: (message: ClientMessage | Record<string, unknown>) => void;
  next: <T extends ServerMessage>(
    predicate: (message: ServerMessage) => boolean,
    label?: string
  ) => Promise<T>;
  state: (predicate?: (state: RoomStateMessage) => boolean) => Promise<RoomStateMessage>;
  error: () => Promise<ErrorMessage>;
  quiet: (ms?: number) => Promise<ServerMessage[]>;
  close: () => Promise<void>;
  closed: Promise<number>;
};

async function withServer(
  options: IcpcServerOptions,
  callback: (context: {
    baseUrl: string;
    icpc: IcpcServer;
    connect: () => Promise<TestClient>;
    createRoom: () => Promise<string>;
    join: (roomId: string, userName: string, sessionToken?: string, caps?: string[]) => Promise<{
      client: TestClient;
      token: string;
      state: RoomStateMessage;
    }>;
  }) => Promise<void>
): Promise<void> {
  const icpc = createIcpcServer({
    frontendDir: null,
    log: () => {},
    heartbeatMs: 0,
    ...options,
  });
  const port = await icpc.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;
  const clients: TestClient[] = [];

  async function connect(): Promise<TestClient> {
    const socket = new WebSocket(`ws://127.0.0.1:${port}`);
    const messages: ServerMessage[] = [];
    const waiters: Array<{
      predicate: (message: ServerMessage) => boolean;
      resolve: (message: ServerMessage) => void;
    }> = [];
    let cursor = 0;

    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString()) as ServerMessage;
      messages.push(message);

      for (let index = 0; index < waiters.length; index++) {
        if (waiters[index].predicate(message)) {
          const [waiter] = waiters.splice(index, 1);
          cursor = messages.length;
          waiter.resolve(message);
          break;
        }
      }
    });

    const closed = new Promise<number>((resolve) => {
      socket.on("close", (code) => resolve(code));
    });

    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });

    function next<T extends ServerMessage>(
      predicate: (message: ServerMessage) => boolean,
      label = "message"
    ): Promise<T> {
      // Messages are consumed in order: each call only looks at what arrived
      // after the previous match.
      for (let index = cursor; index < messages.length; index++) {
        if (predicate(messages[index])) {
          cursor = index + 1;
          return Promise.resolve(messages[index] as T);
        }
      }

      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new Error(
              `Timed out waiting for ${label}. Received: ${JSON.stringify(
                messages.map((message) => message.type)
              )}`
            )
          );
        }, 5000);

        waiters.push({
          predicate,
          resolve: (message) => {
            clearTimeout(timer);
            resolve(message as T);
          },
        });
      });
    }

    const client: TestClient = {
      socket,
      messages,
      closed,
      send: (message) => socket.send(JSON.stringify(message)),
      next,
      state: (predicate = () => true) =>
        next<RoomStateMessage>(
          (message) => message.type === "room_state" && predicate(message),
          "room_state"
        ),
      error: () => next<ErrorMessage>((message) => message.type === "error", "error"),
      quiet: async (ms = 150) => {
        const before = messages.length;
        await new Promise((resolve) => setTimeout(resolve, ms));
        return messages.slice(before);
      },
      close: async () => {
        if (socket.readyState === WebSocket.CLOSED) return;
        socket.close();
        await closed;
      },
    };

    clients.push(client);
    return client;
  }

  async function createRoom(): Promise<string> {
    const response = await fetch(`${baseUrl}/rooms`, { method: "POST" });
    assert.equal(response.status, 201);
    return ((await response.json()) as { roomId: string }).roomId;
  }

  /** Without `caps` the client announces nothing, like one from before the handshake. */
  async function join(roomId: string, userName: string, sessionToken?: string, caps?: string[]) {
    const client = await connect();

    client.send({ type: "join_room", roomId, userName, sessionToken, ...(caps ? { caps } : {}) });

    const session = await client.next<SessionMessage>(
      (message) => message.type === "session",
      "session"
    );
    const state = await client.state((message) =>
      message.members.includes(userName)
    );

    return { client, token: session.sessionToken, state };
  }

  try {
    await callback({ baseUrl, icpc, connect, createRoom, join });
  } finally {
    for (const client of clients) {
      client.socket.terminate();
    }

    await icpc.close();
  }
}

test("three people join with one team code; the first holds control", async () => {
  await withServer({}, async ({ createRoom, join }) => {
    const roomId = await createRoom();

    assert.match(roomId, /^[A-HJKMNP-Z2-9]{6}$/);

    const alice = await join(roomId, "Alice");
    // Codes are forgiving about case, spaces and dashes.
    const bob = await join(`${roomId.slice(0, 3)}-${roomId.slice(3)}`.toLowerCase(), "Bob");
    const carol = await join(` ${roomId} `, "Carol");

    assert.equal(alice.state.currentController, "Alice");
    assert.deepEqual(carol.state.members, ["Alice", "Bob", "Carol"]);
    assert.deepEqual(carol.state.memberStates, [
      { name: "Alice", connected: true },
      { name: "Bob", connected: true },
      { name: "Carol", connected: true },
    ]);
    assert.deepEqual(carol.state.contest, {
      durationMinutes: 300,
      startedAt: null,
      endedAt: null,
    });
    assert.equal(typeof carol.state.serverTime, "string");
    assert.notEqual(alice.token, bob.token);
  });
});

test("joining needs an existing room and a free name", async () => {
  await withServer({}, async ({ connect, createRoom, join }) => {
    const roomId = await createRoom();
    await join(roomId, "Alice");

    const stranger = await connect();

    stranger.send({ type: "join_room", roomId: "ZZZZZZ", userName: "Mallory" });
    assert.equal((await stranger.error()).code, "room_not_found");

    stranger.send({ type: "join_room", roomId, userName: "Alice" });
    assert.equal((await stranger.error()).code, "name_taken");

    stranger.send({ type: "join_room", roomId, userName: "Alice", sessionToken: "guess" });
    assert.equal((await stranger.error()).code, "name_taken");

    stranger.send({ type: "update_file", content: "x" });
    assert.equal((await stranger.error()).code, "not_joined");
  });
});

test("a name in one room does not affect the same name in another room", async () => {
  await withServer({}, async ({ createRoom, join }) => {
    const first = await createRoom();
    const second = await createRoom();
    const aliceOne = await join(first, "Alice");

    await join(second, "Alice");

    aliceOne.client.send({ type: "create_file", path: "a.cpp" });
    const state = await aliceOne.client.state((message) => message.files.length === 1);

    assert.deepEqual(state.members, ["Alice"]);
    assert.equal(state.currentController, "Alice");
  });
});

test("a refresh resumes the same seat and keeps control during the grace period", async () => {
  await withServer({ controllerGraceMs: 60_000 }, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice");
    const bob = await join(roomId, "Bob");

    alice.client.socket.terminate();

    const during = await bob.client.state((state) => !state.members.includes("Alice"));

    assert.equal(during.currentController, "Alice");
    assert.deepEqual(during.memberStates, [
      { name: "Alice", connected: false },
      { name: "Bob", connected: true },
    ]);

    const back = await join(roomId, "Alice", alice.token);

    assert.equal(back.token, alice.token);
    assert.equal(back.state.currentController, "Alice");
    assert.deepEqual(back.state.members, ["Bob", "Alice"]);
  });
});

test("control moves on when the controller stays away past the grace period", async () => {
  await withServer({ controllerGraceMs: 80 }, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice");
    const bob = await join(roomId, "Bob");

    alice.client.socket.terminate();

    const moved = await bob.client.state((state) => state.currentController === "Bob");

    assert.equal(
      moved.controlTimeline[moved.controlTimeline.length - 1]?.type,
      "auto_transferred"
    );

    // The seat is still Alice's: she can come back, now as an observer.
    const back = await join(roomId, "Alice", alice.token);
    assert.equal(back.state.currentController, "Bob");
  });
});

test("leaving frees the name and hands control over immediately", async () => {
  await withServer({ controllerGraceMs: 60_000 }, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice");
    const bob = await join(roomId, "Bob");

    alice.client.send({ type: "leave_room" });

    const state = await bob.client.state((message) => message.currentController === "Bob");
    assert.deepEqual(state.memberStates, [{ name: "Bob", connected: true }]);

    const newAlice = await join(roomId, "Alice");
    assert.notEqual(newAlice.token, alice.token);
  });
});

test("opening the same seat twice keeps only the newest connection", async () => {
  await withServer({}, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const first = await join(roomId, "Alice");
    const second = await join(roomId, "Alice", first.token);

    assert.equal((await first.client.error()).code, "session_replaced");
    assert.equal(await first.client.closed, 4001);
    assert.deepEqual(second.state.members, ["Alice"]);
    assert.equal(second.state.currentController, "Alice");
  });
});

test("only the controller edits; edits reach the others but are not echoed back", async () => {
  await withServer({}, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice");
    const bob = await join(roomId, "Bob");

    bob.client.send({ type: "create_file", path: "b.cpp" });
    assert.equal((await bob.client.error()).code, "not_controller");

    alice.client.send({ type: "create_file", path: "A/main.cpp", content: "// start\n" });
    await alice.client.state((state) => state.activeFilePath === "A/main.cpp");
    alice.client.send({ type: "create_file", path: "notes.txt" });
    await alice.client.state((state) => state.activeFilePath === "notes.txt");
    await bob.client.state((state) => state.files.length === 2);

    // Editing a file by path does not need it to be the active file.
    alice.client.send({ type: "update_file", path: "A/main.cpp", content: "int main(){}\n" });

    const update = await bob.client.next<FileUpdatedMessage>(
      (message) => message.type === "file_updated"
    );

    assert.deepEqual(update, {
      type: "file_updated",
      path: "A/main.cpp",
      content: "int main(){}\n",
      updatedBy: "Alice",
    });
    assert.deepEqual(await alice.client.quiet(), []);

    bob.client.send({ type: "update_file", path: "A/main.cpp", content: "hacked" });
    assert.equal((await bob.client.error()).code, "not_controller");

    alice.client.send({ type: "update_console_input", consoleInput: "1 2\n" });
    await bob.client.next((message) => message.type === "console_input_updated");

    // A late joiner gets the edited content in the full state.
    const carol = await join(roomId, "Carol");
    assert.equal(
      carol.state.files.find((file) => file.path === "A/main.cpp")?.content,
      "int main(){}\n"
    );
    assert.equal(carol.state.consoleInput, "1 2\n");
  });
});

test("room updates tell each editor which of its edits they already include", async () => {
  await withServer({}, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice");
    const bob = await join(roomId, "Bob");

    assert.equal(alice.state.ackSeq, 0);

    alice.client.send({ type: "create_file", path: "a.txt" });
    await alice.client.state((state) => state.files.length === 1);
    await bob.client.state((state) => state.files.length === 1);

    alice.client.send({ type: "update_file", path: "a.txt", content: "one", seq: 1 });
    alice.client.send({ type: "update_console_input", consoleInput: "in", seq: 2 });
    // A refused edit is not acknowledged: the server does not have it.
    alice.client.send({ type: "update_file", path: "missing.txt", content: "x", seq: 3 });
    await alice.client.error();

    bob.client.send({ type: "request_control" });

    const forAlice = await alice.client.state((state) => state.controlRequests.length === 1);
    const forBob = await bob.client.state((state) => state.controlRequests.length === 1);

    assert.equal(forAlice.ackSeq, 2);
    assert.equal(forAlice.files[0].content, "one");
    // The acknowledgement is per connection: Bob has sent no edits.
    assert.equal(forBob.ackSeq, 0);

    alice.client.send({ type: "update_file", path: "a.txt", content: "bad", seq: -1 });
    assert.equal((await alice.client.error()).code, "invalid_message");

    // A new connection for the same seat starts counting again.
    const again = await join(roomId, "Alice", alice.token);
    assert.equal(again.state.ackSeq, 0);
  });
});

test("control request, approval and rejection", async () => {
  await withServer({}, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice");
    const bob = await join(roomId, "Bob");

    bob.client.send({ type: "request_control" });
    await alice.client.state((state) => state.controlRequests.includes("Bob"));

    bob.client.send({ type: "approve_control", targetUserName: "Bob" });
    await bob.client.error();

    alice.client.send({ type: "approve_control", targetUserName: "Bob" });
    const state = await bob.client.state((message) => message.currentController === "Bob");

    assert.deepEqual(state.controlRequests, []);

    alice.client.send({ type: "create_file", path: "x.cpp" });
    assert.equal((await alice.client.error()).code, "not_controller");
  });
});

test("any member can set and run the contest clock", async () => {
  await withServer({}, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice");
    const bob = await join(roomId, "Bob");

    // Bob is an observer of the workspace, but the clock belongs to everyone.
    bob.client.send({ type: "contest_configure", durationMinutes: 2 * 24 * 60 + 30 });
    const configured = await alice.client.state(
      (state) => state.contest.durationMinutes === 2910
    );
    assert.equal(configured.contest.startedAt, null);

    bob.client.send({ type: "contest_configure", durationMinutes: 0 });
    assert.match((await bob.client.error()).message, /Contest length/);

    bob.client.send({ type: "contest_start" });
    const started = await alice.client.state((state) => state.contest.startedAt !== null);
    assert.equal(started.contest.durationMinutes, 2910);

    bob.client.send({ type: "contest_start" });
    assert.match((await bob.client.error()).message, /already running/);

    alice.client.send({ type: "contest_end" });
    await bob.client.state((state) => state.contest.endedAt !== null);

    alice.client.send({ type: "contest_reset" });
    const reset = await bob.client.state((state) => state.contest.startedAt === null);
    assert.equal(reset.contest.durationMinutes, 2910);

    bob.client.send({ type: "problem_update", label: "A", patch: { status: "solved" } });
    assert.equal((await bob.client.error()).code, "invalid_message");
  });
});

test("the handshake: clients may announce features; old and new clients both join", async () => {
  await withServer({}, async ({ connect, createRoom, join }) => {
    const roomId = await createRoom();
    // A client from before the handshake announces nothing and still joins.
    const legacy = await join(roomId, "Legacy");

    assert.equal(legacy.state.members.includes("Legacy"), true);

    // A newer client announces itself and features this server may not know.
    const modern = await connect();

    modern.send({
      type: "join_room",
      roomId,
      userName: "Modern",
      caps: ["a-feature-from-the-future"],
      client: { app: "test", version: "9.9.9" },
    });

    const session = await modern.next<SessionMessage>(
      (message) => message.type === "session",
      "session"
    );

    // The server lists what it supports, never names it does not know.
    assert.deepEqual(session.caps, [...SERVER_CAPABILITIES]);
    assert.equal(session.caps?.includes("a-feature-from-the-future" as never), false);
    await modern.state((state) => state.members.includes("Modern"));

    // A malformed announcement is refused like any other malformed message.
    const broken = await connect();

    broken.send({ type: "join_room", roomId, userName: "Broken", caps: "everything" });
    assert.equal((await broken.error()).code, "invalid_message");
  });
});

test("malformed and oversized input is refused without breaking the connection", async () => {
  await withServer({}, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice");

    alice.client.socket.send("not json");
    assert.equal((await alice.client.error()).code, "invalid_message");

    alice.client.send({ type: "update_file", content: 42 });
    assert.equal((await alice.client.error()).code, "invalid_message");

    alice.client.send({ type: "create_file", path: "../escape.cpp" });
    await alice.client.error();

    alice.client.send({ type: "create_file", path: "big.txt" });
    await alice.client.state((state) => state.files.length === 1);
    alice.client.send({
      type: "update_file",
      path: "big.txt",
      content: "x".repeat(300 * 1024),
    });
    assert.match((await alice.client.error()).message, /too large/);

    alice.client.send({ type: "create_file", path: "still-works.txt" });
    await alice.client.state((state) => state.files.length === 2);
  });
});

test("rooms survive everyone leaving and a server restart", async () => {
  let roomId = "";
  let aliceToken = "";

  await withServer({}, async ({ createRoom, join }) => {
    roomId = await createRoom();

    const alice = await join(roomId, "Alice");
    aliceToken = alice.token;

    alice.client.send({ type: "create_file", path: "main.py", content: "print(1)\n" });
    await alice.client.state((state) => state.files.length === 1);
    alice.client.send({ type: "contest_start" });
    await alice.client.state((state) => state.contest.startedAt !== null);
    await alice.client.close();
  });

  const saved = fs.readFileSync(path.join(dataDir, "rooms", `${roomId}.json`), "utf8");
  assert.equal(saved.includes(aliceToken), false, "raw tokens must not be stored");

  await withServer({}, async ({ connect, join }) => {
    const impostor = await connect();

    impostor.send({ type: "join_room", roomId, userName: "Alice" });
    assert.equal((await impostor.error()).code, "name_taken");

    const alice = await join(roomId, "Alice", aliceToken);

    assert.equal(alice.state.currentController, "Alice");
    assert.equal(alice.state.files[0].content, "print(1)\n");
    assert.notEqual(alice.state.contest.startedAt, null);
  });
});

const hasGcc =
  process.platform !== "win32" && spawnSync("which", ["gcc"], { stdio: "ignore" }).status === 0;

test("a room's compiled programs are deleted when the room unloads", { skip: !hasGcc }, async () => {
  await withServer({}, async ({ icpc, createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice");
    const cacheRoot = getDefaultBuildCache().root;

    alice.client.send({ type: "create_file", path: "main.c", content: "int main(void) { return 0; }\n" });
    await alice.client.state((state) => state.files.length === 1);
    alice.client.send({ type: "run_code", activeFilePath: "main.c" });

    const result = await alice.client.next<RunResultMessage>(
      (message) =>
        message.type === "run_result" && message.status !== "queued" && message.status !== "running",
      "run_result"
    );

    assert.equal(result.status, "ok", result.output);
    assert.equal(fs.readdirSync(cacheRoot).length, 1, "kept while the room is loaded");

    await alice.client.close();

    for (let waited = 0; icpc.rooms[roomId] && waited < 2000; waited += 20) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    assert.equal(icpc.rooms[roomId], undefined, "the room unloaded");
    assert.deepEqual(fs.readdirSync(cacheRoot), []);
  });
});

/** A runner that starts no process: every program prints the sum of the numbers it reads. */
function summingRunner(): RunnerDeps {
  const limits = loadRunnerLimits({});
  const executor: Executor = {
    mode: "nsjail",
    sandboxed: true,
    paths: () => ({ ws: "/box", build: "/build" }),
    exec: async (req) => ({
      stdout: `${(req.stdin || "")
        .split(/\s+/)
        .filter(Boolean)
        .reduce((total, value) => total + Number(value), 0)}\n`,
      stderr: "",
      exitCode: 0,
      signal: null,
      verdict: "ok",
      wallTimeMs: 5,
      cpuTimeMs: 3,
      memoryKb: 1024,
      outputTruncated: false,
    }),
  };

  return { executor, limits, queue: createRunQueue(limits), workDir: dataDir, buildCache: null };
}

const sampleFiles = [
  { path: "A/sol.py", content: "print(sum(map(int, input().split())))\n" },
  { path: "A/1.in", content: "1 2\n" },
  { path: "A/1.ans", content: "3\n" },
  { path: "A/2.in", content: "2 2\n" },
  { path: "A/2.ans", content: "5\n" },
];

const isFinalResult = (message: ServerMessage) =>
  message.type === "run_result" && message.status !== "queued" && message.status !== "running";

test("only the controller can run the tests", async () => {
  await withServer({ runner: summingRunner() }, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice", undefined, ["tests"]);
    const bob = await join(roomId, "Bob", undefined, ["tests"]);

    for (const file of sampleFiles) alice.client.send({ type: "create_file", ...file });
    await bob.client.state((state) => state.files.length === sampleFiles.length);

    bob.client.send({ type: "run_tests", activeFilePath: "A/sol.py" });

    const error = await bob.client.error();

    assert.equal(error.code, "not_controller");
    assert.equal(error.message, "Only controller can run tests");
    assert.equal(bob.client.messages.some((message) => message.type === "test_case_result"), false);
  });
});

test("everyone with the tests feature sees each test finish; older clients get the summary", async () => {
  await withServer({ runner: summingRunner() }, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice", undefined, ["tests"]);
    const bob = await join(roomId, "Bob", undefined, ["tests"]);
    // Carol's client announced nothing: it predates the feature.
    const carol = await join(roomId, "Carol");

    for (const file of sampleFiles) alice.client.send({ type: "create_file", ...file });
    alice.client.send({ type: "create_file", path: "notes.txt" });
    await carol.client.state((state) => state.activeFilePath === "notes.txt");

    alice.client.send({ type: "run_tests", activeFilePath: "A/sol.py" });

    // The room shows the run, and its solution as the active file, as it starts.
    const started = await carol.client.state((state) => state.running);

    assert.equal(started.activeFilePath, "A/sol.py");
    assert.equal(started.testRun?.state, "running");
    assert.equal(started.testRun?.total, 2);
    assert.deepEqual(started.testRun?.cases, []);

    for (const member of [alice, bob]) {
      const first = await member.client.next<TestCaseResultMessage>(
        (message) => message.type === "test_case_result",
        "the first test"
      );
      const second = await member.client.next<TestCaseResultMessage>(
        (message) => message.type === "test_case_result",
        "the second test"
      );

      assert.deepEqual(
        [first.index, first.total, first.case.name, first.case.verdict],
        [0, 2, "1", "accepted"]
      );
      assert.deepEqual(
        [second.index, second.case.name, second.case.verdict, second.case.firstDifference?.actual],
        [1, "2", "wrong_answer", "4"]
      );
      assert.equal(first.runId, started.testRun?.id);

      // The summary comes after the tests.
      const result = await member.client.next<RunResultMessage>(isFinalResult, "run_result");

      assert.equal(result.status, "ok");
      assert.equal(result.kind, "tests");
    }

    const summary = await carol.client.next<RunResultMessage>(isFinalResult, "run_result");

    assert.equal(summary.status, "ok");
    assert.match(summary.output, /^\[Tests by Alice: 1 of 2 passed\]/);
    assert.match(summary.output, /Line 1: expected "5", found "4"\./);

    const finished = await carol.client.state((state) => !state.running);

    assert.equal(finished.testRun?.state, "finished");
    assert.deepEqual([finished.testRun?.passed, finished.testRun?.total], [1, 2]);
    assert.deepEqual(
      finished.testRun?.cases.map((testCase) => testCase.verdict),
      ["accepted", "wrong_answer"]
    );
    assert.equal(finished.runHistory.length, 1);
    assert.equal(finished.runHistory[0].kind, "tests");
    assert.equal(finished.runHistory[0].summary, "1/2 passed");
    assert.equal(
      carol.client.messages.some((message) => message.type === "test_case_result"),
      false,
      "a client without the feature is sent none of its messages"
    );

    // Whoever joins later finds the latest results in the room state.
    const dave = await join(roomId, "Dave", undefined, ["tests"]);

    assert.equal(dave.state.testRun?.id, started.testRun?.id);
    assert.equal(dave.state.testRun?.cases[1].firstDifference?.expected, "5");
  });
});

test("without tests, only the sender is told why, and nothing changes", async () => {
  await withServer({ runner: summingRunner() }, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice", undefined, ["tests"]);
    const bob = await join(roomId, "Bob", undefined, ["tests"]);

    alice.client.send({ type: "create_file", path: "B/sol.py", content: "print(1)\n" });
    alice.client.send({ type: "create_file", path: "notes.txt" });
    await bob.client.state((state) => state.activeFilePath === "notes.txt");

    alice.client.send({ type: "run_tests", activeFilePath: "B/sol.py" });

    const refused = await alice.client.next<RunResultMessage>(isFinalResult, "run_result");

    assert.equal(refused.status, "rejected");
    assert.equal(refused.kind, "tests");
    assert.match(refused.output, /No tests next to B\/sol\.py\. Add tests to B: 1\.in/);
    assert.deepEqual(await bob.client.quiet(), []);

    // The active file did not move to the file that could not be tested.
    bob.client.send({ type: "request_control" });

    const state = await alice.client.state((message) => message.controlRequests.includes("Bob"));

    assert.equal(state.activeFilePath, "notes.txt");
    assert.equal(state.testRun, undefined);
  });
});

/**
 * A runner whose programs print the sum of their input, except where
 * `blocks(stdin)` says so: those run until they are stopped and are then
 * killed. `started` lists the input of every program that started.
 */
function stoppableRunner(blocks: (stdin: string) => boolean, overrides: Partial<RunnerLimits> = {}) {
  const limits = { ...loadRunnerLimits({}), ...overrides };
  const started: string[] = [];
  const stopped: string[] = [];
  const executor: Executor = {
    mode: "nsjail",
    sandboxed: true,
    paths: () => ({ ws: "/box", build: "/build" }),
    exec: async (req) => {
      const stdin = req.stdin || "";

      started.push(stdin);

      if (!blocks(stdin)) {
        const total = stdin
          .split(/\s+/)
          .filter(Boolean)
          .reduce((sum, value) => sum + Number(value), 0);

        return { stdout: `${total}\n`, stderr: "", exitCode: 0, signal: null, verdict: "ok", wallTimeMs: 5, outputTruncated: false };
      }

      await new Promise<void>((resolve) => {
        if (req.signal?.aborted) resolve();
        req.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      stopped.push(stdin);

      return {
        stdout: "so far\n",
        stderr: "",
        exitCode: null,
        signal: "SIGKILL",
        verdict: "runtime_error",
        wallTimeMs: 1500,
        outputTruncated: false,
        stopped: true,
      };
    },
  };

  return {
    runner: { executor, limits, queue: createRunQueue(limits), workDir: dataDir, buildCache: null } satisfies RunnerDeps,
    started,
    stopped,
  };
}

const forever = "while True:\n    pass\n";

test("the controller stops a run; an observer cannot; everyone sees it was stopped", async () => {
  const { runner, stopped } = stoppableRunner((stdin) => stdin === "forever");

  await withServer({ runner }, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice", undefined, ["tests", "stop"]);
    const bob = await join(roomId, "Bob", undefined, ["tests", "stop"]);
    // Carol's client predates stopping: it only gets the result.
    const carol = await join(roomId, "Carol");

    assert.deepEqual(alice.state.currentController, "Alice");
    alice.client.send({ type: "create_file", path: "loop.py", content: forever });
    alice.client.send({ type: "update_console_input", consoleInput: "forever" });
    await carol.client.next((message) => message.type === "console_input_updated", "the input");
    alice.client.send({ type: "run_code", activeFilePath: "loop.py" });
    await bob.client.state((state) => state.running);

    bob.client.send({ type: "stop_run" });

    const refused = await bob.client.error();

    assert.equal(refused.code, "not_controller");
    assert.equal(refused.message, "Only controller can stop a run");
    assert.deepEqual(stopped, [], "the run goes on");

    alice.client.send({ type: "stop_run" });

    for (const member of [alice, bob, carol]) {
      const result = await member.client.next<RunResultMessage>(isFinalResult, "run_result");

      assert.equal(result.status, "runtime_error");
      assert.equal(result.stopped, true);
      assert.equal(result.runner, "Alice");
      assert.match(result.output, /^\[Stopped by Alice\]\nThe program was stopped after 1\.5 seconds\.\n/);
      assert.match(result.output, /stdout:\nso far\n/);
    }

    const after = await carol.client.state((state) => !state.running);

    assert.equal(after.runHistory.length, 1);
    assert.equal(after.runHistory[0].stopped, true);
    assert.equal(after.runHistory[0].status, "runtime_error");
    assert.deepEqual(stopped, ["forever"]);

    // A stop with nothing running has nothing to do and says nothing.
    alice.client.send({ type: "stop_run" });
    assert.deepEqual(await alice.client.quiet(), []);
  });
});

test("a run stopped while it waits for a runner never starts; the run ahead goes on", async () => {
  const { runner, started } = stoppableRunner((stdin) => stdin === "forever", {
    maxConcurrent: 1,
    queueMax: 4,
  });

  await withServer({ runner }, async ({ createRoom, join }) => {
    const first = await createRoom();
    const second = await createRoom();
    const alice = await join(first, "Alice", undefined, ["stop"]);
    const bob = await join(second, "Bob", undefined, ["stop"]);

    alice.client.send({ type: "create_file", path: "loop.py", content: forever });
    alice.client.send({ type: "update_console_input", consoleInput: "forever" });
    await alice.client.state((state) => state.files.length === 1);
    alice.client.send({ type: "run_code", activeFilePath: "loop.py" });
    await alice.client.state((state) => state.running);

    bob.client.send({ type: "create_file", path: "sum.py", content: "print(1)\n" });
    await bob.client.state((state) => state.files.length === 1);
    bob.client.send({ type: "run_code", activeFilePath: "sum.py" });
    await bob.client.next<RunResultMessage>(
      (message) => message.type === "run_result" && message.status === "queued",
      "the queued run"
    );

    bob.client.send({ type: "stop_run" });

    const refused = await bob.client.next<RunResultMessage>(isFinalResult, "run_result");

    assert.equal(refused.status, "rejected");
    assert.equal(refused.stopped, true);
    assert.equal(
      refused.output,
      "[Stopped by Bob]\nThe run was stopped while it waited for a free runner.\n"
    );
    assert.equal((await bob.client.state((state) => !state.running)).runHistory.length, 0);
    assert.deepEqual(started, ["forever"], "Bob's program never started");

    alice.client.send({ type: "stop_run" });

    const result = await alice.client.next<RunResultMessage>(isFinalResult, "run_result");

    assert.equal(result.stopped, true);
    assert.equal(runner.queue.active, 0);
    assert.equal(runner.queue.waiting, 0);
  });
});

test("stopping a test run keeps the tests that finished; the others are not run", async () => {
  const { runner } = stoppableRunner((stdin) => stdin === "2 2\n");

  await withServer({ runner }, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice", undefined, ["tests", "stop"]);

    for (const file of sampleFiles) alice.client.send({ type: "create_file", ...file });
    await alice.client.state((state) => state.files.length === sampleFiles.length);
    alice.client.send({ type: "run_tests", activeFilePath: "A/sol.py" });

    const first = await alice.client.next<TestCaseResultMessage>(
      (message) => message.type === "test_case_result",
      "the first test"
    );

    assert.equal(first.case.verdict, "accepted");
    alice.client.send({ type: "stop_run" });

    const result = await alice.client.next<RunResultMessage>(isFinalResult, "run_result");

    assert.equal(result.kind, "tests");
    assert.equal(result.status, "runtime_error");
    assert.equal(result.stopped, true);
    assert.match(result.output, /^\[Stopped by Alice\]\n1 of 2 tests ran, 1 passed\.\n/);

    const finished = await alice.client.state((state) => !state.running);

    assert.equal(finished.testRun?.state, "finished");
    assert.equal(finished.testRun?.stopped, true);
    assert.deepEqual(
      finished.testRun?.cases.map((testCase) => testCase.verdict),
      ["accepted", "not_run"]
    );
    assert.equal(
      alice.client.messages.filter((message) => message.type === "test_case_result").length,
      1
    );
  });
});

test("a run is stopped when everyone has left the room", async () => {
  const { runner, stopped } = stoppableRunner((stdin) => stdin === "forever");
  let roomId = "";
  let token = "";

  await withServer({ runner }, async ({ icpc, createRoom, join }) => {
    roomId = await createRoom();

    const alice = await join(roomId, "Alice", undefined, ["stop"]);

    token = alice.token;
    alice.client.send({ type: "create_file", path: "loop.py", content: forever });
    alice.client.send({ type: "update_console_input", consoleInput: "forever" });
    await alice.client.state((state) => state.files.length === 1);
    alice.client.send({ type: "run_code", activeFilePath: "loop.py" });
    await alice.client.state((state) => state.running);

    // The connection drops; nobody is left to see the result.
    alice.client.socket.terminate();

    for (let waited = 0; icpc.rooms[roomId] && waited < 3000; waited += 20) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    assert.deepEqual(stopped, ["forever"]);
    assert.equal(icpc.rooms[roomId], undefined, "the room unloads once the run has ended");

    // Coming back, the history says what happened.
    const back = await join(roomId, "Alice", token);

    assert.equal(back.state.running, false);
    assert.equal(back.state.runHistory.length, 1);
    assert.equal(back.state.runHistory[0].stopped, true);
    assert.match(back.state.runHistory[0].output, /^\[Stopped because everyone left the room\]/);
  });
});

/**
 * A runner whose program prints what `script` says, through the live output
 * callback, and then exits with all of it as its output.
 */
function printingRunner(script: (print: (stream: OutputStream, text: string) => void) => Promise<void>) {
  const limits = loadRunnerLimits({});
  const executor: Executor = {
    mode: "nsjail",
    sandboxed: true,
    paths: () => ({ ws: "/box", build: "/build" }),
    exec: async (req) => {
      const printed = { stdout: "", stderr: "" };

      await script((stream, text) => {
        printed[stream] += text;
        req.onOutput?.(stream, text);
      });

      return { ...printed, exitCode: 0, signal: null, verdict: "ok", wallTimeMs: 5, outputTruncated: false };
    },
  };

  return { executor, limits, queue: createRunQueue(limits), workDir: dataDir, buildCache: null } satisfies RunnerDeps;
}

const isRunOutput = (message: ServerMessage): message is RunOutputMessage => message.type === "run_output";

test("a run's output reaches every member with live output while it runs, in order", async () => {
  const runner = printingRunner(async (print) => {
    // Printed within one batch: sent together.
    print("stdout", "one\n");
    print("stdout", "two\n");
    // The first batch goes out after 100 ms.
    await new Promise((resolve) => setTimeout(resolve, 150));
    print("stderr", "careful\n");
    print("stdout", "three\n");
  });

  await withServer({ runner }, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice", undefined, ["live_output"]);
    const bob = await join(roomId, "Bob", undefined, ["stop", "live_output"]);
    // Carol's client predates live output: it gets the results only.
    const carol = await join(roomId, "Carol");

    alice.client.send({ type: "create_file", path: "steps.py", content: "print('steps')\n" });
    await carol.client.state((state) => state.files.length === 1);
    alice.client.send({ type: "run_code", activeFilePath: "steps.py" });

    for (const member of [alice, bob, carol]) {
      const running = await member.client.next<RunResultMessage>(
        (message) => message.type === "run_result" && message.status === "running",
        "the running result"
      );
      const result = await member.client.next<RunResultMessage>(isFinalResult, "run_result");
      const live = member.client.messages.filter(isRunOutput);

      assert.equal(result.status, "ok");
      assert.match(result.output, /stdout:\none\ntwo\nthree\n/);
      assert.ok(running.runId, "every result of the run names it");
      assert.equal(result.runId, running.runId);

      if (member === carol) {
        assert.deepEqual(live, [], "a client that announced nothing is sent no live output");
        continue;
      }

      assert.deepEqual(
        live.map((message) => [message.runId, message.stream, message.data, message.reset]),
        [
          [running.runId, "stdout", "one\ntwo\n", undefined],
          [running.runId, "stderr", "careful\n", undefined],
          [running.runId, "stdout", "three\n", undefined],
        ]
      );

      // The final result comes after the last of the live output.
      const order = member.client.messages.filter((message) => isRunOutput(message) || isFinalResult(message));

      assert.equal(order[order.length - 1], result);
    }
  });
});

test("a member who joins while a program runs gets its output so far, then the rest", async () => {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runner = printingRunner(async (print) => {
    print("stdout", "first\n");
    print("stderr", "note\n");
    await released;
    print("stdout", "second\n");
  });

  await withServer({ runner }, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice", undefined, ["live_output"]);

    alice.client.send({ type: "create_file", path: "slow.py", content: "print('slow')\n" });
    await alice.client.state((state) => state.files.length === 1);
    alice.client.send({ type: "run_code", activeFilePath: "slow.py" });
    await alice.client.next((message) => isRunOutput(message) && message.stream === "stderr", "the first batch");

    const dave = await join(roomId, "Dave", undefined, ["live_output"]);
    // Erin's client predates live output: nothing is replayed to it.
    const erin = await join(roomId, "Erin");
    const running = await dave.client.next<RunResultMessage>(
      (message) => message.type === "run_result",
      "the run's latest result"
    );

    assert.equal(running.status, "running");
    assert.equal(running.runner, "Alice");

    const replayed = [
      await dave.client.next<RunOutputMessage>(isRunOutput, "the stdout so far"),
      await dave.client.next<RunOutputMessage>(isRunOutput, "the stderr so far"),
    ];

    assert.deepEqual(
      replayed.map((message) => [message.runId, message.stream, message.data, message.reset]),
      [
        [running.runId, "stdout", "first\n", true],
        [running.runId, "stderr", "note\n", true],
      ]
    );

    release();

    const more = await dave.client.next<RunOutputMessage>(isRunOutput, "the rest");

    assert.deepEqual([more.stream, more.data, more.reset], ["stdout", "second\n", undefined]);

    const result = await dave.client.next<RunResultMessage>(isFinalResult, "run_result");

    assert.equal(result.runId, running.runId);
    await erin.client.next(isFinalResult, "Erin's result");
    assert.equal(erin.client.messages.some(isRunOutput), false);
    assert.equal(
      erin.client.messages.some((message) => message.type === "run_result" && message.status === "running"),
      false
    );

    // Once the run has ended, there is nothing to catch up on.
    const frank = await join(roomId, "Frank", undefined, ["live_output"]);

    assert.deepEqual(await frank.client.quiet(), []);
  });
});

/**
 * A runner for stress tests: the generator prints its seed, the brute force
 * doubles it, and the solution does too, except for `wrongFrom` and above.
 * Each program takes `delayMs`, and the brute force waits for a stop on
 * `blockOn`.
 */
function stressRunner(options: { wrongFrom?: number; delayMs?: number; blockOn?: number } = {}) {
  const limits = loadRunnerLimits({});
  const executor: Executor = {
    mode: "nsjail",
    sandboxed: true,
    paths: () => ({ ws: "/box", build: "/build" }),
    exec: async (req) => {
      const name = path.posix.basename(req.argv[1] || "");
      const stdin = Number(req.stdin || "");
      const done = (stdout: string) => ({
        stdout,
        stderr: "",
        exitCode: 0,
        signal: null,
        verdict: "ok" as const,
        wallTimeMs: 5,
        outputTruncated: false,
      });

      if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));

      if (name === "gen.py") return done(`${req.argv[2]}\n`);

      if (name === "brute.py" && stdin === options.blockOn) {
        await new Promise<void>((resolve) => req.signal?.addEventListener("abort", () => resolve(), { once: true }));
        return { ...done(""), verdict: "runtime_error" as const, exitCode: null, signal: "SIGKILL", stopped: true };
      }

      const wrong = name === "sol.py" && options.wrongFrom !== undefined && stdin >= options.wrongFrom;

      return done(`${stdin * 2 + (wrong ? 1 : 0)}\n`);
    },
  };

  return { executor, limits, queue: createRunQueue(limits), workDir: dataDir, buildCache: null } satisfies RunnerDeps;
}

const stressFiles = [
  { path: "A/sol.py", content: "solution" },
  { path: "A/gen.py", content: "generator" },
  { path: "A/brute.py", content: "brute force" },
];

test("only the controller can start a stress test", async () => {
  await withServer({ runner: stressRunner() }, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice", undefined, ["stress"]);
    const bob = await join(roomId, "Bob", undefined, ["stress"]);

    for (const file of stressFiles) alice.client.send({ type: "create_file", ...file });
    await bob.client.state((state) => state.files.length === stressFiles.length);

    bob.client.send({ type: "stress_start", solutionPath: "A/sol.py" });

    const error = await bob.client.error();

    assert.equal(error.code, "not_controller");
    assert.equal(error.message, "Only controller can run a stress test");

    // Malformed requests are refused before anything else.
    alice.client.send({ type: "stress_start", seed: 1.5 });
    assert.equal((await alice.client.error()).code, "invalid_message");
    alice.client.send({ type: "stress_start", budgetMs: -1 });
    assert.equal((await alice.client.error()).code, "invalid_message");
  });
});

test("everyone with the stress feature follows a stress test; older clients get the summary", async () => {
  await withServer({ runner: stressRunner({ wrongFrom: 140, delayMs: 3 }) }, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice", undefined, ["tests", "stop", "stress"]);
    const bob = await join(roomId, "Bob", undefined, ["stress"]);
    // Carol's client predates stress tests.
    const carol = await join(roomId, "Carol");

    for (const file of stressFiles) alice.client.send({ type: "create_file", ...file });
    alice.client.send({ type: "create_file", path: "notes.txt" });
    await carol.client.state((state) => state.activeFilePath === "notes.txt");

    alice.client.send({ type: "stress_start", solutionPath: "A/sol.py", seed: 100, budgetMs: 25_000 });

    // The room shows the search, and its solution as the active file, as it starts.
    const started = await carol.client.state((state) => state.running);

    assert.equal(started.activeFilePath, "A/sol.py");
    assert.equal(started.stressRun?.outcome, "running");
    assert.deepEqual(
      [started.stressRun?.generatorPath, started.stressRun?.brutePath, started.stressRun?.seed],
      ["A/gen.py", "A/brute.py", 100]
    );

    for (const member of [alice, bob]) {
      const progress = await member.client.next<StressProgressMessage>(
        (message) => message.type === "stress_progress",
        "progress"
      );

      assert.equal(progress.runId, started.stressRun?.id);
      assert.ok(progress.iterations > 0);

      const result = await member.client.next<RunResultMessage>(isFinalResult, "run_result");

      assert.equal(result.kind, "stress");
      assert.equal(result.status, "ok");
    }

    const summary = await carol.client.next<RunResultMessage>(isFinalResult, "run_result");

    assert.match(summary.output, /^\[Stress test by Alice: the outputs differ on seed 140\]\n/);
    assert.equal(
      carol.client.messages.some((message) => message.type === "stress_progress"),
      false,
      "a client without the feature is sent none of its messages"
    );

    const finished = await carol.client.state((state) => !state.running);
    const run = finished.stressRun;

    assert.equal(run?.outcome, "difference");
    assert.equal(run?.failingSeed, 140);
    assert.equal(run?.iterations, 41);
    assert.deepEqual(run?.savedPaths, ["A/stress.in", "A/stress.ans", "A/stress.out"]);
    assert.equal(finished.files.find((file) => file.path === "A/stress.in")?.content, "140\n");
    assert.equal(finished.files.find((file) => file.path === "A/stress.ans")?.content, "280\n");
    assert.equal(finished.runHistory[finished.runHistory.length - 1]?.kind, "stress");
    assert.equal(finished.runHistory[finished.runHistory.length - 1]?.summary, "difference at seed 140");

    // Whoever joins later finds the result in the room state.
    const dave = await join(roomId, "Dave", undefined, ["stress"]);

    assert.equal(dave.state.stressRun?.id, run?.id);
  });
});

test("a stress test without a generator is refused to the sender only, and nothing changes", async () => {
  await withServer({ runner: stressRunner() }, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice", undefined, ["stress"]);
    const bob = await join(roomId, "Bob", undefined, ["stress"]);

    alice.client.send({ type: "create_file", path: "B/sol.py", content: "print(1)\n" });
    alice.client.send({ type: "create_file", path: "B/brute.py", content: "print(1)\n" });
    alice.client.send({ type: "create_file", path: "notes.txt" });
    await bob.client.state((state) => state.activeFilePath === "notes.txt");

    alice.client.send({ type: "stress_start", solutionPath: "B/sol.py" });

    const refused = await alice.client.next<RunResultMessage>(isFinalResult, "run_result");

    assert.equal(refused.status, "rejected");
    assert.equal(refused.kind, "stress");
    assert.match(refused.output, /No generator next to B\/sol\.py\. Add one to B, such as gen\.py/);
    assert.deepEqual(await bob.client.quiet(), []);

    bob.client.send({ type: "request_control" });

    const state = await alice.client.state((message) => message.controlRequests.includes("Bob"));

    assert.equal(state.activeFilePath, "notes.txt");
    assert.equal(state.stressRun, undefined);
  });
});

test("Stop ends a stress test, and the room says how far it got", async () => {
  await withServer({ runner: stressRunner({ blockOn: 103 }) }, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice", undefined, ["stop", "stress"]);

    for (const file of stressFiles) alice.client.send({ type: "create_file", ...file });
    await alice.client.state((state) => state.files.length === stressFiles.length);
    alice.client.send({ type: "stress_start", solutionPath: "A/sol.py", seed: 100 });
    await alice.client.state((state) => state.running);

    // Let it reach the seed it hangs on.
    await new Promise((resolve) => setTimeout(resolve, 200));
    alice.client.send({ type: "stop_run" });

    const result = await alice.client.next<RunResultMessage>(isFinalResult, "run_result");

    assert.equal(result.stopped, true);
    assert.match(result.output, /^\[Stopped by Alice\]\nStress test: no difference in 3 runs before it was stopped\.\n/);

    const finished = await alice.client.state((state) => !state.running);

    assert.equal(finished.stressRun?.outcome, "stopped");
    assert.equal(finished.stressRun?.iterations, 3);
  });
});

const hasPython = spawnSync(process.platform === "win32" ? "python" : "python3", ["--version"]).status === 0;

/** Real programs without a sandbox, with a one-second time limit. */
function directRunner(): RunnerDeps {
  const limits = loadRunnerLimits({ RUN_TIME_LIMIT_MS: "1000" });

  return { executor: new DirectExecutor(), limits, queue: createRunQueue(limits), workDir: dataDir, buildCache: null };
}

const interactiveFiles = [
  // The interactor thinks of the number in the test's input file.
  {
    path: "I/interactor.py",
    content: [
      "import sys",
      "secret = int(open(sys.argv[1]).read())",
      "while True:",
      "    line = sys.stdin.readline()",
      "    if not line:",
      "        print('no guess', file=sys.stderr)",
      "        sys.exit(1)",
      "    guess = int(line)",
      "    if guess == secret:",
      "        sys.exit(0)",
      "    print('higher' if guess < secret else 'lower', flush=True)",
      "",
    ].join("\n"),
  },
  // Counts up from 1, which is right only while the number is small.
  {
    path: "I/sol.py",
    content: [
      "import sys",
      "for guess in range(1, 4):",
      "    print(guess, flush=True)",
      "    if not sys.stdin.readline():",
      "        break",
      "",
    ].join("\n"),
  },
  { path: "I/1.in", content: "2\n" },
  { path: "I/2.in", content: "9\n" },
];

test("an interactive run: the controller starts it, everyone sees the verdicts and conversations", { skip: !hasPython, timeout: 30_000 }, async () => {
  await withServer({ runner: directRunner() }, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice", undefined, ["tests", "interactive"]);
    const bob = await join(roomId, "Bob", undefined, ["tests"]);
    // Carol's client predates tests: it gets the summary.
    const carol = await join(roomId, "Carol");

    for (const file of interactiveFiles) alice.client.send({ type: "create_file", ...file });
    await carol.client.state((state) => state.files.length === interactiveFiles.length);

    bob.client.send({ type: "run_interactive", activeFilePath: "I/sol.py" });

    const refused = await bob.client.error();

    assert.equal(refused.code, "not_controller");
    assert.equal(refused.message, "Only controller can run interactive tests");

    alice.client.send({ type: "run_interactive", activeFilePath: "I/sol.py" });

    const started = await carol.client.state((state) => state.running);

    assert.equal(started.activeFilePath, "I/sol.py");
    assert.equal(started.testRun?.interactorPath, "I/interactor.py");
    assert.equal(started.testRun?.total, 2);

    for (const member of [alice, bob]) {
      const first = await member.client.next<TestCaseResultMessage>(
        (message) => message.type === "test_case_result",
        "the first test"
      );
      const second = await member.client.next<TestCaseResultMessage>(
        (message) => message.type === "test_case_result",
        "the second test"
      );

      assert.equal(first.case.verdict, "accepted");
      assert.deepEqual(first.case.transcript, [
        { from: "solution", text: "1" },
        { from: "interactor", text: "higher" },
        { from: "solution", text: "2" },
      ]);
      // The solution gives up after three guesses; the interactor finds its input closed.
      assert.equal(second.case.verdict, "wrong_answer");
      assert.equal(second.case.message, "no guess");
      assert.equal(second.case.transcript?.length, 6);
    }

    const summary = await carol.client.next<RunResultMessage>(isFinalResult, "run_result");

    assert.equal(summary.kind, "tests");
    assert.equal(summary.status, "ok");
    assert.match(summary.output, /^\[Interactive tests by Alice: 1 of 2 passed\]\nSolution: I\/sol\.py\nInteractor: I\/interactor\.py\n/);
    assert.match(summary.output, /First failure: test 2 \(wrong answer\)\nno guess\n/);
    assert.match(summary.output, /> 1\n< higher\n> 2\n< higher\n> 3\n< higher\n/);
    assert.equal(carol.client.messages.some((message) => message.type === "test_case_result"), false);

    const finished = await carol.client.state((state) => !state.running);

    assert.equal(finished.testRun?.state, "finished");
    assert.equal(finished.runHistory[0].summary, "1/2 passed");
  });
});

test("an interactive run that cannot start is refused to the sender only", async () => {
  await withServer({ runner: summingRunner() }, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice", undefined, ["tests", "interactive"]);
    const bob = await join(roomId, "Bob", undefined, ["tests", "interactive"]);

    alice.client.send({ type: "create_file", path: "I/sol.py", content: "print(1)\n" });
    await bob.client.state((state) => state.files.length === 1);
    alice.client.send({ type: "run_interactive" });

    const refused = await alice.client.next<RunResultMessage>(isFinalResult, "run_result");

    assert.equal(refused.status, "rejected");
    assert.equal(refused.kind, "tests");
    // The stand-in runner cannot start programs that talk to each other.
    assert.match(refused.output, /cannot run interactive problems/);
    assert.deepEqual(await bob.client.quiet(), []);
  });
});

test("HTTP export needs a member token; import needs the controller", async () => {
  await withServer({}, async ({ baseUrl, createRoom, join }) => {
    const roomId = await createRoom();
    const otherRoomId = await createRoom();
    const alice = await join(roomId, "Alice");
    const bob = await join(roomId, "Bob");
    const outsider = await join(otherRoomId, "Mallory");

    alice.client.send({ type: "create_file", path: "main.cpp", content: "secret" });
    await alice.client.state((state) => state.files.length === 1);

    const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
    const snapshotUrl = `${baseUrl}/rooms/${roomId}/snapshot`;
    const zipUrl = `${baseUrl}/rooms/${roomId}/workspace.zip`;

    assert.equal((await fetch(snapshotUrl)).status, 401);
    assert.equal((await fetch(zipUrl)).status, 401);
    assert.equal((await fetch(snapshotUrl, { headers: auth("guess") })).status, 403);
    assert.equal((await fetch(snapshotUrl, { headers: auth(outsider.token) })).status, 403);
    assert.equal((await fetch(zipUrl, { headers: auth(outsider.token) })).status, 403);
    // Unknown rooms answer exactly like rooms you are not in.
    assert.equal(
      (await fetch(`${baseUrl}/rooms/ZZZZZZ/snapshot`, { headers: auth(outsider.token) })).status,
      403
    );

    const snapshotResponse = await fetch(snapshotUrl, { headers: auth(bob.token) });
    assert.equal(snapshotResponse.status, 200);

    const snapshot = (await snapshotResponse.json()) as Record<string, unknown>;
    assert.equal(JSON.stringify(snapshot).includes("tokenHash"), false);
    assert.deepEqual(snapshot.files, [{ path: "main.cpp", content: "secret" }]);

    const zipResponse = await fetch(zipUrl, { headers: auth(bob.token) });
    assert.equal(zipResponse.status, 200);
    assert.equal(zipResponse.headers.get("content-type"), "application/zip");

    const importBody = JSON.stringify({
      files: [{ path: "imported.py", content: "print('hi')\n" }],
      folders: [],
      activeFilePath: "imported.py",
    });
    const post = (token?: string) =>
      fetch(snapshotUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? auth(token) : {}),
        },
        body: importBody,
      });

    assert.equal((await post()).status, 401);
    assert.equal((await post(outsider.token)).status, 403);
    assert.equal((await post(bob.token)).status, 403);
    assert.equal((await post(alice.token)).status, 200);

    const state = await bob.client.state((message) =>
      message.files.some((file) => file.path === "imported.py")
    );
    assert.equal(state.files.length, 1);
    assert.equal(state.currentController, "Alice");
  });
});

test("room listing and deletion exist only for the admin token", async () => {
  await withServer({}, async ({ baseUrl, createRoom }) => {
    const roomId = await createRoom();

    assert.equal((await fetch(`${baseUrl}/rooms`)).status, 404);
    assert.equal(
      (await fetch(`${baseUrl}/rooms/${roomId}`, { method: "DELETE" })).status,
      404
    );
  });

  await withServer({ adminToken: "admin-secret" }, async ({ baseUrl, createRoom, join }) => {
    const roomId = await createRoom();
    const admin = { Authorization: "Bearer admin-secret" };

    assert.equal((await fetch(`${baseUrl}/rooms`)).status, 404);
    assert.equal(
      (await fetch(`${baseUrl}/rooms`, { headers: { Authorization: "Bearer nope" } })).status,
      404
    );

    const alice = await join(roomId, "Alice");
    alice.client.send({ type: "create_file", path: "main.cpp", content: "secret" });
    await alice.client.state((state) => state.files.length === 1);

    const listResponse = await fetch(`${baseUrl}/rooms`, { headers: admin });
    const list = (await listResponse.json()) as Array<Record<string, unknown>>;
    const entry = list.find((room) => room.roomId === roomId);

    assert.equal(listResponse.status, 200);
    assert.equal(entry?.status, "online");
    assert.equal(JSON.stringify(list).includes("secret"), false);

    assert.equal(
      (await fetch(`${baseUrl}/rooms/${roomId}`, { method: "DELETE", headers: admin })).status,
      409
    );

    await alice.client.close();

    // The server notices the closed connection a moment later; on a busy
    // machine a fixed pause is not enough, so ask until the room is offline.
    let status = 0;

    for (let attempt = 0; attempt < 100 && status !== 200; attempt++) {
      status = (
        await fetch(`${baseUrl}/rooms/${roomId}`, { method: "DELETE", headers: admin })
      ).status;

      if (status !== 200) await new Promise((resolve) => setTimeout(resolve, 20));
    }

    assert.equal(status, 200);
  });
});

test("room creation and join attempts are rate limited per address", async () => {
  await withServer(
    {
      createRoomLimiter: createRateLimiter({ windowMs: 60_000, max: 2 }),
      joinLimiter: createRateLimiter({ windowMs: 60_000, max: 3 }),
    },
    async ({ baseUrl, connect }) => {
      assert.equal((await fetch(`${baseUrl}/rooms`, { method: "POST" })).status, 201);
      assert.equal((await fetch(`${baseUrl}/rooms`, { method: "POST" })).status, 201);
      assert.equal((await fetch(`${baseUrl}/rooms`, { method: "POST" })).status, 429);

      const guesser = await connect();

      for (let attempt = 0; attempt < 3; attempt++) {
        guesser.send({ type: "join_room", roomId: "ZZZZZ" + "ABC"[attempt], userName: "X" });
        assert.equal((await guesser.error()).code, "room_not_found");
      }

      guesser.send({ type: "join_room", roomId: "ZZZZZD", userName: "X" });
      assert.equal((await guesser.error()).code, "rate_limited");
    }
  );
});

test("the web app is served from any folder, even one inside a hidden folder", async () => {
  const frontendDir = path.join(dataDir, ".hidden", "web-dist");

  fs.mkdirSync(frontendDir, { recursive: true });
  fs.writeFileSync(path.join(frontendDir, "index.html"), "<p>icpc-live-page</p>");
  fs.writeFileSync(path.join(frontendDir, "app.js"), "console.log(1);");

  await withServer({ frontendDir }, async ({ baseUrl }) => {
    for (const route of ["/", "/r/ABCDEF", "/room/ABCDEF"]) {
      const response = await fetch(`${baseUrl}${route}`);

      assert.equal(response.status, 200, route);
      assert.match(await response.text(), /icpc-live-page/, route);
    }

    assert.equal((await fetch(`${baseUrl}/app.js`)).status, 200);
  });
});

test("cross-origin browsers get CORS headers only for listed origins", async () => {
  await withServer(
    { corsAllowedOrigins: ["https://allowed.example"] },
    async ({ baseUrl }) => {
      const allowed = await fetch(`${baseUrl}/health`, {
        headers: { Origin: "https://allowed.example" },
      });
      const other = await fetch(`${baseUrl}/health`, {
        headers: { Origin: "https://evil.example" },
      });

      assert.equal(
        allowed.headers.get("access-control-allow-origin"),
        "https://allowed.example"
      );
      assert.equal(other.headers.get("access-control-allow-origin"), null);
    }
  );
});
