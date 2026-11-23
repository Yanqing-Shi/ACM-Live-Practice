import assert from "assert/strict";
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import test, { after } from "node:test";
import WebSocket from "ws";
import { SERVER_CAPABILITIES } from "./capabilities";
import { ROOM_LIMITS } from "./limits";
import { createRateLimiter } from "./rateLimit";
import type { RunnerDeps } from "./runJob";
import { getDefaultBuildCache } from "./sandbox/buildCache";
import { DirectExecutor } from "./sandbox/directExecutor";
import type { ExecRequest, Executor, OutputStream } from "./sandbox/executor";
import { loadRunnerLimits, type RunnerLimits } from "./sandbox/limits";
import { createRunQueue } from "./sandbox/runQueue";
import { createIcpcServer, type IcpcServer, type IcpcServerOptions } from "./server";
import type {
  Capability,
  ClientMessage,
  ControlCountdownMessage,
  CursorUpdatedMessage,
  ErrorMessage,
  FileUpdatedMessage,
  PointedMessage,
  RoomReview,
  RoomStateMessage,
  RunRecord,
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
    join: (
      roomId: string,
      userName: string,
      sessionToken?: string,
      /** Optional features to announce; none by default, like older clients. */
      caps?: Capability[]
    ) => Promise<{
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

  async function join(
    roomId: string,
    userName: string,
    sessionToken?: string,
    caps?: Capability[]
  ) {
    const client = await connect();

    client.send({ type: "join_room", roomId, userName, sessionToken, caps });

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

test("when the last member drops out, the timeline says nobody holds control", async () => {
  await withServer({ controllerGraceMs: 60_000 }, async ({ icpc, createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice");

    alice.client.socket.terminate();

    // The room is unloaded as soon as the server notices the closed socket.
    for (let attempt = 0; attempt < 200 && icpc.rooms[roomId]; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    assert.equal(icpc.rooms[roomId], undefined);

    const back = await join(roomId, "Alice", alice.token);

    assert.deepEqual(
      back.state.controlTimeline.map((event) => [
        event.type,
        event.previousController ?? null,
        event.nextController,
      ]),
      [
        ["assigned", null, "Alice"],
        // Her keyboard time ends when the room closed, not when she came back.
        ["auto_transferred", "Alice", null],
        ["assigned", null, "Alice"],
      ]
    );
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

test("files created with activate false do not move the room's active file", async () => {
  await withServer({}, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice");
    const bob = await join(roomId, "Bob");

    alice.client.send({ type: "create_file", path: "A/main.cpp", content: "int main(){}\n" });
    await alice.client.state((state) => state.activeFilePath === "A/main.cpp");

    alice.client.send({ type: "create_file", path: "A/1.in", content: "1 2\n", activate: false });

    const state = await bob.client.state((next) =>
      next.files.some((file) => file.path === "A/1.in")
    );

    assert.equal(state.activeFilePath, "A/main.cpp");
    assert.equal(state.files.find((file) => file.path === "A/1.in")?.content, "1 2\n");

    // It is still a controller action.
    bob.client.send({ type: "create_file", path: "x.txt", content: "x", activate: false });
    assert.equal((await bob.client.error()).code, "not_controller");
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

test("the controller gives control to a teammate directly; observers cannot", async () => {
  await withServer({}, async ({ connect, createRoom, join }) => {
    const roomId = await createRoom();
    // Alice uses a client that knows the feature; Bob and Carol announce
    // nothing, like a build from before it.
    const alice = await connect();

    alice.send({ type: "join_room", roomId, userName: "Alice", caps: ["handoff"] });

    const session = await alice.next<SessionMessage>((message) => message.type === "session");

    assert.equal(session.caps?.includes("handoff"), true);
    await alice.state((state) => state.currentController === "Alice");

    const bob = await join(roomId, "Bob");
    const carol = await join(roomId, "Carol");

    carol.client.send({ type: "give_control", targetUserName: "Carol" });
    assert.equal((await carol.client.error()).code, "not_controller");

    alice.send({ type: "give_control", targetUserName: "Nobody" });
    assert.match((await alice.error()).message, /not in this room/);

    bob.client.send({ type: "request_control" });
    await bob.client.state((state) => state.controlRequests.includes("Bob"));

    const bobSeen = bob.client.messages.length;

    alice.send({ type: "give_control", targetUserName: "Bob" });

    const handed = await bob.client.state((state) => state.currentController === "Bob");
    const event = handed.controlTimeline[handed.controlTimeline.length - 1];

    assert.deepEqual(handed.controlRequests, []);
    assert.equal(event?.type, "handed_over");
    assert.equal(event?.actor, "Alice");
    assert.equal(event?.targetUserName, "Bob");
    // The old client is told nothing new: it just gets the room update.
    assert.deepEqual(
      bob.client.messages.slice(bobSeen).map((message) => message.type),
      ["room_state"]
    );

    // Bob now holds the keyboard; Alice no longer does.
    bob.client.send({ type: "create_file", path: "bob.cpp" });
    await carol.client.state((state) => state.files.some((file) => file.path === "bob.cpp"));
    alice.send({ type: "create_file", path: "alice.cpp" });
    assert.equal((await alice.error()).code, "not_controller");
    alice.send({ type: "give_control", targetUserName: "Carol" });
    assert.equal((await alice.error()).code, "not_controller");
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

const LOCKED_MESSAGE = "This room is locked. Ask a teammate inside to unlock it.";

test("any member can lock the room: new names are refused, seated members come back", async () => {
  await withServer({}, async ({ connect, createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice");
    const bob = await join(roomId, "Bob");

    assert.equal(alice.state.locked, false);

    // Bob does not hold control: the lock belongs to everyone, like the clock.
    bob.client.send({ type: "set_room_lock", locked: true });
    await alice.client.state((state) => state.locked === true);

    // A client that knows the feature is told exactly why...
    const modern = await connect();

    modern.send({ type: "join_room", roomId, userName: "Mallory", caps: ["lock"] });

    const refusal = await modern.error();

    assert.equal(refusal.code, "room_locked");
    assert.equal(refusal.message, LOCKED_MESSAGE);

    // ...and one that announces nothing gets the same text under a code that
    // older extension builds treat as final.
    const legacy = await connect();

    legacy.send({ type: "join_room", roomId, userName: "Mallory" });

    const legacyRefusal = await legacy.error();

    assert.equal(legacyRefusal.code, "room_full");
    assert.equal(legacyRefusal.message, LOCKED_MESSAGE);

    // A seated name without its token is still just taken.
    legacy.send({ type: "join_room", roomId, userName: "Bob" });
    assert.equal((await legacy.error()).code, "name_taken");

    // Members with a seat come back with their token while it is locked.
    bob.client.socket.terminate();
    await alice.client.state((state) => !state.members.includes("Bob"));

    const back = await join(roomId, "Bob", bob.token);

    assert.equal(back.state.locked, true);
    assert.deepEqual(back.state.members, ["Alice", "Bob"]);

    alice.client.send({ type: "set_room_lock", locked: "yes" });
    assert.equal((await alice.client.error()).code, "invalid_message");

    alice.client.send({ type: "set_room_lock", locked: false });
    await back.client.state((state) => state.locked === false);

    const mallory = await join(roomId, "Mallory");

    assert.deepEqual(mallory.state.members, ["Alice", "Bob", "Mallory"]);
  });
});

test("the lock clears when the last seat is given up, not when members only drop", async () => {
  await withServer({}, async ({ connect, createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice");
    const bob = await join(roomId, "Bob");

    alice.client.send({ type: "set_room_lock", locked: true });
    await bob.client.state((state) => state.locked === true);

    // Bob's connection drops, so his seat stays; Alice leaves for good. The
    // room empties and is saved, still locked.
    bob.client.socket.terminate();
    await alice.client.state((state) => !state.members.includes("Bob"));
    alice.client.send({ type: "leave_room" });
    await alice.client.closed;

    const stranger = await connect();

    stranger.send({ type: "join_room", roomId, userName: "Mallory" });
    assert.equal((await stranger.error()).code, "room_full");

    // Bob comes back with his token and then leaves too: nobody holds a seat,
    // so nobody could unlock the room any more, and the lock is gone.
    const back = await join(roomId, "Bob", bob.token);

    assert.equal(back.state.locked, true);
    back.client.send({ type: "leave_room" });
    await back.client.closed;

    const mallory = await join(roomId, "Mallory");

    assert.equal(mallory.state.locked, false);
  });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isCountdown(message: ServerMessage): message is ControlCountdownMessage {
  return message.type === "control_countdown";
}

/** Arrival times of the countdowns a client receives from now on. */
function countdownArrivals(client: TestClient): Array<{ at: number; message: ControlCountdownMessage }> {
  const arrivals: Array<{ at: number; message: ControlCountdownMessage }> = [];

  client.socket.on("message", (raw) => {
    const message = JSON.parse(raw.toString()) as ServerMessage;

    if (isCountdown(message)) arrivals.push({ at: Date.now(), message });
  });

  return arrivals;
}

test("control passes from an idle controller to the teammate who asked", async () => {
  await withServer({ idleHandoverMs: 300 }, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    // Alice's client announces nothing, like an extension build from before
    // the feature: an idle controller loses control all the same.
    const alice = await join(roomId, "Alice");
    const bob = await join(roomId, "Bob", undefined, ["idle"]);
    const carol = await join(roomId, "Carol", undefined, ["idle"]);

    bob.client.send({ type: "request_control" });

    const requestedAt = Date.now();
    const countdown = await bob.client.next<ControlCountdownMessage>(
      (message) => isCountdown(message) && message.requester === "Bob"
    );
    const deadline = Date.parse(countdown.deadline as string);

    // The server runs in this process: the same clock.
    assert.ok(deadline >= requestedAt + 300, `deadline ${deadline - requestedAt} ms after the request`);
    assert.ok(deadline < requestedAt + 2000);
    assert.deepEqual(
      await carol.client.next((message) => isCountdown(message)),
      countdown,
      "every member whose client knows the feature sees it"
    );

    const handed = await carol.client.state((state) => state.currentController === "Bob");
    const event = handed.controlTimeline[handed.controlTimeline.length - 1];

    assert.ok(Date.now() >= deadline, "never before the deadline");
    assert.deepEqual(handed.controlRequests, []);
    assert.equal(event?.type, "idle_transferred");
    assert.equal(event?.actor, "system");
    assert.equal(event?.previousController, "Alice");
    assert.equal(event?.nextController, "Bob");
    assert.deepEqual(await bob.client.next((message) => isCountdown(message)), {
      type: "control_countdown",
      requester: null,
      deadline: null,
    });
    assert.equal(alice.client.messages.some(isCountdown), false, "old clients are told nothing new");

    alice.client.send({ type: "create_file", path: "late.cpp" });
    assert.equal((await alice.client.error()).code, "not_controller");
    bob.client.send({ type: "create_file", path: "bob.cpp" });
    await alice.client.state((state) => state.files.some((file) => file.path === "bob.cpp"));
  });
});

test("anything the controller does postpones the hand-over", async () => {
  await withServer({ idleHandoverMs: 600 }, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice");
    const bob = await join(roomId, "Bob", undefined, ["idle"]);

    alice.client.send({ type: "create_file", path: "main.py" });
    await bob.client.state((state) => state.files.length === 1);

    const arrivals = countdownArrivals(bob.client);

    bob.client.send({ type: "request_control" });
    await bob.client.next((message) => isCountdown(message) && message.requester === "Bob");

    // Alice types for 1.5 seconds, well past the idle time: she keeps control.
    let lastEditAt = 0;

    for (let edit = 0; edit < 15; edit++) {
      alice.client.send({ type: "update_file", path: "main.py", content: `# edit ${edit}\n` });
      lastEditAt = Date.now();
      await sleep(100);
    }

    assert.equal(
      bob.client.messages.some(
        (message) => message.type === "room_state" && message.currentController === "Bob"
      ),
      false,
      "control stayed with the typist"
    );

    const handed = await bob.client.state((state) => state.currentController === "Bob");

    assert.ok(Date.now() >= lastEditAt + 600, "a full idle period after the last edit");
    assert.equal(handed.controlTimeline[handed.controlTimeline.length - 1]?.type, "idle_transferred");

    // The moving deadline was announced, but at most once a second.
    const announced = arrivals.filter((arrival) => arrival.message.requester === "Bob");
    const deadlines = announced.map((arrival) => Date.parse(arrival.message.deadline as string));

    assert.ok(announced.length >= 2, `${announced.length} countdowns`);
    assert.ok(announced.length <= 4, `${announced.length} countdowns`);
    assert.deepEqual(deadlines, [...deadlines].sort((a, b) => a - b), "the deadline only moves later");
    // What Bob was last told is at most about a second behind the real deadline.
    assert.ok(lastEditAt + 600 - deadlines[deadlines.length - 1] <= 1300);

    for (let index = 1; index < announced.length; index++) {
      assert.ok(announced[index].at - announced[index - 1].at >= 800, "no more than once a second");
    }
  });
});

test("declining a request stops the countdown and keeps control", async () => {
  await withServer({ idleHandoverMs: 300 }, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice", undefined, ["idle"]);
    const bob = await join(roomId, "Bob", undefined, ["idle"]);

    bob.client.send({ type: "request_control" });
    await alice.client.next((message) => isCountdown(message) && message.requester === "Bob");
    await bob.client.next((message) => isCountdown(message) && message.requester === "Bob");
    alice.client.send({ type: "reject_control", targetUserName: "Bob" });

    assert.deepEqual(await bob.client.next((message) => isCountdown(message)), {
      type: "control_countdown",
      requester: null,
      deadline: null,
    });

    const later = await bob.client.quiet(800);

    assert.equal(
      later.some((message) => message.type === "room_state" && message.currentController === "Bob"),
      false
    );
    assert.equal(later.some(isCountdown), false);
    alice.client.send({ type: "create_file", path: "still-mine.cpp" });
    await bob.client.state((state) => state.files.some((file) => file.path === "still-mine.cpp"));
  });
});

const hasPython = spawnSync("which", ["python3"], { stdio: "ignore" }).status === 0;

test("control never passes while a program runs, only after it", { skip: !hasPython }, async () => {
  await withServer({ idleHandoverMs: 300 }, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice");
    const bob = await join(roomId, "Bob", undefined, ["idle"]);

    alice.client.send({
      type: "create_file",
      path: "slow.py",
      content: "import time\ntime.sleep(1.2)\nprint('done')\n",
    });
    await bob.client.state((state) => state.activeFilePath === "slow.py");
    alice.client.send({ type: "run_code" });
    await bob.client.state((state) => state.running);
    bob.client.send({ type: "request_control" });
    await bob.client.state((state) => state.controlRequests.includes("Bob"));

    const result = await bob.client.next<RunResultMessage>(
      (message) =>
        message.type === "run_result" && message.status !== "queued" && message.status !== "running"
    );
    const finishedAt = Date.now();
    const duringRun = bob.client.messages.slice(0, bob.client.messages.indexOf(result));

    assert.equal(result.status, "ok", result.output);
    // Over a second of waiting, several idle periods: nothing moved, and no
    // countdown ran.
    assert.equal(
      duringRun.some((message) => message.type === "room_state" && message.currentController === "Bob"),
      false
    );
    assert.equal(
      duringRun.some((message) => isCountdown(message) && message.requester !== null),
      false
    );

    // The clock starts when the run ends.
    const countdown = await bob.client.next<ControlCountdownMessage>(
      (message) => isCountdown(message) && message.requester === "Bob"
    );

    assert.ok(Date.parse(countdown.deadline as string) >= finishedAt + 100);

    const handed = await bob.client.state((state) => state.currentController === "Bob");

    assert.ok(Date.now() >= finishedAt + 100, "an idle period after the run ended");
    assert.equal(handed.controlTimeline[handed.controlTimeline.length - 1]?.type, "idle_transferred");
  });
});

test("a controller who drops for good hands over to the teammate who asked", async () => {
  await withServer({ controllerGraceMs: 80, idleHandoverMs: 0 }, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice");
    const bob = await join(roomId, "Bob");
    const carol = await join(roomId, "Carol");

    carol.client.send({ type: "request_control" });
    await bob.client.state((state) => state.controlRequests.includes("Carol"));
    alice.client.socket.terminate();

    // Bob has been connected longer, but Carol asked.
    const moved = await bob.client.state((state) => state.currentController !== "Alice");

    assert.equal(moved.currentController, "Carol");
    assert.deepEqual(moved.controlRequests, []);
    assert.equal(moved.controlTimeline[moved.controlTimeline.length - 1]?.type, "auto_transferred");
  });
});

test("with the hand-over off, the server does not offer it and nothing moves", async () => {
  await withServer({ idleHandoverMs: 0 }, async ({ connect, createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice");
    const bob = await connect();

    bob.send({ type: "join_room", roomId, userName: "Bob", caps: ["idle", "handoff"] });

    const session = await bob.next<SessionMessage>((message) => message.type === "session");

    assert.deepEqual(
      session.caps,
      SERVER_CAPABILITIES.filter((cap) => cap !== "idle")
    );
    bob.send({ type: "request_control" });
    await alice.client.state((state) => state.controlRequests.includes("Bob"));

    const later = await bob.quiet(400);

    assert.equal(later.some(isCountdown), false);
    assert.equal(
      later.some((message) => message.type === "room_state" && message.currentController === "Bob"),
      false
    );
  });
});

/** Join as a coach, with a client that knows about roles. */
async function coachJoin(
  connect: () => Promise<TestClient>,
  roomId: string,
  userName: string,
  sessionToken?: string
) {
  const client = await connect();

  client.send({ type: "join_room", roomId, userName, sessionToken, caps: ["roles"], role: "coach" });

  const session = await client.next<SessionMessage>((message) => message.type === "session");
  const state = await client.state((message) => message.members.includes(userName));

  return { client, session, state };
}

test("a coach joins a full team, watches, and can never take control", async () => {
  await withServer({}, async ({ connect, createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice");

    for (let player = 2; player <= ROOM_LIMITS.maxMembers; player++) {
      await join(roomId, `Player ${player}`);
    }

    const latecomer = await connect();

    latecomer.send({ type: "join_room", roomId, userName: "One Too Many" });
    assert.equal((await latecomer.error()).code, "room_full");

    // The team is full, but a coach does not take one of its seats.
    const coach = await coachJoin(connect, roomId, "Coach");

    assert.equal(coach.session.role, "coach");
    assert.equal(coach.state.currentController, "Alice");
    assert.deepEqual(
      coach.state.memberStates.find((member) => member.name === "Coach"),
      { name: "Coach", connected: true, role: "coach" }
    );

    coach.client.send({ type: "request_control" });

    const refusal = await coach.client.error();

    assert.equal(refusal.code, "not_controller");
    assert.equal(refusal.message, "Coaches watch the room; they cannot take control");
    coach.client.send({ type: "set_room_lock", locked: true });
    assert.match((await coach.client.error()).message, /not a coach/);
    coach.client.send({ type: "create_file", path: "coach.cpp" });
    assert.equal((await coach.client.error()).code, "not_controller");

    // The controller cannot hand it over to them either.
    alice.client.send({ type: "give_control", targetUserName: "Coach" });
    assert.match((await alice.client.error()).message, /coach/);

    // Like any member, a coach may set the clock.
    coach.client.send({ type: "contest_configure", durationMinutes: 90 });

    const clocked = await alice.client.state((state) => state.contest.durationMinutes === 90);

    assert.equal(clocked.currentController, "Alice");
    assert.equal(clocked.locked, false);
    assert.deepEqual(clocked.controlRequests, []);
  });
});

test("with only coaches in, nobody has control until a member of the team arrives", async () => {
  await withServer({}, async ({ connect, createRoom, join }) => {
    const roomId = await createRoom();
    const coach = await coachJoin(connect, roomId, "Coach");

    assert.equal(coach.state.currentController, null);

    const alice = await join(roomId, "Alice");

    assert.equal(alice.state.currentController, "Alice");
    alice.client.send({ type: "leave_room" });

    const alone = await coach.client.state((state) => !state.members.includes("Alice"));

    assert.equal(alone.currentController, null, "control does not fall to the coach");

    const bob = await join(roomId, "Bob");

    assert.equal(bob.state.currentController, "Bob");
  });
});

test("a seat keeps its role when it comes back; a role the server does not know is refused", async () => {
  await withServer({ controllerGraceMs: 60_000 }, async ({ connect, createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice");
    const coach = await coachJoin(connect, roomId, "Coach");

    coach.client.socket.terminate();
    await alice.client.state((state) => !state.members.includes("Coach"));

    // Back with the seat's token, asking for no role: still a coach.
    const back = await join(roomId, "Coach", coach.session.sessionToken, ["roles"]);

    assert.equal(
      back.state.memberStates.find((member) => member.name === "Coach")?.role,
      "coach"
    );

    // Alice asks to come back as a coach: she stays a member of the team.
    const aliceAgain = await coachJoin(connect, roomId, "Alice", alice.token);

    assert.equal(aliceAgain.session.role, undefined);
    assert.equal(aliceAgain.state.currentController, "Alice");

    const stranger = await connect();

    stranger.send({ type: "join_room", roomId, userName: "Judge", role: "judge" });
    assert.equal((await stranger.error()).code, "invalid_message");
  });
});

test("GET /health lists the features, so a client can offer them before joining", async () => {
  for (const idleHandoverMs of [60_000, 0]) {
    await withServer({ idleHandoverMs }, async ({ baseUrl, connect, createRoom }) => {
      const roomId = await createRoom();
      const health = (await (await fetch(`${baseUrl}/health`)).json()) as { caps?: string[] };
      const client = await connect();

      client.send({ type: "join_room", roomId, userName: "Alice" });

      const session = await client.next<SessionMessage>((message) => message.type === "session");

      assert.deepEqual(health.caps, session.caps);
      assert.equal(health.caps?.includes("roles"), true);
      assert.equal(health.caps?.includes("idle"), idleHandoverMs > 0);
    });
  }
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

    // The server lists its own features, never the unknown one it was offered.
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

/** `summingRunner` on a server with the given toolchain, also noting every request its executor gets. */
function recordingRunner(seen: ExecRequest[], features: RunnerDeps["features"] = {}): RunnerDeps {
  const runner = summingRunner();
  const executor = runner.executor as Executor;

  return {
    ...runner,
    features,
    executor: {
      ...executor,
      exec: (req) => {
        seen.push(req);
        return executor.exec(req);
      },
    },
  };
}

const sessionOf = (client: TestClient) =>
  client.messages.find((message): message is SessionMessage => message.type === "session");

test("only the controller changes the run settings, and only to values the server offers", async () => {
  // This server has neither the sanitizer runtime nor PyPy.
  const runner = recordingRunner([], { debugBuild: false, pypy: false });

  await withServer({ runner }, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice", undefined, ["run_config"]);
    const bob = await join(roomId, "Bob", undefined, ["run_config"]);
    // Carol's client announced nothing: it predates run settings.
    const carol = await join(roomId, "Carol");
    const carolHeard = carol.client.messages.length;

    // What may be chosen goes to the clients that understand it; the room's
    // settings are in everyone's room state.
    assert.deepEqual(sessionOf(alice.client)?.runOptions, {
      cppStandards: ["17", "20", "23"],
      debugBuild: false,
      pypy: false,
      timeLimit: { defaultMs: 3000, minMs: 1000, maxMs: 10_000 },
    });
    assert.equal(sessionOf(carol.client)?.runOptions, undefined);
    assert.deepEqual(carol.state.runConfig, {
      cppStandard: "17",
      buildMode: "release",
      pythonImpl: "cpython",
    });

    bob.client.send({ type: "update_run_config", config: { cppStandard: "20" } });

    const refused = await bob.client.error();

    assert.equal(refused.code, "not_controller");
    assert.equal(refused.message, "Only controller can change the run settings");

    alice.client.send({ type: "update_run_config", config: { cppStandard: "98" } });

    const invalid = await alice.client.error();

    assert.equal(invalid.code, "action_failed");
    assert.equal(invalid.message, "The C++ standard can be C++17, C++20 or C++23.");

    alice.client.send({ type: "update_run_config", config: { buildMode: "debug" } });
    assert.equal(
      (await alice.client.error()).message,
      "Debug builds are not available on this server: the sanitizer runtime is not installed."
    );

    alice.client.send({ type: "update_run_config", config: { pythonImpl: "pypy" } });
    assert.equal((await alice.client.error()).message, "PyPy is not installed on this server.");

    alice.client.send({ type: "update_run_config", config: { timeLimitMs: 60_000 } });
    assert.equal((await alice.client.error()).message, "The time limit can be from 1 to 10 seconds.");

    alice.client.send({ type: "update_run_config", config: "20" });
    assert.equal((await alice.client.error()).code, "invalid_message");
    await carol.client.quiet();
    assert.equal(carol.client.messages.length, carolHeard, "a refused change is news to nobody");

    alice.client.send({ type: "update_run_config", config: { cppStandard: "20" } });

    for (const member of [alice, bob, carol]) {
      await member.client.state((state) => state.runConfig?.cppStandard === "20");
    }
  });
});

test("a run from a client that predates run settings uses the room's settings", async () => {
  const seen: ExecRequest[] = [];

  await withServer({ runner: recordingRunner(seen, { debugBuild: true }) }, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const nina = await join(roomId, "Nina", undefined, ["run_config"]);
    const olga = await join(roomId, "Olga");

    assert.equal(sessionOf(nina.client)?.runOptions?.debugBuild, true);

    nina.client.send({ type: "create_file", path: "main.cpp", content: "int main() {}\n" });
    nina.client.send({
      type: "update_run_config",
      config: { cppStandard: "23", buildMode: "debug", timeLimitMs: 2000 },
    });
    await olga.client.state(
      (state) =>
        state.files.length === 1 &&
        state.runConfig?.cppStandard === "23" &&
        state.runConfig.buildMode === "debug" &&
        state.runConfig.timeLimitMs === 2000
    );

    olga.client.send({ type: "request_control" });
    await nina.client.state((state) => state.controlRequests.includes("Olga"));
    nina.client.send({ type: "approve_control", targetUserName: "Olga" });
    await olga.client.state((state) => state.currentController === "Olga");

    olga.client.send({ type: "run_code", activeFilePath: "main.cpp" });

    const result = await olga.client.next<RunResultMessage>(isFinalResult, "run_result");

    assert.equal(result.status, "ok", result.output);
    assert.equal(result.profile, "C++23, debug");
    assert.match(result.output, /\n\[C\+\+23, debug, time limit 6 s\]\n/);
    assert.equal(result.timeLimitMs, 6000);

    const compile = seen.find((req) => req.step === "compile");
    const execution = seen.find((req) => req.step === "run");

    assert.equal(compile?.argv.includes("-std=c++23"), true, JSON.stringify(compile?.argv));
    assert.equal(compile?.argv.includes("-fsanitize=address,undefined"), true);
    assert.equal(execution?.env?.ASAN_OPTIONS, "detect_leaks=0");
    assert.equal(execution?.limits.cpuMs, 6000, "a debug run gets three times the room's 2 s");

    const after = await nina.client.state((state) => state.runHistory.length === 1);

    assert.equal(after.runHistory[0].profile, "C++23, debug");
    assert.equal(after.runHistory[0].timeLimitMs, 6000);
  });
});

test("a room set to PyPy runs Python files with it, whoever presses Run", async () => {
  const seen: ExecRequest[] = [];

  await withServer({ runner: recordingRunner(seen, { pypy: true }) }, async ({ createRoom, join }) => {
    const roomId = await createRoom();
    const nina = await join(roomId, "Nina", undefined, ["run_config"]);

    assert.equal(sessionOf(nina.client)?.runOptions?.pypy, true);

    nina.client.send({ type: "create_file", path: "a.py", content: "print(sum(map(int, input().split())))\n" });
    nina.client.send({ type: "update_run_config", config: { pythonImpl: "pypy" } });
    await nina.client.state((state) => state.files.length === 1 && state.runConfig?.pythonImpl === "pypy");

    // A run_code as an extension from before run settings sends it.
    nina.client.send({ type: "run_code", activeFilePath: "a.py", consoleInput: "2 3\n" });

    const result = await nina.client.next<RunResultMessage>(isFinalResult, "run_result");

    assert.equal(result.status, "ok", result.output);
    assert.equal(result.stdout, "5\n");
    assert.equal(result.profile, "PyPy");
    assert.deepEqual(seen.map((req) => req.argv), [["/usr/bin/pypy3", "/box/a.py"]]);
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

    // The run is in the history under the id its live output carried.
    const listed = await carol.client.state((state) => !state.running && state.runHistory.length === 1);

    assert.equal(listed.runHistory[0].id, (alice.client.messages.find(isFinalResult) as RunResultMessage).runId);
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

// hasPython is declared above, for the idle hand-over's test.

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

function runRecord(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: "run-ok",
    runner: "Alice",
    filePath: "main.py",
    language: "python",
    startedAt: "2026-11-21T10:00:00.000Z",
    finishedAt: "2026-11-21T10:00:01.000Z",
    output: "[Finished by Alice]\nExit code: 0\n\nstdout:\n42\n",
    stdout: "42\n",
    stderr: "",
    exitCode: 0,
    timedOut: false,
    stdinMode: "console",
    stdinContent: "6 7\n",
    status: "ok",
    ...overrides,
  };
}

/** Recorded before verdicts existed: no status, a compile failure in the output. */
const legacyRun = runRecord({
  id: "run-old",
  output: "[Compile failed]\n\nmain.py:1: bad\n",
  stdout: "",
  stderr: "main.py:1: bad\n",
  exitCode: 1,
  status: undefined,
});

/** Put runs in a room's history the way a member can: by importing a snapshot. */
async function importRuns(
  baseUrl: string,
  roomId: string,
  controllerToken: string,
  runHistory: RunRecord[]
): Promise<void> {
  const response = await fetch(`${baseUrl}/rooms/${roomId}/snapshot`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${controllerToken}` },
    body: JSON.stringify({
      files: [{ path: "main.py", content: "print(6 * 7)\n" }],
      folders: [],
      activeFilePath: "main.py",
      runHistory,
    }),
  });

  assert.equal(response.status, 200);
}

test("in one room, a client that announced runs gets summaries and an old one full records", async () => {
  await withServer({}, async ({ baseUrl, connect, createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice");
    const bob = await connect();

    bob.send({ type: "join_room", roomId, userName: "Bob", caps: ["runs"] });
    await bob.state((state) => state.members.includes("Bob"));

    await importRuns(baseUrl, roomId, alice.token, [runRecord(), legacyRun]);

    const full = await alice.client.state((state) => state.runHistory.length === 2);
    const slim = await bob.state((state) => state.runs?.length === 2);

    assert.equal(full.runs, undefined);
    assert.equal(full.runHistory[0].output, runRecord().output);
    assert.equal(full.runHistory[1].stdinContent, "6 7\n");

    assert.deepEqual(slim.runHistory, []);
    assert.deepEqual(
      slim.runs?.map((run) => [run.status, run.exitCode]),
      [
        ["ok", 0],
        ["compile_error", 1],
      ]
    );
    // Both shapes name the same runs.
    assert.deepEqual(
      slim.runs?.map((run) => run.id),
      full.runHistory.map((run) => run.id)
    );

    for (const run of slim.runs ?? []) {
      for (const field of ["output", "stdout", "stderr", "stdinContent"]) {
        assert.equal(field in run, false, `${field} is left out of summaries`);
      }
    }

    // The rest of the update is the same for both, acknowledgement included.
    assert.deepEqual(slim.files, full.files);
    assert.deepEqual(slim.memberStates, full.memberStates);
    assert.equal(slim.ackSeq, 0);
  });
});

test("one run's details need a member token and a run still in the history", async () => {
  await withServer({}, async ({ baseUrl, createRoom, join }) => {
    const roomId = await createRoom();
    const otherRoomId = await createRoom();
    const alice = await join(roomId, "Alice");
    const bob = await join(roomId, "Bob");
    const outsider = await join(otherRoomId, "Mallory");

    await importRuns(baseUrl, roomId, alice.token, [runRecord(), legacyRun]);

    // Imported runs get new ids.
    const [okId, oldId] = (
      await bob.client.state((state) => state.runHistory.length === 2)
    ).runHistory.map((run) => run.id);
    const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
    const runUrl = (runId: string, room = roomId) =>
      `${baseUrl}/rooms/${room}/runs/${encodeURIComponent(runId)}`;

    assert.equal((await fetch(runUrl(okId))).status, 401);
    assert.equal((await fetch(runUrl(okId), { headers: auth("guess") })).status, 403);
    assert.equal((await fetch(runUrl(okId), { headers: auth(outsider.token) })).status, 403);
    // Unknown rooms answer exactly like rooms you are not in.
    assert.equal(
      (await fetch(runUrl(okId, "ZZZZZZ"), { headers: auth(outsider.token) })).status,
      403
    );

    const missing = await fetch(runUrl("run-missing"), { headers: auth(bob.token) });

    assert.equal(missing.status, 404);
    assert.match(((await missing.json()) as { message: string }).message, /no longer in the room/);

    // Any member may read a run, not only the controller, and the status is
    // filled in for runs recorded without one.
    const response = await fetch(runUrl(oldId), { headers: auth(bob.token) });

    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control") ?? "", /^private, max-age=\d+$/);
    assert.deepEqual(await response.json(), { ...legacyRun, id: oldId, status: "compile_error" });
  });
});

test("a run's file can be restored by the controller, over the file or as a copy", async () => {
  await withServer({}, async ({ baseUrl, createRoom, join }) => {
    const roomId = await createRoom();
    const alice = await join(roomId, "Alice");
    const bob = await join(roomId, "Bob");

    // A run of A/main.py as it was then, and one recorded before sources
    // were kept.
    await importRuns(baseUrl, roomId, alice.token, [
      { ...runRecord(), filePath: "A/main.py", source: { path: "A/main.py", content: "print('then')\n" } },
      legacyRun,
    ] as RunRecord[]);

    const [withSource, withoutSource] = (
      await alice.client.state((state) => state.runHistory.length === 2)
    ).runHistory.map((run) => run.id);

    alice.client.send({ type: "create_file", path: "A/main.py", content: "print('now')\n" });
    await alice.client.state((state) => state.files.some((file) => file.path === "A/main.py"));

    // Restoring is editing: an observer is refused.
    bob.client.send({ type: "restore_run_file", runId: withSource });
    assert.equal((await bob.client.error()).code, "not_controller");

    alice.client.send({ type: "restore_run_file", runId: withSource });

    const restored = await bob.client.state(
      (state) => state.files.find((file) => file.path === "A/main.py")?.content === "print('then')\n"
    );

    assert.equal(restored.activeFilePath, "A/main.py");

    // As a copy, next to the file, which keeps its content.
    alice.client.send({ type: "update_file", path: "A/main.py", content: "print('later')\n" });
    alice.client.send({ type: "restore_run_file", runId: withSource, asCopy: true });

    const copied = await bob.client.state((state) =>
      state.files.some((file) => file.path === "A/main.restored.py")
    );

    assert.equal(
      copied.files.find((file) => file.path === "A/main.restored.py")?.content,
      "print('then')\n"
    );
    assert.equal(
      copied.files.find((file) => file.path === "A/main.py")?.content,
      "print('later')\n"
    );
    assert.equal(copied.activeFilePath, "A/main.restored.py");

    // A file that was deleted is created again, folder included.
    alice.client.send({ type: "delete_item", itemType: "folder", path: "A" });
    await bob.client.state((state) => !state.folders.includes("A"));
    alice.client.send({ type: "restore_run_file", runId: withSource });

    const recreated = await bob.client.state((state) => state.folders.includes("A"));

    assert.deepEqual(
      recreated.files.filter((file) => file.path.startsWith("A/")),
      [{ path: "A/main.py", content: "print('then')\n" }]
    );

    alice.client.send({ type: "restore_run_file", runId: withoutSource });
    assert.match((await alice.client.error()).message, /was not kept/);

    alice.client.send({ type: "restore_run_file", runId: "run-missing" });
    assert.match((await alice.client.error()).message, /no longer in the room/);

    alice.client.send({ type: "restore_run_file", runId: "" });
    assert.equal((await alice.client.error()).code, "invalid_message");
  });
});

test("the review needs a member token and works for a room nobody is in", async () => {
  await withServer({}, async ({ icpc, baseUrl, createRoom, join }) => {
    const roomId = await createRoom();
    const otherRoomId = await createRoom();
    const alice = await join(roomId, "Alice");
    const outsider = await join(otherRoomId, "Mallory");
    const reviewUrl = `${baseUrl}/rooms/${roomId}/review`;
    const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

    assert.equal((await fetch(reviewUrl)).status, 401);
    assert.equal((await fetch(reviewUrl, { headers: auth(outsider.token) })).status, 403);

    const live = (await (await fetch(reviewUrl, { headers: auth(alice.token) })).json()) as RoomReview;

    // Alice holds control: her time runs up to now.
    assert.equal(live.window?.contest, false);
    assert.equal(live.window?.end, live.generatedAt);

    alice.client.socket.terminate();

    for (let attempt = 0; attempt < 200 && icpc.rooms[roomId]; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const response = await fetch(reviewUrl, { headers: auth(alice.token) });

    assert.equal(response.status, 200);

    const review = (await response.json()) as RoomReview;

    assert.deepEqual(review.members.map((member) => member.name), ["Alice"]);
    assert.equal(review.members[0].intervals.length, 1);
    // Her time ended when the room closed, not when the review was asked for.
    assert.equal(review.members[0].intervals[0].end, review.window?.end);
    assert.notEqual(review.window?.end, review.generatedAt);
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

test("the admin token unlocks a room, whether it is loaded or only saved", async () => {
  await withServer({ adminToken: "admin-secret" }, async ({ baseUrl, connect, createRoom, join }) => {
    const roomId = await createRoom();
    const admin = { Authorization: "Bearer admin-secret" };
    const unlock = (room: string, headers: Record<string, string> = {}) =>
      fetch(`${baseUrl}/rooms/${room}/unlock`, { method: "POST", headers });
    const alice = await join(roomId, "Alice");

    alice.client.send({ type: "set_room_lock", locked: true });
    await alice.client.state((state) => state.locked === true);

    assert.equal((await unlock(roomId)).status, 404);
    assert.equal((await unlock(roomId, { Authorization: "Bearer nope" })).status, 404);

    // A loaded room: the members see it unlocked at once.
    const response = await unlock(roomId, admin);

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, roomId, locked: false });
    await alice.client.state((state) => state.locked === false);

    // A saved room nobody is in, whose members lost their tokens.
    alice.client.send({ type: "set_room_lock", locked: true });
    await alice.client.state((state) => state.locked === true);
    await alice.client.close();

    let status = "";

    for (let attempt = 0; attempt < 100 && status !== "saved"; attempt++) {
      const rooms = (await (await fetch(`${baseUrl}/rooms`, { headers: admin })).json()) as Array<{
        roomId: string;
        status: string;
      }>;

      status = rooms.find((room) => room.roomId === roomId)?.status || "";
      if (status !== "saved") await new Promise((resolve) => setTimeout(resolve, 20));
    }

    assert.equal(status, "saved");

    const stranger = await connect();

    stranger.send({ type: "join_room", roomId, userName: "Mallory" });
    assert.equal((await stranger.error()).code, "room_full");

    // The code may be given as people type it.
    const typed = `${roomId.slice(0, 3)}-${roomId.slice(3)}`.toLowerCase();

    assert.equal((await unlock(typed, admin)).status, 200);

    const saved = JSON.parse(
      fs.readFileSync(path.join(dataDir, "rooms", `${roomId}.json`), "utf8")
    ) as { locked?: boolean };

    assert.equal(saved.locked, false);

    const mallory = await join(roomId, "Mallory");

    assert.equal(mallory.state.locked, false);
    assert.equal((await unlock("ZZZZZZ", admin)).status, 404);
    assert.equal((await unlock("ab", admin)).status, 400);
  });

  await withServer({}, async ({ baseUrl, createRoom }) => {
    const roomId = await createRoom();

    // Without an admin token configured the route does not exist.
    assert.equal(
      (await fetch(`${baseUrl}/rooms/${roomId}/unlock`, { method: "POST" })).status,
      404
    );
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

// --- presence: the controller's cursor, and pointing ----------------------------

/** Join as a client that announces "presence", as the current clients do. */
async function joinWithPresence(
  connect: () => Promise<TestClient>,
  roomId: string,
  userName: string,
  sessionToken?: string
): Promise<TestClient> {
  const client = await connect();

  client.send({ type: "join_room", roomId, userName, sessionToken, caps: ["presence"] });
  await client.next((message) => message.type === "session", "session");
  await client.state((state) => state.members.includes(userName));
  return client;
}

const isPresence = (message: ServerMessage) =>
  message.type === "cursor_updated" || message.type === "pointed";

function cursorAt(line: number, ch: number) {
  return [{ anchor: { line, ch }, head: { line, ch } }];
}

/** A room with a file in it, Alice in control, and Bob and Carol watching. */
async function presenceRoom(context: {
  connect: () => Promise<TestClient>;
  createRoom: () => Promise<string>;
  join: (roomId: string, userName: string) => Promise<{ client: TestClient }>;
}) {
  const roomId = await context.createRoom();
  const alice = await joinWithPresence(context.connect, roomId, "Alice");
  const bob = await joinWithPresence(context.connect, roomId, "Bob");
  // Carol's client is from before presence existed and announces nothing.
  const carol = (await context.join(roomId, "Carol")).client;

  alice.send({ type: "create_file", path: "a.cpp", content: "int main() {\n  return 0;\n}\n" });

  for (const client of [alice, bob, carol]) {
    await client.state((state) => state.files.length === 1);
  }

  return { roomId, alice, bob, carol };
}

test("the controller's cursor reaches the others; pointing reaches everyone else", async () => {
  await withServer({}, async (context) => {
    const { alice, bob, carol } = await presenceRoom(context);

    alice.send({
      type: "update_cursor",
      path: "a.cpp",
      selections: [{ anchor: { line: 1, ch: 2 }, head: { line: 1, ch: 8 }, extra: "x" }],
    });

    // Only the protocol's fields are passed on.
    assert.deepEqual(
      await bob.next<CursorUpdatedMessage>((message) => message.type === "cursor_updated"),
      {
        type: "cursor_updated",
        userName: "Alice",
        path: "a.cpp",
        selections: [{ anchor: { line: 1, ch: 2 }, head: { line: 1, ch: 8 } }],
      }
    );

    // An observer points; the lines come out in order with a lifetime.
    bob.send({ type: "point", path: "a.cpp", startLine: 2, endLine: 0 });

    assert.deepEqual(
      await alice.next<PointedMessage>((message) => message.type === "pointed"),
      { type: "pointed", userName: "Bob", path: "a.cpp", startLine: 0, endLine: 2, ttlMs: 4000 }
    );

    // Neither is sent back to its sender, and a client that announced
    // nothing receives neither.
    await alice.quiet();
    assert.deepEqual(alice.messages.filter(isPresence).map((message) => message.type), ["pointed"]);
    assert.deepEqual(bob.messages.filter(isPresence).map((message) => message.type), [
      "cursor_updated",
    ]);
    assert.deepEqual(carol.messages.filter(isPresence), []);

    // A file that does not exist (any more) is dropped without a reply.
    bob.send({ type: "point", path: "gone.cpp", startLine: 0, endLine: 0 });
    alice.send({ type: "update_cursor", path: "gone.cpp", selections: cursorAt(0, 0) });
    assert.deepEqual(await Promise.all([alice.quiet(), bob.quiet()]), [[], []]);
  });
});

test("an observer's cursor is dropped without a reply", async () => {
  await withServer({}, async (context) => {
    const { alice, bob } = await presenceRoom(context);

    bob.send({ type: "update_cursor", path: "a.cpp", selections: cursorAt(0, 1) });

    const [toAlice, toBob] = await Promise.all([alice.quiet(), bob.quiet()]);

    assert.deepEqual(toBob, [], "no error for the observer");
    assert.deepEqual(toAlice.filter(isPresence), []);

    // Malformed ones are refused like any other malformed message.
    alice.send({ type: "update_cursor", path: "a.cpp", selections: [{ anchor: { line: -1 } }] });
    assert.equal((await alice.error()).code, "invalid_message");
  });
});

test("someone who joins later sees the controller's cursor right after the room", async () => {
  await withServer({}, async (context) => {
    const { roomId, alice, bob } = await presenceRoom(context);

    alice.send({ type: "update_cursor", path: "a.cpp", selections: cursorAt(2, 1) });
    await bob.next((message) => message.type === "cursor_updated");

    const dave = await joinWithPresence(context.connect, roomId, "Dave");
    const cursor = await dave.next<CursorUpdatedMessage>(
      (message) => message.type === "cursor_updated"
    );
    const types = dave.messages.map((message) => message.type);

    assert.deepEqual(cursor.selections, cursorAt(2, 1));
    assert.equal(types.indexOf("cursor_updated"), types.indexOf("room_state") + 1);

    // A client that announced nothing is not sent it.
    const eve = await context.join(roomId, "Eve");

    await eve.client.quiet();
    assert.deepEqual(eve.client.messages.filter(isPresence), []);
  });
});

test("a shared cursor is removed for everyone when control moves", async () => {
  await withServer({}, async (context) => {
    const { roomId, alice, bob, carol } = await presenceRoom(context);

    alice.send({ type: "update_cursor", path: "a.cpp", selections: cursorAt(1, 4) });
    await bob.next((message) => message.type === "cursor_updated");

    bob.send({ type: "request_control" });
    await alice.state((state) => state.controlRequests.includes("Bob"));
    alice.send({ type: "approve_control", targetUserName: "Bob" });

    assert.deepEqual(
      await bob.next<CursorUpdatedMessage>(
        (message) => message.type === "cursor_updated" && message.selections.length === 0
      ),
      { type: "cursor_updated", userName: "Alice", path: "a.cpp", selections: [] }
    );

    // Nothing is replayed to a newcomer after that.
    const dave = await joinWithPresence(context.connect, roomId, "Dave");

    await dave.quiet();
    assert.deepEqual(dave.messages.filter(isPresence), []);

    // The same happens when the controller leaves: Bob shares a cursor, then
    // leaves, and control passes back to Alice.
    bob.send({ type: "update_cursor", path: "a.cpp", selections: cursorAt(0, 3) });
    await alice.next(
      (message) => message.type === "cursor_updated" && message.userName === "Bob"
    );
    bob.send({ type: "leave_room" });

    const cleared = await alice.next<CursorUpdatedMessage>(
      (message) => message.type === "cursor_updated" && message.selections.length === 0
    );

    assert.equal(cleared.userName, "Bob");
    // Carol's client announced nothing, so none of this reached it.
    assert.deepEqual(carol.messages.filter(isPresence), []);
  });
});

test("cursor updates and pointing over the limit are dropped silently", async () => {
  await withServer(
    {
      cursorLimiter: createRateLimiter({ windowMs: 60_000, max: 3 }),
      pointLimiter: createRateLimiter({ windowMs: 60_000, max: 2 }),
    },
    async (context) => {
      const { alice, bob, carol } = await presenceRoom(context);

      for (let ch = 0; ch < 5; ch++) {
        alice.send({ type: "update_cursor", path: "a.cpp", selections: cursorAt(0, ch) });
      }

      for (let line = 0; line < 3; line++) {
        bob.send({ type: "point", path: "a.cpp", startLine: line, endLine: line });
      }

      await alice.quiet(300);

      const cursors = bob.messages.filter(
        (message): message is CursorUpdatedMessage => message.type === "cursor_updated"
      );
      const points = alice.messages.filter(
        (message): message is PointedMessage => message.type === "pointed"
      );

      assert.deepEqual(
        cursors.map((message) => message.selections[0].head.ch),
        [0, 1, 2]
      );
      assert.deepEqual(
        points.map((message) => message.startLine),
        [0, 1]
      );
      // Nobody is told off: older clients would show an error each time.
      assert.equal(alice.messages.some((message) => message.type === "error"), false);
      assert.equal(bob.messages.some((message) => message.type === "error"), false);

      // The limit is per connection: Carol can still point.
      carol.send({ type: "point", path: "a.cpp", startLine: 2, endLine: 2 });
      await alice.next(
        (message) => message.type === "pointed" && message.userName === "Carol"
      );
    }
  );
});
