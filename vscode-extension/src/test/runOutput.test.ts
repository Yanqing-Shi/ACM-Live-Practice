import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import type { ClientMessage, RoomStateMessage, RunOutputMessage, RunResultMessage, ServerMessage } from "../protocol";
import { RoomClient, type TokenStore } from "../roomClient";
import { RunOutputLog, type ChannelUpdate } from "../runOutput";

function result(status: RunResultMessage["status"], output: string, runId = "run_1"): RunResultMessage {
  return {
    type: "run_result",
    output,
    stdout: "",
    stderr: "",
    exitCode: status === "ok" ? 0 : null,
    timedOut: false,
    runner: "Alice",
    status,
    runId,
  };
}

function chunk(stream: "stdout" | "stderr", data: string, extra: Partial<RunOutputMessage> = {}): RunOutputMessage {
  return { type: "run_output", runId: "run_1", stream, data, ...extra };
}

/** The channel's text after the updates, as VS Code would show it. */
function channel(updates: Array<ChannelUpdate | null>): string {
  let text = "";

  for (const update of updates) {
    if (!update) continue;

    text = "replace" in update ? update.replace : text + update.append;
  }

  return text;
}

test("a running program's output is added to the channel, and its result replaces it", () => {
  const log = new RunOutputLog();
  const updates = [
    log.result(result("queued", "[Queued, position 1]\n")),
    log.result(result("running", "[Running by Alice...]\n")),
    log.output(chunk("stdout", "step 1\n")),
    log.output(chunk("stderr", "warn\n")),
    log.output(chunk("stdout", "step 2\n")),
  ];

  assert.equal(channel(updates), "[Running by Alice...]\nstep 1\nwarn\nstep 2\n");
  assert.equal(log.text, channel(updates));
  assert.deepEqual(
    updates.map((update) => update && Boolean(update.reveal)),
    [false, false, true, false, false],
    "the channel is shown once, when the program starts printing"
  );

  const final = log.result(result("ok", "[Finished by Alice]\nstdout:\nstep 1\nstep 2\n"));

  assert.deepEqual(final, { replace: "[Finished by Alice]\nstdout:\nstep 1\nstep 2\n" });
  assert.equal(log.output(chunk("stdout", "late\n")), null, "the run is over");
});

test("a window that joins mid-run is caught up; a new run starts afresh", () => {
  const log = new RunOutputLog();
  const updates = [
    log.result(result("running", "[Running by Alice...]\n")),
    log.output(chunk("stdout", "so far\n", { reset: true })),
    log.output(chunk("stderr", "oops\n", { reset: true })),
    log.output(chunk("stdout", "more\n")),
  ];

  assert.equal(channel(updates), "[Running by Alice...]\nso far\noops\nmore\n");

  // Output of a run whose start this window never saw.
  const next = log.output(chunk("stdout", "fresh\n", { runId: "run_2" }));

  assert.deepEqual(next, { replace: "fresh\n", reveal: true });
});

test("while something else is shown in the channel, live output waits for the next result", () => {
  const log = new RunOutputLog();

  log.result(result("running", "[Running by Alice...]\n"));
  log.output(chunk("stdout", "one\n"));
  log.detach();
  assert.equal(log.output(chunk("stdout", "two\n")), null);
  assert.deepEqual(log.result(result("running", "[Running by Alice...]\n")), {
    replace: "[Running by Alice...]\none\ntwo\n",
  });
});

const tokens: TokenStore = { getToken: () => undefined, saveToken: () => {}, forgetToken: () => {} };

function roomState(): RoomStateMessage {
  return {
    type: "room_state",
    roomId: "ABCDEF",
    members: ["Alice"],
    memberStates: [{ name: "Alice", connected: true }],
    currentController: "Alice",
    controlRequests: [],
    files: [{ path: "steps.py", content: "print(1)\n" }],
    folders: [],
    activeFilePath: "steps.py",
    consoleInput: "",
    stdinMode: "console",
    runHistory: [],
    controlTimeline: [],
    contest: { durationMinutes: 300, startedAt: null, endedAt: null },
    running: true,
    serverTime: new Date().toISOString(),
  };
}

test("the client announces live output and passes each piece on in order", async () => {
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
        const reply: ServerMessage[] = [
          { type: "session", roomId: "ABCDEF", userName: "Alice", sessionToken: "t", caps: ["live_output"] },
          roomState(),
        ];

        for (const item of reply) connection.send(JSON.stringify(item));
      }
    });
  });

  const client = new RoomClient({ tokens, capabilities: ["live_output"] });
  const log = new RunOutputLog();
  const updates: Array<ChannelUpdate | null> = [];

  client.onDidReceiveRunResult((message) => updates.push(log.result(message)));
  client.onDidReceiveRunOutput((message) => updates.push(log.output(message)));

  try {
    await client.connect({
      serverUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      roomId: "ABCDEF",
      userName: "Alice",
    });

    const join = received.find((message) => message.type === "join_room");

    assert.ok(join && join.type === "join_room");
    assert.deepEqual(join.caps, ["live_output"]);
    assert.equal(client.can("live_output"), true);

    const send = (message: ServerMessage) => (socket as WebSocket | null)?.send(JSON.stringify(message));

    send(result("running", "[Running by Alice...]\n"));
    send(chunk("stdout", "a\n"));
    send(chunk("stdout", "b\n"));
    send(result("ok", "[Finished by Alice]\nstdout:\na\nb\n"));

    for (let waited = 0; updates.length < 4; waited += 5) {
      assert.ok(waited < 3000, "the messages arrive");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    assert.equal(channel(updates.slice(0, 3)), "[Running by Alice...]\na\nb\n");
    assert.equal(channel(updates), "[Finished by Alice]\nstdout:\na\nb\n");
  } finally {
    client.disconnect();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
