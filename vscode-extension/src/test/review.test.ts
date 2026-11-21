import assert from "node:assert/strict";
import test from "node:test";
import type { RoomReview, RunSummary } from "../protocol";
import { fetchReview, formatReviewReport, formatSpan, runSourcePath } from "../review";
import type { HttpGet } from "../runDetails";

/** Times as hh:mm in UTC, so the expected text does not depend on where tests run. */
const utc = (iso: string) => iso.slice(11, 16);

function run(overrides: Partial<RunSummary> = {}): RunSummary {
  return {
    id: "run-1",
    runner: "Ada",
    filePath: "A/main.cpp",
    language: "cpp",
    startedAt: "2026-11-21T10:32:00.000Z",
    finishedAt: "2026-11-21T10:32:01.000Z",
    exitCode: 0,
    timedOut: false,
    stdinMode: "console",
    status: "ok",
    ...overrides,
  };
}

const review: RoomReview = {
  generatedAt: "2026-11-21T15:00:00.000Z",
  window: { start: "2026-11-21T10:00:00.000Z", end: "2026-11-21T15:00:00.000Z", contest: true },
  members: [
    {
      name: "Ada",
      keyboardMs: 3 * 3_600_000 + 5 * 60_000,
      intervals: [
        { start: "2026-11-21T10:00:00.000Z", end: "2026-11-21T12:00:00.000Z" },
        { start: "2026-11-21T13:55:00.000Z", end: "2026-11-21T15:00:00.000Z" },
      ],
    },
    {
      name: "Grace",
      keyboardMs: 115 * 60_000,
      intervals: [{ start: "2026-11-21T12:00:00.000Z", end: "2026-11-21T13:55:00.000Z" }],
    },
    { name: "Edsger", keyboardMs: 0, intervals: [] },
  ],
  runs: [
    run({ cpuTimeMs: 4 }),
    run({ id: "run-2", filePath: "B/sol.py", runner: "Grace", startedAt: "2026-11-21T12:40:00.000Z", status: "time_limit" }),
  ],
};

test("the review reads as a plain-text report", () => {
  assert.equal(
    formatReviewReport(review, "ABC-DEF", utc),
    [
      "ICPC Live review of room ABC-DEF",
      "",
      "The contest: 10:00 to 15:00 (5 h 0 min)",
      "",
      "Keyboard time",
      "  Ada     3 h 5 min   10:00-12:00, 13:55-15:00",
      "  Grace   1 h 55 min  12:00-13:55",
      "  Edsger  0 s",
      "",
      "Runs (2)",
      "  10:32  A/main.cpp  Ada    finished       4 ms",
      "  12:40  B/sol.py    Grace  time limit",
      "",
    ].join("\n")
  );
});

test("a review with nothing in it says so", () => {
  const empty = formatReviewReport(
    { generatedAt: "", window: null, members: [], runs: [] },
    "ABC-DEF",
    utc
  );

  assert.match(empty, /Nothing to review yet/);
  assert.match(
    formatReviewReport({ ...review, runs: [] }, "ABC-DEF", utc),
    /Runs \(0\)\n {2}No code was run in this time\./
  );
});

test("keyboard time reads in hours, minutes or seconds", () => {
  assert.equal(formatSpan(40_000), "40 s");
  assert.equal(formatSpan(12 * 60_000), "12 min");
  assert.equal(formatSpan(125 * 60_000), "2 h 5 min");
});

test("the review is read from the room's server with the seat token", async () => {
  const calls: Array<{ input: string; init: Parameters<HttpGet>[1] }> = [];
  const fetch: HttpGet = async (input, init) => {
    calls.push({ input, init });
    return { ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify(review) };
  };

  assert.deepEqual(await fetchReview("ws://127.0.0.1:3001", "ABCDEF", "seat", fetch), review);
  assert.deepEqual(calls, [
    {
      input: "http://127.0.0.1:3001/rooms/ABCDEF/review",
      init: { headers: { Authorization: "Bearer seat" } },
    },
  ]);

  await assert.rejects(
    fetchReview("http://localhost:3001", "ABCDEF", "seat", async () => ({
      ok: false,
      status: 404,
      statusText: "Not Found",
      text: async () => "<html>",
    })),
    /HTTP 404 Not Found/
  );
  await assert.rejects(
    fetchReview("http://localhost:3001", "ABCDEF", "seat", async () => ({
      ok: true,
      status: 200,
      statusText: "OK",
      text: async () => "{}",
    })),
    /could not be read/
  );
});

test("a run's file opens under its own name with the time of the run", () => {
  const started = new Date(run().startedAt);
  const clock = [started.getHours(), started.getMinutes(), started.getSeconds()]
    .map((part) => String(part).padStart(2, "0"))
    .join(".");

  assert.equal(
    runSourcePath(run(), { path: "A/main.cpp", content: "" }),
    `/A/main (as run at ${clock}).cpp`
  );
  assert.equal(
    runSourcePath(run(), { path: "Makefile", content: "" }),
    `/Makefile (as run at ${clock})`
  );
});
