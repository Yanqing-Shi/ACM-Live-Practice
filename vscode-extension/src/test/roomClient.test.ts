import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import type { Capability, RunRecord } from "../protocol";
import { fetchReview, formatReviewReport } from "../review";
import { JoinError, RoomClient, type RoomClientOptions, type StateChange } from "../roomClient";
import { fetchRunDetails, inlineRecord, listRuns } from "../runDetails";
import type { RoomIdentity } from "../sessionRegistry";

// These tests run the extension's client against the real server.
const repoRoot = path.join(__dirname, "..", "..", "..");
const serverModule = path.join(repoRoot, "backend", "dist", "server.js");
const available = fs.existsSync(serverModule);
const options = { skip: available ? false : "build the backend first (npm run build -w backend)" };

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "icpc-ext-client-test-"));
process.env.ICPC_DATA_DIR = dataDir;

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

type Server = { listen(port?: number, host?: string): Promise<number>; close(): Promise<void> };

function memoryTokens() {
  const tokens = new Map<string, string>();
  const key = (identity: RoomIdentity) => `${identity.roomId}|${identity.userName}`;

  return {
    tokens,
    getToken: (identity: RoomIdentity) => tokens.get(key(identity)),
    saveToken: (identity: RoomIdentity, token: string) => void tokens.set(key(identity), token),
    forgetToken: (identity: RoomIdentity) => void tokens.delete(key(identity)),
  };
}

async function withServer(
  serverOptions: Record<string, unknown>,
  callback: (context: {
    serverUrl: string;
    createRoom: () => Promise<string>;
    newClient: (options?: Partial<RoomClientOptions>) => RoomClient;
    tokens: ReturnType<typeof memoryTokens>;
    restart: () => Promise<void>;
    stop: () => Promise<void>;
  }) => Promise<void>
): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createIcpcServer } = require(serverModule) as {
    createIcpcServer: (options: Record<string, unknown>) => Server;
  };
  const create = () =>
    createIcpcServer({ frontendDir: null, log: () => {}, heartbeatMs: 0, ...serverOptions });
  let server = create();
  const port = await server.listen(0, "127.0.0.1");
  const serverUrl = `http://127.0.0.1:${port}`;
  const clients: RoomClient[] = [];
  const sharedTokens = memoryTokens();

  try {
    await callback({
      serverUrl,
      createRoom: async () => {
        const response = await fetch(`${serverUrl}/rooms`, { method: "POST" });
        return ((await response.json()) as { roomId: string }).roomId;
      },
      newClient: (clientOptions = {}) => {
        const client = new RoomClient({
          tokens: sharedTokens,
          reconnectDelaysMs: [30, 60, 120],
          requestTimeoutMs: 3000,
          ...clientOptions,
        });

        clients.push(client);
        return client;
      },
      tokens: sharedTokens,
      stop: () => server.close(),
      restart: async () => {
        await server.close();
        server = create();
        await server.listen(port, "127.0.0.1");
      },
    });
  } finally {
    for (const client of clients) client.disconnect();
    await server.close();
  }
}

function nextChange(
  client: RoomClient,
  predicate: (change: StateChange) => boolean
): Promise<StateChange> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      subscription.dispose();
      reject(new Error("Timed out waiting for a room change"));
    }, 5000);
    const subscription = client.onDidChangeState((change) => {
      if (predicate(change)) {
        clearTimeout(timer);
        subscription.dispose();
        resolve(change);
      }
    });
  });
}

function until(check: () => boolean, label: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = () => {
      if (check()) resolve();
      else if (Date.now() - started > 5000) reject(new Error(`Timed out waiting for ${label}`));
      else setTimeout(poll, 10);
    };

    poll();
  });
}

