import assert from "node:assert/strict";
import test from "node:test";
import type { RoomStateMessage, RunRecord, RunSummary } from "../protocol";
import {
  fetchRunDetails,
  inlineRecord,
  listRuns,
  RunDetailsCache,
  runDetailsUrl,
  type HttpGet,
} from "../runDetails";

function record(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: "run-1",
    runner: "Ada",
    filePath: "A/main.cpp",
    language: "cpp",
    startedAt: "2026-11-21T10:00:00.000Z",
    finishedAt: "2026-11-21T10:00:01.000Z",
    output: "[Finished by Ada]\nExit code: 0\n\nstdout:\nanswer 42\n",
    stdout: "answer 42\n",
    stderr: "",
    exitCode: 0,
    timedOut: false,
    stdinMode: "console",
    stdinContent: "6 7\n",
    ...overrides,
  };
}

function summary(overrides: Partial<RunSummary> = {}): RunSummary {
  return {
    id: "run-1",
    runner: "Ada",
    filePath: "A/main.cpp",
    language: "cpp",
    startedAt: "2026-11-21T10:00:00.000Z",
    finishedAt: "2026-11-21T10:00:01.000Z",
    exitCode: 0,
    timedOut: false,
    stdinMode: "console",
    status: "ok",
    ...overrides,
  };
}

function state(overrides: Partial<RoomStateMessage> = {}): RoomStateMessage {
  return {
    type: "room_state",
    roomId: "ABCDEF",
    members: ["Ada"],
    memberStates: [{ name: "Ada", connected: true }],
    currentController: "Ada",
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
    serverTime: "2026-11-21T10:00:00.000Z",
    ...overrides,
  };
}

function response(status: number, body: unknown, statusText = ""): Awaited<ReturnType<HttpGet>> {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

test("Run History lists the summaries a newer server sends", () => {
  const runs = [summary({ id: "a" }), summary({ id: "b", status: "compile_error" })];
  const listed = listRuns(state({ runs }));

  assert.equal(listed, runs);
  // A summary has no output: opening it fetches the run.
  assert.equal(inlineRecord(listed[0]), undefined);
  assert.deepEqual(listRuns(null), []);
});

test("Run History lists an older server's full records, with a status worked out", () => {
  const listed = listRuns(
    state({
      runHistory: [
        record({ id: "x" }),
        record({ id: "y", exitCode: 1, output: "[Compile failed]\n\nerror\n" }),
        record({ id: "z", exitCode: null, timedOut: true }),
      ],
    })
  );

  assert.deepEqual(
    listed.map((run) => [run.id, run.status]),
    [
      ["x", "ok"],
      ["y", "compile_error"],
      ["z", "time_limit"],
    ]
  );
  // These carry their output, so nothing needs fetching.
  assert.equal(inlineRecord(listed[1])?.output, "[Compile failed]\n\nerror\n");
});

test("a run's details are read from the room's address with the seat token", async () => {
  const calls: Array<{ input: string; init: Parameters<HttpGet>[1] }> = [];
  const fetch: HttpGet = async (input, init) => {
    calls.push({ input, init });
    return response(200, record({ id: "run 1/2" }));
  };

  const details = await fetchRunDetails("https://icpc.example/", "ABCDEF", "run 1/2", "seat", fetch);

  assert.equal(details.output, record().output);
  assert.deepEqual(calls, [
    {
      input: "https://icpc.example/rooms/ABCDEF/runs/run%201%2F2",
      init: { headers: { Authorization: "Bearer seat" } },
    },
  ]);
  assert.equal(
    runDetailsUrl("ws://127.0.0.1:3001", "ABCDEF", "r"),
    "http://127.0.0.1:3001/rooms/ABCDEF/runs/r"
  );
  assert.equal(runDetailsUrl("wss://icpc.example", "ABCDEF", "r"), "https://icpc.example/rooms/ABCDEF/runs/r");
  assert.throws(() => runDetailsUrl("not a url", "ABCDEF", "r"), /Invalid ICPC Live server URL/);
});

test("refusals, network failures and unreadable answers are explained", async () => {
  const get = (fetch: HttpGet) => fetchRunDetails("http://localhost:3001", "ABCDEF", "run-1", "t", fetch);

  await assert.rejects(
    get(async () => response(403, { type: "error", message: "You are not a member of this room" })),
    /You are not a member of this room/
  );
  await assert.rejects(get(async () => response(502, "<html>", "Bad Gateway")), /HTTP 502 Bad Gateway/);
  await assert.rejects(
    get(async () => {
      throw new Error("ECONNREFUSED");
    }),
    /Could not reach the ICPC Live server: ECONNREFUSED/
  );
  await assert.rejects(get(async () => response(200, { id: "run-1" })), /could not be read/);
});

test("each run is fetched once; a failed fetch is tried again", async () => {
  const fetched: string[] = [];
  let offline = true;
  const cache = new RunDetailsCache(async (runId) => {
    fetched.push(runId);
    if (runId === "flaky" && offline) throw new Error("offline");
    return record({ id: runId });
  });

  const [first, second] = await Promise.all([cache.load("run-1"), cache.load("run-1")]);

  assert.equal(first, second);
  assert.equal((await cache.load("run-1")).id, "run-1");
  assert.deepEqual(fetched, ["run-1"]);

  await assert.rejects(cache.load("flaky"), /offline/);
  offline = false;
  assert.equal((await cache.load("flaky")).id, "flaky");
  assert.deepEqual(fetched, ["run-1", "flaky", "flaky"]);
});

test("the cache keeps the runs opened most recently", async () => {
  const fetched: string[] = [];
  const cache = new RunDetailsCache(async (runId) => {
    fetched.push(runId);
    return record({ id: runId });
  }, 2);

  await cache.load("a");
  await cache.load("b");
  await cache.load("a");
  await cache.load("c");
  await cache.load("a");
  await cache.load("b");

  // "b" was dropped for "c" and had to be fetched again; "a" never was.
  assert.deepEqual(fetched, ["a", "b", "c", "b"]);
});
