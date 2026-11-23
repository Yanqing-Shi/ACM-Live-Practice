import assert from "assert/strict";
import fs from "fs";
import path from "path";
import test from "node:test";
import { WebSocket } from "ws";
import { ROOM_LIMITS } from "./limits";
import { appendControlEvent } from "./events";
import {
  deleteRoomFromDisk,
  loadRoomFromDisk,
  saveRoomToDisk,
} from "./persistence";
import { broadcastRoomStateMessage, buildRoomStateMessage } from "./roomBroadcast";
import {
  addClientToRoom,
  createDefaultRoom,
  createFile,
  createFolder,
  detachClient,
  requestControl,
  updateActiveFileContent,
} from "./roomActions";
import { findRunDetails, recordRun, runDetailsPath } from "./runDetails";
import { claimSeat } from "./session";
import {
  buildRoomSnapshot,
  restoreRoomFromSnapshot,
} from "./snapshot";
import type {
  Capability,
  ClientInfo,
  ControlEvent,
  Room,
  RoomStateMessage,
  RunDetails,
  RunRecord,
  RunSummary,
} from "./types";

/** A connected member of `room` with a seat; a coach when `role` says so. */
function seat(room: Room, userName: string, role?: "coach"): ClientInfo {
  const client = { socket: { readyState: 1 } as ClientInfo["socket"], userName };

  claimSeat(room, userName, undefined, { role });
  addClientToRoom(room, client);
  return client;
}

function createRunRecord(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: "run-1",
    runner: "Alice",
    filePath: "src/main.py",
    language: "python",
    startedAt: "2026-05-15T00:00:00.000Z",
    finishedAt: "2026-05-15T00:00:01.000Z",
    output: "ok",
    stdout: "ok\n",
    stderr: "",
    exitCode: 0,
    timedOut: false,
    stdinMode: "file",
    stdinContent: "from-file\n",
    ...overrides,
  };
}

function roomFilePath(roomId: string): string {
  return path.resolve(
    process.cwd(),
    "data",
    "rooms",
    `${encodeURIComponent(roomId)}.json`
  );
}

