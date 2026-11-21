import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { WebSocketServer } from "ws";
import type { ClientMessage, RoomStateMessage, ServerMessage } from "../protocol";
import { RoomClient, type TokenStore } from "../roomClient";

const tokens: TokenStore = {
  getToken: () => undefined,
  saveToken: () => {},
  forgetToken: () => {},
};

function roomState(): RoomStateMessage {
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
    serverTime: new Date().toISOString(),
  };
}

/** A stand-in server that records the join and answers with `session`. */
async function fakeServer(sessionCaps: unknown) {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  const received: ClientMessage[] = [];

  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  server.on("connection", (socket) => {
    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString()) as ClientMessage;

      received.push(message);

      if (message.type === "join_room") {
        const session: Record<string, unknown> = {
          type: "session",
          roomId: "ABCDEF",
          userName: message.userName,
          sessionToken: "token",
        };

        if (sessionCaps !== undefined) session.caps = sessionCaps;
        socket.send(JSON.stringify(session as ServerMessage));
        socket.send(JSON.stringify(roomState()));
      }
    });
  });

  const port = (server.address() as AddressInfo).port;

  return {
    serverUrl: `http://127.0.0.1:${port}`,
    received,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("the client announces itself and its features when it joins", async () => {
  const server = await fakeServer(["tests", 7]);
  const client = new RoomClient({ tokens, client: { app: "vscode", version: "1.2.3" } });

  try {
    await client.connect({ serverUrl: server.serverUrl, roomId: "ABCDEF", userName: "Alice" });

    const join = server.received.find((message) => message.type === "join_room");

    assert.ok(join && join.type === "join_room");
    assert.deepEqual(join.client, { app: "vscode", version: "1.2.3" });
    assert.deepEqual(join.caps, []);
    // Only well-formed names are kept from the server's list.
    assert.deepEqual([...client.serverCapabilities], ["tests"]);
  } finally {
    client.disconnect();
    await server.close();
  }
});

test("a server from before the handshake offers no optional features", async () => {
  const server = await fakeServer(undefined);
  const client = new RoomClient({ tokens });

  try {
    await client.connect({ serverUrl: server.serverUrl, roomId: "ABCDEF", userName: "Alice" });
    assert.equal(client.serverCapabilities.size, 0);
  } finally {
    client.disconnect();
    await server.close();
  }
});

test("cursors and pointers are sent only to a server that listed presence", async () => {
  const cases: Array<[unknown, boolean]> = [
    [undefined, false],
    [[], false],
    [["presence"], true],
  ];

  for (const [sessionCaps, listed] of cases) {
    const server = await fakeServer(sessionCaps);
    const client = new RoomClient({ tokens, capabilities: ["presence"] });

    try {
      await client.connect({ serverUrl: server.serverUrl, roomId: "ABCDEF", userName: "Alice" });

      const join = server.received.find((message) => message.type === "join_room");

      assert.ok(join && join.type === "join_room");
      assert.deepEqual(join.caps, ["presence"]);

      client.shareCursor("a.cpp", [{ anchor: { line: 0, ch: 0 }, head: { line: 0, ch: 2 } }]);

      if (listed) {
        assert.ok(client.point("a.cpp", 0, 0));
      } else {
        assert.throws(() => client.point("a.cpp", 0, 0), /cannot show pointers/);
      }

      await new Promise((resolve) => setTimeout(resolve, 50));

      const types = server.received.map((message) => message.type);

      assert.equal(types.includes("update_cursor"), listed, JSON.stringify(sessionCaps));
      assert.equal(types.includes("point"), listed, JSON.stringify(sessionCaps));
    } finally {
      client.disconnect();
      await server.close();
    }
  }
});