test("joining gives a seat; a typed code is resolved to the room's id", options, async () => {
  await withServer({}, async ({ serverUrl, createRoom, newClient }) => {
    const roomId = await createRoom();
    const alice = newClient();
    const typed = `${roomId.slice(0, 3)}-${roomId.slice(3)}`.toLowerCase();
    const state = await alice.connect({ serverUrl, roomId: typed, userName: "Alice" });

    assert.equal(state.roomId, roomId);
    assert.equal(alice.roomId, roomId);
    assert.equal(alice.status, "connected");
    assert.equal(alice.isController, true);
    assert.equal(alice.canEdit, true);
    assert.equal(await alice.whenReady(), alice.state);
  });
});

test("a refused join rejects with the server's reason", options, async () => {
  await withServer({}, async ({ serverUrl, createRoom, newClient }) => {
    const roomId = await createRoom();
    const alice = newClient();

    await alice.connect({ serverUrl, roomId, userName: "Alice" });

    const stranger = new RoomClient({ tokens: memoryTokens() });

    await assert.rejects(
      stranger.connect({ serverUrl, roomId: "ZZZZZZ", userName: "Mallory" }),
      (error: unknown) => error instanceof JoinError && error.code === "room_not_found"
    );
    await assert.rejects(
      stranger.connect({ serverUrl, roomId, userName: "Alice" }),
      (error: unknown) => error instanceof JoinError && error.code === "name_taken"
    );
    assert.equal(stranger.status, "idle");
    assert.equal(await stranger.whenReady(), null);

    await assert.rejects(
      stranger.connect({ serverUrl: "http://127.0.0.1:1", roomId, userName: "X" }),
      JoinError
    );
  });
});

test("a locked room refuses a new name at once, whatever the client announces", options, async () => {
  await withServer({}, async ({ serverUrl, createRoom, newClient }) => {
    const roomId = await createRoom();
    const alice = newClient();

    await alice.connect({ serverUrl, roomId, userName: "Alice" });
    await alice.request({ type: "set_room_lock", locked: true }, (state) => state.locked === true);

    // Builds from before the lock treat only "room_full" of these as final,
    // so that is what they get, with the same message, instead of a timeout.
    const variants: Array<[Capability[], string]> = [
      [["lock"], "room_locked"],
      [[], "room_full"],
    ];

    for (const [capabilities, code] of variants) {
      const stranger = new RoomClient({ tokens: memoryTokens(), capabilities, joinTimeoutMs: 30_000 });
      const started = Date.now();

      await assert.rejects(
        stranger.connect({ serverUrl, roomId, userName: "Mallory" }),
        (error: unknown) =>
          error instanceof JoinError &&
          error.code === code &&
          error.message === "This room is locked. Ask a teammate inside to unlock it."
      );
      assert.ok(Date.now() - started < 5000, "refused at once, not after the join timeout");
      assert.equal(stranger.status, "idle");
    }
  });
});

test("a client that announces it sees the idle hand-over countdown; control passes", options, async () => {
  await withServer({ idleHandoverMs: 300 }, async ({ serverUrl, createRoom, newClient }) => {
    const roomId = await createRoom();
    // Alice announces nothing, like an extension build from before the feature.
    const alice = newClient();
    const bob = new RoomClient({ tokens: memoryTokens(), capabilities: ["idle"] });
    const seen: Array<string | null> = [];

    try {
      await alice.connect({ serverUrl, roomId, userName: "Alice" });
      await bob.connect({ serverUrl, roomId, userName: "Bob" });
      assert.equal(bob.can("idle"), true);
      bob.onDidChangeCountdown((countdown) => seen.push(countdown?.requester ?? null));

      const requestedAt = Date.now();

      bob.send({ type: "request_control" });
      await until(() => bob.controlCountdown?.requester === "Bob", "Bob's countdown");
      assert.ok((bob.controlCountdown?.deadline ?? 0) >= requestedAt + 300);
      assert.equal(alice.controlCountdown, null, "a client that did not announce it is told nothing");

      await until(() => bob.isController, "control to pass to Bob");
      await until(() => bob.controlCountdown === null, "the countdown to end");
      assert.equal(alice.canEdit, false);
      assert.deepEqual(seen, ["Bob", null]);
    } finally {
      bob.disconnect();
    }
  });
});

