import assert from "assert/strict";
import test from "node:test";
import { createDefaultRoom } from "./roomActions";
import { findRunDetails, runStatus, summarizeRun, withUniqueRunIds } from "./runHistory";
import type { RunRecord } from "./types";

function record(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: "run-1",
    runner: "Alice",
    filePath: "A/main.cpp",
    language: "cpp",
    startedAt: "2026-11-21T10:00:00.000Z",
    finishedAt: "2026-11-21T10:00:01.000Z",
    output: "[Finished by Alice]\nExit code: 0\n",
    stdout: "42\n",
    stderr: "",
    exitCode: 0,
    timedOut: false,
    stdinMode: "console",
    stdinContent: "6 7\n",
    ...overrides,
  };
}

test("a run's status is its verdict, or worked out for runs recorded without one", () => {
  assert.equal(runStatus(record({ status: "memory_limit", exitCode: 0 })), "memory_limit");
  assert.equal(runStatus(record()), "ok");
  assert.equal(runStatus(record({ exitCode: 3 })), "runtime_error");
  assert.equal(runStatus(record({ exitCode: null })), "runtime_error");
  assert.equal(runStatus(record({ exitCode: null, timedOut: true })), "time_limit");
  assert.equal(
    runStatus(record({ exitCode: 1, output: "[Compile failed]\n\nerror: expected ';'\n" })),
    "compile_error"
  );
});

test("a summary drops output and input and keeps every other field", () => {
  // A field this version does not know, as a later one might add.
  const later = { ...record({ cpuTimeMs: 4, memoryKb: 3000 }), compileCached: true } as RunRecord;
  const summary = summarizeRun(later);

  assert.deepEqual(summary, {
    id: "run-1",
    runner: "Alice",
    filePath: "A/main.cpp",
    language: "cpp",
    startedAt: "2026-11-21T10:00:00.000Z",
    finishedAt: "2026-11-21T10:00:01.000Z",
    exitCode: 0,
    timedOut: false,
    stdinMode: "console",
    cpuTimeMs: 4,
    memoryKb: 3000,
    compileCached: true,
    status: "ok",
  });
});

test("details are the full record of a run still in the history", () => {
  const room = createDefaultRoom();

  room.runHistory = [record(), record({ id: "run-2", exitCode: 1, status: undefined })];

  assert.deepEqual(findRunDetails(room, "run-1"), { ...record(), status: "ok" });
  assert.equal(findRunDetails(room, "run-2")?.status, "runtime_error");
  assert.equal(findRunDetails(room, "run-2")?.stdinContent, "6 7\n");
  assert.equal(findRunDetails(room, "run-3"), null);
  assert.equal(findRunDetails(room, ""), null);
});

test("every run gets an id of its own; good ids are kept", () => {
  const ids = (list: RunRecord[]) => withUniqueRunIds(list).map((item) => item.id);
  const kept = [record({ id: "a" }), record({ id: "b" })];

  assert.equal(withUniqueRunIds(kept)[0], kept[0]);
  assert.deepEqual(ids(kept), ["a", "b"]);
  assert.deepEqual(ids([record({ id: "" }), record({ id: "" })]), ["run_saved_0", "run_saved_1"]);
  assert.deepEqual(ids([record({ id: "a" }), record({ id: "a" }), record({ id: "a" })]), [
    "a",
    "run_saved_1",
    "run_saved_2",
  ]);
  // A made-up id never takes one that a later record already has.
  assert.deepEqual(ids([record({ id: "" }), record({ id: "run_saved_0" })]), [
    "run_saved_0_",
    "run_saved_0",
  ]);
});