function uniqueRoomId(label: string): string {
  return `codex-${label}-${process.pid}-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

test("empty room snapshot remains valid", () => {
  const room = createDefaultRoom();

  const snapshot = buildRoomSnapshot("empty-room", room);

  assert.deepEqual(snapshot.files, []);
  assert.deepEqual(snapshot.folders, []);
  assert.equal(snapshot.activeFilePath, "");
  assert.equal(snapshot.consoleInput, "");
  assert.equal(snapshot.stdinMode, "console");
  assert.deepEqual(snapshot.runHistory, []);
  assert.deepEqual(snapshot.controlTimeline, []);
});

/** `count` control events, a minute apart, alternating between two members. */
function controlEvents(count: number): ControlEvent[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `control-${index}`,
    type: "approved" as const,
    createdAt: new Date(Date.parse("2026-11-21T08:00:00.000Z") + index * 60_000).toISOString(),
    actor: index % 2 ? "Bob" : "Alice",
    targetUserName: index % 2 ? "Alice" : "Bob",
    previousController: index % 2 ? "Bob" : "Alice",
    nextController: index % 2 ? "Alice" : "Bob",
  }));
}

test("the room keeps 1,000 control events; room updates carry the latest 100", () => {
  const room = createDefaultRoom();

  room.controlTimeline = controlEvents(999);
  appendControlEvent(room, { type: "requested", actor: "Carol", nextController: "Alice" });
  appendControlEvent(room, { type: "rejected", actor: "Alice", nextController: "Alice" });

  assert.equal(room.controlTimeline.length, 1000);
  assert.equal(room.controlTimeline[0].id, "control-1");
  assert.equal(room.controlTimeline[999].type, "rejected");

  const timeline = buildRoomStateMessage("timeline", room).controlTimeline;

  assert.equal(timeline.length, 100);
  assert.deepEqual(timeline, room.controlTimeline.slice(-100));
  assert.equal(buildRoomSnapshot("timeline", room).controlTimeline.length, 1000);
});

/** A room update without the fields that differ between the two shapes. */
function withoutRunFields(message: RoomStateMessage): Partial<RoomStateMessage> {
  const copy: Partial<RoomStateMessage> = { ...message };

  delete copy.runHistory;
  delete copy.runs;
  delete copy.serverTime;
  return copy;
}

test("room_state lists full run records, or summaries without output and input", () => {
  const room = createDefaultRoom();
  const ok = createRunRecord({
    id: "run-ok",
    status: "ok",
    cpuTimeMs: 12,
    wallTimeMs: 30,
    memoryKb: 2048,
    outputTruncated: false,
  });
  // Recorded before verdicts existed: the summary still has a status.
  const old = createRunRecord({
    id: "run-old",
    output: "[Compile failed]\n\nmain.cpp:1:1: error: expected ';'\n",
    stdout: "",
    stderr: "main.cpp:1:1: error: expected ';'\n",
    exitCode: 1,
  });

  createFile(room, "src/main.py", "print(input())\n");
  recordRun(room, ok, { path: "src/main.py", content: "print(input())\n" });
  recordRun(room, old);

  const full = buildRoomStateMessage("shapes", room);

  // Older clients get full records as before, never the source.
  assert.deepEqual(full.runHistory, [ok, { ...old, status: "compile_error" }]);
  assert.equal(Object.prototype.hasOwnProperty.call(full, "runs"), false);

  const slim = buildRoomStateMessage("shapes", room, "summaries");
  const common = {
    runner: "Alice",
    filePath: "src/main.py",
    language: "python",
    startedAt: "2026-05-15T00:00:00.000Z",
    finishedAt: "2026-05-15T00:00:01.000Z",
    timedOut: false,
    stdinMode: "file",
  };

  assert.deepEqual(slim.runHistory, []);
  assert.deepEqual(slim.runs, [
    {
      ...common,
      id: "run-ok",
      exitCode: 0,
      status: "ok",
      cpuTimeMs: 12,
      wallTimeMs: 30,
      memoryKb: 2048,
      outputTruncated: false,
    },
    { ...common, id: "run-old", exitCode: 1, status: "compile_error" },
  ]);
  // Everything else is the same in both shapes.
  assert.deepEqual(withoutRunFields(slim), withoutRunFields(full));
  // The room keeps summaries; the details are kept apart.
  assert.deepEqual(room.runHistory, slim.runs);
  assert.equal(findRunDetails("shapes", room, "run-old")?.stdinContent, "from-file\n");
});

test("room updates list the latest 50 of the runs a room keeps", () => {
  const room = createDefaultRoom();

  for (let index = 0; index < 520; index++) {
    recordRun(room, createRunRecord({ id: `run-${index}`, output: `output ${index}` }));
  }

  // The room keeps 500 runs, and room updates carry the latest 50.
  assert.equal(room.runHistory.length, 500);
  assert.equal(room.runHistory[0].id, "run-20");

  const slim = buildRoomStateMessage("latest", room, "summaries");
  const full = buildRoomStateMessage("latest", room);

  assert.deepEqual(slim.runs?.map((run) => run.id), room.runHistory.slice(-50).map((run) => run.id));
  assert.deepEqual(full.runHistory.map((run) => run.id), slim.runs?.map((run) => run.id));
  assert.equal(full.runHistory[49].output, "output 519");
});

function fakeClient(
  userName: string,
  caps: Capability[],
  editSeq?: number
): ClientInfo & { sent: string[] } {
  const sent: string[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    send: (data: string) => sent.push(data),
  } as unknown as WebSocket;

  return { userName, socket, caps: new Set(caps), editSeq, sent };
}

/** How many times `action` calls JSON.stringify. */
function countSerialisations(action: () => void): number {
  const stringify = JSON.stringify;
  let calls = 0;

  JSON.stringify = ((...args: Parameters<typeof stringify>) => {
    calls += 1;
    return stringify(...args);
  }) as typeof JSON.stringify;

  try {
    action();
  } finally {
    JSON.stringify = stringify;
  }

  return calls;
}

test("a room update is serialised once per shape, with each connection's acknowledgement", () => {
  const room = createDefaultRoom();
  const oldOne = fakeClient("Old1", [], 3);
  const newOne = fakeClient("New1", ["runs"], 5);
  const oldTwo = fakeClient("Old2", []);
  const newTwo = fakeClient("New2", ["runs"]);

  recordRun(room, createRunRecord());
  room.clients = [oldOne, newOne, oldTwo, newTwo];

  assert.equal(countSerialisations(() => broadcastRoomStateMessage("ROOM01", room)), 2);

  const received = (client: { sent: string[] }) => {
    assert.equal(client.sent.length, 1);
    return JSON.parse(client.sent[0]) as RoomStateMessage;
  };

  assert.deepEqual(
    [oldOne, newOne, oldTwo, newTwo].map((client) => received(client).ackSeq),
    [3, 5, 0, 0]
  );

  for (const client of [oldOne, oldTwo]) {
    assert.equal(received(client).runHistory[0].output, "ok");
    assert.equal(received(client).runs, undefined);
  }

  for (const client of [newOne, newTwo]) {
    assert.deepEqual(received(client).runHistory, []);
    assert.equal(received(client).runs?.[0].id, "run-1");
  }

  // Connections that all want one shape share one serialisation, and
  // nothing is serialised for nobody.
  room.clients = [fakeClient("Old3", []), fakeClient("Old4", [])];
  assert.equal(countSerialisations(() => broadcastRoomStateMessage("ROOM01", room)), 1);
  room.clients = [];
  assert.equal(countSerialisations(() => broadcastRoomStateMessage("ROOM01", room)), 0);
});

/** `line` repeated up to `length` characters. */
function textOf(line: string, length: number): string {
  return line.repeat(Math.ceil(length / line.length)).slice(0, length);
}

/** A workspace in the middle of a contest: six problems and a template. */
function contestRoom(): Room {
  const room = createDefaultRoom();

  createFile(room, "template.cpp", textOf("#include <bits/stdc++.h>\nusing namespace std;\n", 1500));

  for (const problem of ["A", "B", "C", "D", "E", "F"]) {
    createFile(
      room,
      `${problem}/main.cpp`,
      textOf("    for (int i = 0; i < n; i++) cin >> a[i];\n", 2500)
    );
    createFile(room, `${problem}/input.in`, "3\n1 2 3\n4 5 6\n7 8 9\n");
  }

  return room;
}

/**
 * Run records like a practice session's: mostly accepted runs with short
 * output, some compile errors with a screen of compiler messages, a few
 * runtime errors and time limits. The text is laid out as the runner does.
 */
function typicalRun(index: number): RunRecord {
  const started = Date.parse("2026-11-21T10:00:00.000Z") + index * 90_000;
  const kind = index % 25 < 18 ? "ok" : index % 25 < 22 ? "compile" : index % 25 < 24 ? "crash" : "slow";
  const stdin = textOf("3\n1 2 3\n4 5 6\n7 8 9\n", 80);
  const stdout = kind === "ok" ? textOf("6 15 24 1000000007\n", 120) : kind === "crash" ? "6\n15\n" : "";
  const stderr =
    kind === "compile"
      ? textOf(
          "A/main.cpp:14:5: error: 'dp' was not declared in this scope\n   14 |     dp[i] = max(dp[i - 1], a[i]);\n      |     ^~\n",
          1200
        )
      : kind === "crash"
        ? textOf("terminate called after throwing an instance of 'std::out_of_range'\n", 150)
        : "";
  const usage = "[CPU 4 ms, wall 12 ms, memory 3.4 MB]\n[Workspace files synced]\n";
  const output =
    kind === "compile"
      ? `[Compile failed]\n\n${stderr}`
      : kind === "slow"
        ? `[Time limit exceeded by Alice]\nProgram timed out after 3 seconds.\n\n[Input mode: Console]\n\n(No console output)\n\n${usage}`
        : `[Finished by Alice]\nExit code: ${kind === "ok" ? 0 : 134}\n\n[Input mode: Console]\n\n` +
          `stdout:\n${stdout}\n${stderr ? `stderr:\n${stderr}\n` : ""}\n${usage}`;

  return {
    id: `run_${started}_${index.toString(36).padStart(8, "k")}`,
    runner: "Alice",
    filePath: `${"ABCDEF"[index % 6]}/main.cpp`,
    language: "cpp",
    startedAt: new Date(started).toISOString(),
    finishedAt: new Date(started + 1400).toISOString(),
    output,
    stdout,
    stderr,
    exitCode: kind === "ok" ? 0 : kind === "crash" ? 134 : kind === "compile" ? 1 : null,
    timedOut: kind === "slow",
    stdinMode: "console",
    stdinContent: stdin,
    status:
      kind === "ok" ? "ok" : kind === "compile" ? "compile_error" : kind === "crash" ? "runtime_error" : "time_limit",
    cpuTimeMs: kind === "slow" ? 3001 : 4,
    wallTimeMs: kind === "slow" ? 3050 : 12,
    memoryKb: 3482,
    outputTruncated: false,
  };
}

/** A record whose every text field was cut at the history limit. */
function largestRun(index: number): RunRecord {
  const keep = ROOM_LIMITS.storedRunOutputSize;
  const clipped = (length: number) => `${"x".repeat(length)}\n[... truncated for history]\n`;

  return {
    ...typicalRun(index),
    output: clipped(keep * 2),
    stdout: clipped(keep),
    stderr: clipped(keep),
    stdinContent: clipped(keep),
  };
}

test("with 50 runs in the history, summaries keep room updates small", (t) => {
  const bytes = (message: RoomStateMessage) =>
    Buffer.byteLength(`${JSON.stringify(message).slice(0, -1)},"ackSeq":0}`);
  const kib = (size: number) => `${(size / 1024).toFixed(1)} KiB`;
  const measure = (label: string, makeRun: (index: number) => RunRecord) => {
    const room = contestRoom();

    for (let index = 0; index < 50; index++) recordRun(room, makeRun(index));

    const full = bytes(buildRoomStateMessage("ABCDEF", room));
    const slim = bytes(buildRoomStateMessage("ABCDEF", room, "summaries"));
    const empty = bytes(buildRoomStateMessage("ABCDEF", contestRoom()));

    t.diagnostic(
      `${label}: full records ${kib(full)}, summaries ${kib(slim)} ` +
        `(the same room with no runs: ${kib(empty)})`
    );
    return { full, slim, empty };
  };

  const typical = measure("typical room_state, 50 runs", typicalRun);
  const largest = measure("largest room_state, 50 runs at the history limits", largestRun);

  // A summary costs the same whatever the run printed.
  assert.equal(largest.slim, typical.slim);
  assert.ok(typical.slim < typical.full);
  assert.ok(largest.full > 3.5 * 1024 * 1024);
  assert.ok(largest.slim - largest.empty < 25 * 1024);
});

test("non-empty snapshot includes workspace state and control timeline only", () => {
  const room = createDefaultRoom();
  createFolder(room, "src/tests");
  createFile(room, "src/main.py");
  updateActiveFileContent(room, "print(input())\n");
  room.consoleInput = "console value\n";
  room.stdinMode = "file";
  recordRun(room, createRunRecord(), { path: "src/main.py", content: "print(input())\n" });
  room.controlTimeline = [
    {
      id: "control-1",
      type: "requested",
      createdAt: "2026-05-15T00:00:00.000Z",
      actor: "Bob",
      targetUserName: "Alice",
      previousController: "Alice",
      nextController: "Alice",
    },
  ];

  const snapshot = buildRoomSnapshot("non-empty-room", room);

  assert.deepEqual(snapshot.files, [
    { path: "src/main.py", content: "print(input())\n" },
  ]);
  assert.deepEqual(snapshot.folders, ["src", "src/tests"]);
  assert.equal(snapshot.activeFilePath, "src/main.py");
  assert.equal(snapshot.consoleInput, "console value\n");
  assert.equal(snapshot.stdinMode, "file");
  assert.equal(snapshot.runHistory[0].stdinMode, "file");
  assert.equal((snapshot.runHistory[0] as RunDetails).stdinContent, "from-file\n");
  assert.deepEqual((snapshot.runHistory[0] as RunDetails).source, {
    path: "src/main.py",
    content: "print(input())\n",
  });
  assert.equal(snapshot.controlTimeline[0].type, "requested");
});

test("a snapshot has the newest runs in full while they fit, and summaries for the rest", () => {
  const room = createDefaultRoom();
  const big = "x".repeat(700 * 1024);

  for (let index = 0; index < 6; index++) {
    recordRun(room, createRunRecord({ id: `run-${index}`, stdout: big }));
  }

  const runs = buildRoomSnapshot("budget", room).runHistory;
  const full = runs.map((run) => "stdout" in run);

  // 2 MiB holds the details of the two newest runs, not a third.
  assert.deepEqual(full, [false, false, false, false, true, true]);
  assert.deepEqual(runs.map((run) => run.id), room.runHistory.map((run) => run.id));
  assert.ok(Buffer.byteLength(JSON.stringify(runs)) < 2 * 1024 * 1024 + 4096);
});

test("snapshot restore sanitizes run history and timeline, and ignores unknown fields", () => {
  const room = createDefaultRoom();

  restoreRoomFromSnapshot(room, {
    files: [{ path: "main.py", content: "print('x')\n" }],
    folders: [],
    activeFilePath: "main.py",
    consoleInput: "shared stdin\n",
    stdinMode: "console",
    runHistory: [
      {
        id: "old-run",
        runner: "Alice",
        filePath: "main.py",
        language: "python",
        startedAt: "2026-05-15T00:00:00.000Z",
        finishedAt: "2026-05-15T00:00:01.000Z",
        output: "legacy",
        stdout: "legacy\n",
        stderr: "",
        exitCode: 0,
        timedOut: false,
        stdinMode: "console",
      },
    ],
    controlTimeline: [
      {
        id: "control-legacy",
        type: "assigned",
        createdAt: "2026-05-15T00:00:00.000Z",
        actor: "system",
        nextController: "Alice",
      },
      "not an event",
      { id: "no-time", type: "assigned", nextController: "Bob" },
    ],
    auditEvents: [{ id: "audit-legacy" }],
  });

  assert.equal(room.activeFilePath, "main.py");
  assert.equal(room.consoleInput, "shared stdin\n");
  assert.equal(room.stdinMode, "console");
  assert.equal(room.runHistory[0].stdinMode, "console");
  // Runs get new ids on import; their details come along.
  assert.notEqual(room.runHistory[0].id, "old-run");
  assert.equal(findRunDetails("restore", room, room.runHistory[0].id)?.output, "legacy");
  assert.equal(findRunDetails("restore", room, room.runHistory[0].id)?.stdinContent, "");
  assert.equal(Object.prototype.hasOwnProperty.call(room, "auditEvents"), false);
  // Events without a time are dropped. Nobody is in this room, so the
  // imported timeline ends by handing control from Alice to nobody.
  assert.deepEqual(
    room.controlTimeline.map((event) => [event.id, event.previousController, event.nextController]),
    [
      ["control-legacy", undefined, "Alice"],
      [room.controlTimeline[1].id, "Alice", null],
    ]
  );
  assert.equal(room.controlTimeline[1].note, "Snapshot imported");
});

test("the room lock travels in snapshots and room updates", () => {
  const room = createDefaultRoom();

  assert.equal(buildRoomStateMessage("lock-room", room).locked, false);

  room.locked = true;
  assert.equal(buildRoomStateMessage("lock-room", room).locked, true);

  const snapshot = JSON.parse(JSON.stringify(buildRoomSnapshot("lock-room", room)));
  const restored = createDefaultRoom();

  assert.equal(snapshot.locked, true);
  restoreRoomFromSnapshot(restored, snapshot);
  assert.equal(restored.locked, true);
});

test("a snapshot from before the lock leaves the room's lock as it is", () => {
  const oldSnapshot = { files: [{ path: "main.py", content: "print(1)\n" }], folders: [] };
  const fresh = createDefaultRoom();
  const locked = createDefaultRoom();

  locked.locked = true;
  restoreRoomFromSnapshot(fresh, oldSnapshot);
  restoreRoomFromSnapshot(locked, oldSnapshot);

  assert.equal(fresh.locked, false);
  // Importing an old file must not open a locked room to anyone with the code.
  assert.equal(locked.locked, true);

  restoreRoomFromSnapshot(locked, { ...oldSnapshot, locked: false });
  assert.equal(locked.locked, false);
});

test("an import keeps who holds control and who asks; the file cannot hand it to a coach", () => {
  const room = createDefaultRoom();

  seat(room, "Alice");
  seat(room, "Bob");
  seat(room, "Coach", "coach");
  requestControl(room, "Bob");

  restoreRoomFromSnapshot(room, {
    files: [{ path: "main.py", content: "print(1)\n" }],
    folders: [],
    currentController: "Coach",
    controlRequests: ["Coach"],
  });

  assert.equal(room.currentController, "Alice");
  assert.deepEqual(room.controlRequests, ["Bob"]);
  assert.equal(room.files[0].path, "main.py");
});

test("an import replaces a controller who is gone, never with a coach", () => {
  const room = createDefaultRoom();
  const alice = seat(room, "Alice");

  seat(room, "Coach", "coach");
  detachClient(room, alice);

  const snapshot = { files: [], folders: [], currentController: "Coach" };

  restoreRoomFromSnapshot(room, snapshot);
  assert.equal(room.currentController, null, "only a coach is left");

  seat(room, "Bob");
  assert.equal(room.currentController, "Bob", "the first of the team to arrive takes it");
});

test("room updates mark coaches' seats", () => {
  const room = createDefaultRoom();

  seat(room, "Alice");
  seat(room, "Coach", "coach");

  assert.deepEqual(buildRoomStateMessage("roles", room).memberStates, [
    { name: "Alice", connected: true },
    { name: "Coach", connected: true, role: "coach" },
  ]);
});

test("restored and loaded run histories give every run its own id", () => {
  // Runs are fetched by id, so a hand-edited file must not hide one.
  const runs = [undefined, "dup", "dup", "", "keep"].map((id) => ({ ...createRunRecord(), id }));
  const room = createDefaultRoom();

  restoreRoomFromSnapshot(room, { files: [], folders: [], activeFilePath: "", runHistory: runs });

  const restored = room.runHistory.map((record) => record.id);

  // An import makes every id new, so nothing cached under an old id applies.
  assert.equal(new Set(restored).size, runs.length);
  assert.equal(restored.every((id) => /^run_\d+_/.test(id)), true);

  const roomId = uniqueRoomId("run-ids");
  const filePath = roomFilePath(roomId);

  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({ files: [], runHistory: runs }), "utf8");

    const loaded = (loadRoomFromDisk(roomId) as Room).runHistory.map((record) => record.id);

    assert.equal(new Set(loaded).size, runs.length);
    // Loading the same file again gives the same ids, so a run listed while
    // the room was loaded can still be fetched after it was unloaded.
    assert.deepEqual((loadRoomFromDisk(roomId) as Room).runHistory.map((record) => record.id), loaded);
  } finally {
    deleteRoomFromDisk(roomId);
  }
});

test("compileCached and stopped survive saving and snapshot import; malformed values are dropped", () => {
  const roomId = uniqueRoomId("compile-cached");
  const room = createDefaultRoom();
  const malformed = { ...createRunRecord({ id: "run-2" }), compileCached: "yes", stopped: 1 };

  recordRun(room, createRunRecord({ compileCached: true, stopped: true }));
  room.runHistory.push(malformed as unknown as RunSummary);
  // The way to stop the room's job exists only while it runs.
  room.runStop = new AbortController();

  try {
    saveRoomToDisk(roomId, room);

    const saved = fs.readFileSync(roomFilePath(roomId), "utf8");
    const loaded = loadRoomFromDisk(roomId) as Room;

    assert.equal(saved.includes("runStop"), false);
    assert.equal(loaded.runHistory[0].compileCached, true);
    assert.equal(loaded.runHistory[0].stopped, true);
    assert.equal("compileCached" in loaded.runHistory[1], false);
    assert.equal("stopped" in loaded.runHistory[1], false);
  } finally {
    deleteRoomFromDisk(roomId);
  }

  const restored = createDefaultRoom();

  restoreRoomFromSnapshot(restored, {
    files: [],
    runHistory: JSON.parse(JSON.stringify(room.runHistory)),
  });
  assert.equal(restored.runHistory[0].compileCached, true);
  assert.equal(restored.runHistory[0].stopped, true);
  assert.equal("compileCached" in restored.runHistory[1], false);
  assert.equal("stopped" in restored.runHistory[1], false);
});

test("a test run's history entry keeps its kind and summary; the live results are not saved", () => {
  const roomId = uniqueRoomId("test-run");
  const room = createDefaultRoom();
  const malformed = { ...createRunRecord({ id: "run-2" }), kind: "fuzz", summary: 3 };

  recordRun(room, createRunRecord({ kind: "tests", summary: "3/4 passed" }));
  room.runHistory.push(malformed as unknown as RunSummary);
  recordRun(room, createRunRecord({ id: "run-3", kind: "stress", summary: "difference at seed 42" }));
  room.testRun = {
    id: "tests_1",
    runner: "Alice",
    solutionPath: "src/main.py",
    startedAt: "2026-05-15T00:00:00.000Z",
    state: "finished",
    passed: 0,
    total: 0,
    cases: [],
  };
  room.stressRun = {
    id: "stress_1",
    runner: "Alice",
    solutionPath: "src/main.py",
    generatorPath: "src/gen.py",
    brutePath: "src/brute.py",
    startedAt: "2026-05-15T00:00:00.000Z",
    outcome: "no_difference",
    seed: 1,
    iterations: 10,
    elapsedMs: 1000,
    budgetMs: 1000,
  };

  try {
    saveRoomToDisk(roomId, room);

    const saved = fs.readFileSync(roomFilePath(roomId), "utf8");
    const loaded = loadRoomFromDisk(roomId) as Room;

    assert.equal(saved.includes("tests_1"), false, "test results stay in memory");
    assert.equal(saved.includes("stress_1"), false, "so do stress tests");
    assert.equal(loaded.testRun, undefined);
    assert.equal(loaded.stressRun, undefined);
    assert.equal(loaded.runHistory[0].kind, "tests");
    assert.equal(loaded.runHistory[0].summary, "3/4 passed");
    assert.equal("kind" in loaded.runHistory[1], false);
    assert.equal("summary" in loaded.runHistory[1], false);
    assert.equal(loaded.runHistory[2].kind, "stress");
    assert.equal(loaded.runHistory[2].summary, "difference at seed 42");
  } finally {
    deleteRoomFromDisk(roomId);
  }

  const restored = createDefaultRoom();

  restoreRoomFromSnapshot(restored, {
    files: [],
    runHistory: JSON.parse(JSON.stringify(room.runHistory)),
  });
  assert.equal(restored.runHistory[0].kind, "tests");
  assert.equal(restored.runHistory[0].summary, "3/4 passed");
  assert.equal("kind" in restored.runHistory[1], false);
  assert.equal(restored.runHistory[2].kind, "stress");
});

test("run settings and each run's profile survive saving and snapshot import; old rooms get the defaults", () => {
  const roomId = uniqueRoomId("run-config");
  const room = createDefaultRoom();
  const malformed = { ...createRunRecord({ id: "run-2" }), profile: 20, timeLimitMs: "3 s" };

  const chosen = { cppStandard: "20", buildMode: "debug", pythonImpl: "pypy", timeLimitMs: 5000 } as const;
  const defaults = { cppStandard: "17", buildMode: "release", pythonImpl: "cpython" };

  room.runConfig = { ...chosen };
  recordRun(room, createRunRecord({ profile: "C++20, debug", timeLimitMs: 10_000 }));
  room.runHistory.push(malformed as unknown as RunSummary);

  try {
    saveRoomToDisk(roomId, room);

    const loaded = loadRoomFromDisk(roomId) as Room;

    assert.deepEqual(loaded.runConfig, chosen);
    assert.equal(loaded.runHistory[0].profile, "C++20, debug");
    assert.equal(loaded.runHistory[0].timeLimitMs, 10_000);
    assert.equal("profile" in loaded.runHistory[1], false);
    assert.equal("timeLimitMs" in loaded.runHistory[1], false);
  } finally {
    deleteRoomFromDisk(roomId);
  }

  // Saved before run settings existed, or with values this server does not know.
  const legacy: Array<[unknown, object]> = [
    [undefined, defaults],
    [{ cppStandard: "98", buildMode: "fast" }, defaults],
    ["20", defaults],
    // Saved before the build mode and the Python setting existed.
    [{ cppStandard: "23" }, { ...defaults, cppStandard: "23" }],
    [{ cppStandard: "20", buildMode: "debug" }, { ...defaults, cppStandard: "20", buildMode: "debug" }],
  ];

  for (const [saved, expected] of legacy) {
    const legacyId = uniqueRoomId("legacy-run-config");
    const filePath = roomFilePath(legacyId);

    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({ files: [], runConfig: saved }), "utf8");

    try {
      assert.deepEqual(loadRoomFromDisk(legacyId)?.runConfig, expected, JSON.stringify(saved));
    } finally {
      deleteRoomFromDisk(legacyId);
    }
  }

  const snapshot = buildRoomSnapshot("run-config-room", room);

  assert.deepEqual(snapshot.runConfig, chosen);

  const restored = createDefaultRoom();

  restoreRoomFromSnapshot(restored, JSON.parse(JSON.stringify(snapshot)));
  assert.deepEqual(restored.runConfig, chosen);
  assert.equal(restored.runHistory[0].profile, "C++20, debug");
  assert.equal("profile" in restored.runHistory[1], false);

  // Like the clock, a snapshot from before run settings leaves them alone.
  restoreRoomFromSnapshot(restored, { files: [] });
  assert.deepEqual(restored.runConfig, chosen);

  restoreRoomFromSnapshot(restored, { files: [], runConfig: { cppStandard: 23, buildMode: "debug" } });
  assert.deepEqual(restored.runConfig, { ...defaults, buildMode: "debug" });
});

test("a persisted room saves and loads its state", () => {
  const roomId = uniqueRoomId("persist");
  const room = createDefaultRoom();

  try {
    createFolder(room, "src/tests");
    createFile(room, "src/main.py");
    updateActiveFileContent(room, "print(input())\n");
    room.consoleInput = "console value\n";
    room.stdinMode = "file";
    recordRun(room, createRunRecord(), { path: "src/main.py", content: "print(input())\n" });
    room.controlTimeline = [
      {
        id: "control-1",
        type: "approved",
        createdAt: "2026-05-15T00:00:00.000Z",
        actor: "Alice",
        targetUserName: "Bob",
        previousController: "Alice",
        nextController: "Bob",
      },
    ];
    room.currentController = "Bob";

    saveRoomToDisk(roomId, room);

    const persisted = JSON.parse(
      fs.readFileSync(roomFilePath(roomId), "utf8")
    ) as Record<string, unknown>;
    assert.deepEqual(persisted.files, room.files);
    assert.deepEqual(persisted.folders, room.folders);
    assert.equal(persisted.activeFilePath, "src/main.py");
    assert.equal(persisted.consoleInput, "console value\n");
    assert.equal(persisted.stdinMode, "file");
    assert.deepEqual(persisted.runHistory, room.runHistory);
    assert.deepEqual(persisted.controlTimeline, room.controlTimeline);
    // What a run printed and read goes to the details file, not the room file.
    assert.equal(fs.readFileSync(roomFilePath(roomId), "utf8").includes("from-file"), false);
    assert.equal(fs.existsSync(runDetailsPath(roomId)), true);

    const loaded = loadRoomFromDisk(roomId) as Room;
    assert.deepEqual(loaded.files, room.files);
    assert.deepEqual(loaded.folders, room.folders);
    assert.equal(loaded.activeFilePath, "src/main.py");
    assert.equal(loaded.consoleInput, "console value\n");
    assert.equal(loaded.stdinMode, "file");
    assert.equal(findRunDetails(roomId, loaded, "run-1")?.stdinContent, "from-file\n");
    assert.equal(findRunDetails(roomId, loaded, "run-1")?.source?.path, "src/main.py");
    // Bob held control when the file was saved by a server that then
    // stopped: control is not restored, and his time ends at the save.
    assert.equal(loaded.currentController, null);
    assert.deepEqual(loaded.controlTimeline.slice(0, 1), room.controlTimeline);
    assert.equal(loaded.controlTimeline.length, 2);
    assert.deepEqual(
      {
        type: loaded.controlTimeline[1].type,
        createdAt: loaded.controlTimeline[1].createdAt,
        previousController: loaded.controlTimeline[1].previousController,
        nextController: loaded.controlTimeline[1].nextController,
      },
      {
        type: "auto_transferred",
        createdAt: persisted.savedAt,
        previousController: "Bob",
        nextController: null,
      }
    );
    // A file that ends with nobody in control gets no extra event.
    saveRoomToDisk(roomId, loaded);
    assert.equal((loadRoomFromDisk(roomId) as Room).controlTimeline.length, 2);
  } finally {
    deleteRoomFromDisk(roomId);
  }
});

test("a timeline is kept up to 1,000 events through a save and a load", () => {
  const roomId = uniqueRoomId("timeline");
  const room = createDefaultRoom();

  try {
    room.controlTimeline = controlEvents(1000);
    saveRoomToDisk(roomId, room);

    const raw = JSON.parse(fs.readFileSync(roomFilePath(roomId), "utf8")) as {
      controlTimeline: ControlEvent[];
    };

    assert.equal(raw.controlTimeline.length, 1000);

    // A longer file, edited by hand or by an older server, is trimmed to the
    // latest events. The last one hands control to Alice, so loading adds the
    // closing event and the first kept event moves on by one.
    raw.controlTimeline = controlEvents(1200);
    fs.writeFileSync(roomFilePath(roomId), JSON.stringify(raw), "utf8");

    const loaded = (loadRoomFromDisk(roomId) as Room).controlTimeline;

    assert.equal(loaded.length, 1000);
    assert.equal(loaded[0].id, "control-201");
    assert.equal(loaded[998].id, "control-1199");
    assert.equal(loaded[999].nextController, null);
  } finally {
    deleteRoomFromDisk(roomId);
  }
});

test("a room file from an older server loads, and saving it drops what is no longer kept", () => {
  const roomId = uniqueRoomId("legacy-file");
  const filePath = roomFilePath(roomId);

  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(
      filePath,
      JSON.stringify(
        {
          savedAt: "2026-05-15T00:00:00.000Z",
          currentController: "Alice",
          controlRequests: ["Bob"],
          files: [{ path: "main.py", content: "print('legacy')\n" }],
          folders: [],
          activeFilePath: "main.py",
          consoleInput: "legacy stdin\n",
          stdinMode: "console",
          runHistory: [
            {
              id: "legacy-run",
              runner: "Alice",
              filePath: "main.py",
              language: "python",
              startedAt: "2026-05-15T00:00:00.000Z",
              finishedAt: "2026-05-15T00:00:01.000Z",
              output: "legacy",
              stdout: "legacy\n",
              stderr: "",
              exitCode: 0,
              timedOut: false,
              stdinMode: "console",
            },
          ],
          controlTimeline: [],
          auditEvents: [{ id: "audit-legacy" }],
        },
        null,
        2
      ),
      "utf8"
    );

    const loaded = loadRoomFromDisk(roomId) as Room;

    // Its runs still show their output, which came inline in the file.
    assert.equal(loaded.runHistory[0].status, "ok");
    assert.equal(findRunDetails(roomId, loaded, "legacy-run")?.output, "legacy");
    assert.equal(findRunDetails(roomId, loaded, "legacy-run")?.stdinContent, "");
    assert.equal(loaded.currentController, null);
    assert.deepEqual(loaded.controlRequests, []);
    assert.equal(Object.prototype.hasOwnProperty.call(loaded, "auditEvents"), false);
    // Only reading it writes nothing.
    assert.equal(fs.existsSync(runDetailsPath(roomId)), false);

    saveRoomToDisk(roomId, loaded);

    const saved = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;

    assert.equal(Object.prototype.hasOwnProperty.call(saved, "auditEvents"), false);
    // The first save moves the output to the details file.
    assert.equal(JSON.stringify(saved.runHistory).includes("legacy\\n"), false);
    assert.equal(
      findRunDetails(roomId, loadRoomFromDisk(roomId) as Room, "legacy-run")?.stdout,
      "legacy\n"
    );
  } finally {
    deleteRoomFromDisk(roomId);
  }
});