test("a coach joins with that role, watches, and is refused control", options, async () => {
  await withServer({}, async ({ serverUrl, createRoom, newClient }) => {
    const roomId = await createRoom();
    const coach = new RoomClient({ tokens: memoryTokens(), capabilities: ["roles"] });
    const alice = newClient();

    try {
      const first = await coach.connect({ serverUrl, roomId, userName: "Coach", role: "coach" });

      assert.equal(coach.isCoach, true);
      assert.equal(first.currentController, null, "a coach never takes control, even first");

      await alice.connect({ serverUrl, roomId, userName: "Alice" });
      await until(() => coach.state?.currentController === "Alice", "Alice to hold control");
      assert.equal(alice.isCoach, false);
      assert.deepEqual(
        coach.state?.memberStates.find((member) => member.name === "Coach"),
        { name: "Coach", connected: true, role: "coach" }
      );

      await assert.rejects(
        coach.request({ type: "request_control" }, () => false),
        /Coaches watch the room/
      );
      assert.equal(coach.canEdit, false);
    } finally {
      coach.disconnect();
    }
  });
});

test("requests wait for the room to change and surface refusals", options, async () => {
  await withServer({}, async ({ serverUrl, createRoom, newClient }) => {
    const roomId = await createRoom();
    const alice = newClient();
    const bob = newClient();

    await alice.connect({ serverUrl, roomId, userName: "Alice" });
    await bob.connect({ serverUrl, roomId, userName: "Bob" });

    await alice.request({ type: "create_folder", path: "A" }, (state) => state.folders.includes("A"));
    await alice.request({ type: "create_file", path: "A/main.cpp", content: "v0" }, (state) =>
      state.files.some((file) => file.path === "A/main.cpp")
    );
    assert.equal(alice.state?.files[0].content, "v0");

    await assert.rejects(
      alice.request({ type: "create_file", path: "A/main.cpp" }, () => false),
      /already exists/
    );
    await assert.rejects(
      bob.request({ type: "create_file", path: "b.cpp" }, () => false),
      /Only controller/
    );

    // Errors nobody is waiting for are reported as events instead.
    const errors: string[] = [];
    bob.onDidReceiveError((error) => errors.push(error.message));
    bob.send({ type: "delete_item", itemType: "file", path: "A/main.cpp" });
    await until(() => errors.length === 1, "an error event");
    assert.match(errors[0], /Only controller/);
  });
});

test("typed text reaches teammates and never moves the file's modification time", options, async () => {
  await withServer({}, async ({ serverUrl, createRoom, newClient }) => {
    const roomId = await createRoom();
    const alice = newClient();
    const bob = newClient();

    await alice.connect({ serverUrl, roomId, userName: "Alice" });
    await alice.request({ type: "create_file", path: "main.cpp" }, (state) => state.files.length === 1);
    await bob.connect({ serverUrl, roomId, userName: "Bob" });

    const before = alice.fileClock.get("main.cpp").mtime;
    const bobBefore = bob.fileClock.get("main.cpp").mtime;
    const received = nextChange(bob, (change) =>
      change.changes.some((item) => item.path === "main.cpp" && item.type === "changed")
    );

    alice.updateFile("main.cpp", "int main() {}");

    await received;
    assert.equal(bob.state?.files[0].content, "int main() {}");
    assert.equal(alice.state?.files[0].content, "int main() {}");
    // Typing: VS Code must not think the file changed under the typist...
    assert.equal(alice.fileClock.get("main.cpp").mtime, before);
    // ...but the observer's copy did change.
    assert.equal(bob.fileClock.get("main.cpp").mtime > bobBefore, true);

    // An explicit save does move it.
    alice.updateFile("main.cpp", "int main() {}", { saved: true });
    assert.equal(alice.fileClock.get("main.cpp").mtime > before, true);

    assert.throws(() => bob.updateFile("main.cpp", "hacked"), /Only the member with control/);
  });
});

test("text replaced from outside the editors is reported like a teammate's edit", options, async () => {
  await withServer({}, async ({ serverUrl, createRoom, newClient }) => {
    const roomId = await createRoom();
    const alice = newClient();
    const bob = newClient();

    await alice.connect({ serverUrl, roomId, userName: "Alice" });
    await alice.request({ type: "create_file", path: "1.in", content: "old\n" }, (state) => state.files.length === 1);
    await bob.connect({ serverUrl, roomId, userName: "Bob" });

    const before = alice.fileClock.get("1.in").mtime;
    const changes: StateChange[] = [];

    alice.onDidChangeState((change) => changes.push(change));
    alice.updateFile("1.in", "new\n", { external: true });

    // Reported at once, with a new modification time, so that open editors
    // reload the file.
    assert.equal(changes.length, 1);
    assert.deepEqual(changes[0].changes, [{ type: "changed", kind: "file", path: "1.in" }]);
    assert.equal(alice.fileClock.get("1.in").mtime > before, true);
    assert.equal(alice.state?.files[0].content, "new\n");
    await until(() => bob.state?.files[0].content === "new\n", "Bob to receive the new text");
  });
});

test("a room update older than the typist's text does not replace it", options, async () => {
  await withServer({}, async ({ serverUrl, createRoom, newClient }) => {
    const roomId = await createRoom();
    const alice = newClient();
    const bob = newClient();

    await alice.connect({ serverUrl, roomId, userName: "Alice" });
    await alice.request({ type: "create_file", path: "main.cpp" }, (state) => state.files.length === 1);
    await bob.connect({ serverUrl, roomId, userName: "Bob" });

    // Bob makes the server broadcast full updates while Alice types quickly.
    for (let round = 0; round < 40; round++) {
      bob.send({ type: "contest_configure", durationMinutes: 60 + round });
      alice.updateFile("main.cpp", `text ${round}`);
      assert.equal(alice.state?.files[0].content, `text ${round}`);
      await new Promise((resolve) => setImmediate(resolve));
    }

    await until(() => bob.state?.files[0].content === "text 39", "Bob to receive the last edit");
    await until(() => alice.state?.contest.durationMinutes === 99, "the last clock update");
    assert.equal(alice.state?.files[0].content, "text 39");
  });
});

test("control changes flip edit access and touch every file", options, async () => {
  await withServer({}, async ({ serverUrl, createRoom, newClient }) => {
    const roomId = await createRoom();
    const alice = newClient();
    const bob = newClient();

    await alice.connect({ serverUrl, roomId, userName: "Alice" });
    await alice.request({ type: "create_file", path: "main.cpp" }, (state) => state.files.length === 1);
    await bob.connect({ serverUrl, roomId, userName: "Bob" });

    const bobBefore = bob.fileClock.get("main.cpp").mtime;
    const gained = nextChange(bob, (change) => change.accessChanged);
    const lost = nextChange(alice, (change) => change.accessChanged);

    bob.send({ type: "request_control" });
    await until(() => alice.state?.controlRequests.includes("Bob") === true, "the request");
    alice.send({ type: "approve_control", targetUserName: "Bob" });

    await Promise.all([gained, lost]);
    assert.equal(bob.canEdit, true);
    assert.equal(alice.canEdit, false);
    // VS Code re-reads permissions only for files that look changed.
    assert.equal(bob.fileClock.get("main.cpp").mtime > bobBefore, true);
  });
});

test("the connection comes back after a server restart with the same seat", options, async () => {
  await withServer({ controllerGraceMs: 60_000 }, async ({ serverUrl, createRoom, newClient, restart }) => {
    const roomId = await createRoom();
    const alice = newClient();

    await alice.connect({ serverUrl, roomId, userName: "Alice" });
    await alice.request({ type: "create_file", path: "main.py", content: "print(1)" }, (state) =>
      state.files.length === 1
    );

    const statuses: string[] = [];
    alice.onDidChangeStatus((status) => statuses.push(status));

    await restart();
    await until(() => statuses.includes("reconnecting"), "the reconnecting state");
    await until(() => alice.status === "connected", "the reconnect");

    assert.equal(alice.isController, true);
    assert.equal(alice.state?.files[0].content, "print(1)");
    // Editing was paused while offline and is possible again.
    assert.equal(alice.canEdit, true);
    alice.updateFile("main.py", "print(2)");
  });
});

test("with the runs feature, Run History gets summaries and each run comes over HTTP", options, async () => {
  await withServer({}, async ({ serverUrl, createRoom, newClient, tokens }) => {
    const roomId = await createRoom();
    const alice = newClient({ capabilities: ["runs"] });
    const older = newClient();

    await alice.connect({ serverUrl, roomId, userName: "Alice" });
    await older.connect({ serverUrl, roomId, userName: "Old" });
    assert.equal(alice.can("runs"), true);

    const token = tokens.getToken(alice.identity as RoomIdentity) as string;
    const run: RunRecord = {
      id: "run-1",
      runner: "Alice",
      filePath: "main.py",
      language: "python",
      startedAt: "2026-11-21T10:00:00.000Z",
      finishedAt: "2026-11-21T10:00:01.000Z",
      output: "[Finished by Alice]\nExit code: 0\n\nstdout:\nanswer 42\n",
      stdout: "answer 42\n",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      stdinMode: "console",
      stdinContent: "6 7\n",
      status: "ok",
    };

    // Alice holds control, so she may import a snapshot that has a run.
    const imported = await fetch(`${serverUrl}/rooms/${roomId}/snapshot`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        files: [{ path: "main.py", content: "print('answer', 6 * 7)\n" }],
        folders: [],
        activeFilePath: "main.py",
        runHistory: [run],
      }),
    });

    assert.equal(imported.status, 200);
    await until(
      () => alice.state?.runs?.length === 1 && older.state?.runHistory.length === 1,
      "both clients to see the run"
    );

    const [listed] = listRuns(alice.state);

    assert.deepEqual(alice.state?.runHistory, []);
    assert.equal(listed.status, "ok");
    assert.equal(inlineRecord(listed), undefined, "a summary carries no output");
    // A client without the feature still gets full records.
    assert.equal(inlineRecord(listRuns(older.state)[0])?.output, run.output);

    const details = await fetchRunDetails(serverUrl, roomId, listed.id, token);

    assert.equal(details.output, run.output);
    assert.equal(details.stdinContent, "6 7\n");
  });
});

test("a run's file can be restored, and the review read, from the client", options, async () => {
  await withServer({}, async ({ serverUrl, createRoom, newClient, tokens }) => {
    const roomId = await createRoom();
    const alice = newClient({ capabilities: ["runs", "restore", "review"] });

    await alice.connect({ serverUrl, roomId, userName: "Alice" });
    assert.equal(alice.can("restore"), true);
    assert.equal(alice.can("review"), true);

    const token = tokens.getToken(alice.identity as RoomIdentity) as string;
    const imported = await fetch(`${serverUrl}/rooms/${roomId}/snapshot`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        files: [{ path: "main.py", content: "print('now')\n" }],
        folders: [],
        activeFilePath: "main.py",
        runHistory: [
          {
            id: "run-1",
            runner: "Alice",
            filePath: "main.py",
            language: "python",
            startedAt: new Date(Date.now() - 60_000).toISOString(),
            finishedAt: new Date(Date.now() - 59_000).toISOString(),
            output: "then\n",
            stdout: "then\n",
            stderr: "",
            exitCode: 0,
            timedOut: false,
            stdinMode: "console",
            stdinContent: "",
            status: "ok",
            source: { path: "main.py", content: "print('then')\n" },
          },
        ],
      }),
    });

    assert.equal(imported.status, 200);
    await until(() => alice.state?.runs?.length === 1, "the imported run");

    const runId = (alice.state?.runs ?? [])[0].id;

    // As the Restore File command does: wait until the room shows it.
    await alice.request({ type: "restore_run_file", runId, asCopy: true }, (state) =>
      state.files.some((file) => file.path === "main.restored.py")
    );
    assert.equal(alice.state?.activeFilePath, "main.restored.py");
    assert.equal(
      alice.state?.files.find((file) => file.path === "main.restored.py")?.content,
      "print('then')\n"
    );

    const review = await fetchReview(serverUrl, roomId, token);

    assert.deepEqual(review.runs.map((run) => run.id), [runId]);
    assert.equal(review.members[0].name, "Alice");
    assert.match(formatReviewReport(review, roomId), /Alice/);
  });
});

test("leaving frees the seat; a second window replaces the first", options, async () => {
  await withServer({}, async ({ serverUrl, createRoom, newClient }) => {
    const roomId = await createRoom();
    const first = newClient();
    const second = newClient();

    await first.connect({ serverUrl, roomId, userName: "Alice" });

    const ended = new Promise<string>((resolve) => first.onDidEnd(({ reason }) => resolve(reason)));

    // Same token store, so this is the same seat opened again.
    await second.connect({ serverUrl, roomId, userName: "Alice" });
    assert.equal(await ended, "replaced");
    assert.equal(first.status, "ended");
    assert.equal(first.state, null);

    const left = new Promise<string>((resolve) => second.onDidEnd(({ reason }) => resolve(reason)));
    second.leave();
    assert.equal(await left, "left");

    // The name is free again for someone with no token.
    const stranger = new RoomClient({ tokens: memoryTokens() });
    await stranger.connect({ serverUrl, roomId, userName: "Alice" });
    stranger.disconnect();
  });
});

test("the controller's cursor and pointers reach teammates whose client understands them", options, async () => {
  await withServer({}, async ({ serverUrl, createRoom }) => {
    const roomId = await createRoom();
    const tokens = memoryTokens();
    const clients: RoomClient[] = [];
    const join = async (userName: string, capabilities: Capability[] = ["presence"]) => {
      const client = new RoomClient({ tokens, capabilities, requestTimeoutMs: 3000 });

      clients.push(client);
      await client.connect({ serverUrl, roomId, userName });
      return client;
    };
    const selections = [{ anchor: { line: 1, ch: 0 }, head: { line: 1, ch: 2 } }];

    try {
      const alice = await join("Alice");

      await alice.request({ type: "create_file", path: "main.cpp", content: "int main() {\n}\n" }, (state) =>
        state.files.length === 1
      );

      const bob = await join("Bob");
      // A client from before presence existed announces nothing.
      const carol = await join("Carol", []);

      alice.shareCursor("main.cpp", selections);
      await until(() => bob.presence.cursor !== null, "Bob to see Alice's cursor");
      assert.deepEqual(bob.presence.cursor, { userName: "Alice", path: "main.cpp", selections });

      // Someone who joins later sees it too, right after the room.
      const dave = await join("Dave");

      await until(() => dave.presence.cursor?.userName === "Alice", "Dave to see Alice's cursor");

      // An observer has no cursor to share.
      bob.shareCursor("main.cpp", selections);

      // Anyone points; the others see it, and the pointer's own window shows it.
      assert.ok(bob.point("main.cpp", 1, 0));
      await until(
        () => alice.presence.pointers(Date.now()).some((pointer) => pointer.userName === "Bob"),
        "Alice to see Bob's pointer"
      );

      const [seen] = alice.presence.pointers(Date.now());

      assert.deepEqual([seen.startLine, seen.endLine, seen.source], [0, 1, "remote"]);
      assert.equal(bob.presence.pointers(Date.now())[0].source, "local");
      assert.equal(alice.presence.cursor, null, "nobody draws their own cursor");

      // When control moves, the cursor is gone for everyone.
      bob.send({ type: "request_control" });
      await until(() => alice.state?.controlRequests.includes("Bob") === true, "the request");
      alice.send({ type: "approve_control", targetUserName: "Bob" });
      await until(() => dave.presence.cursor === null, "the cursor to be cleared");
      assert.equal(bob.presence.cursor, null);

      // Carol's client heard none of it.
      assert.equal(carol.presence.cursor, null);
      assert.deepEqual(carol.presence.pointers(Date.now()), []);
    } finally {
      for (const client of clients) client.disconnect();
    }
  });
});
