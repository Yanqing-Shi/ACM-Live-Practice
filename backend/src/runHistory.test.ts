import assert from "assert/strict";
import test from "node:test";
import { readRuns, runStatus, summarizeRun, withUniqueRunIds } from "./runHistory";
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

test("runs read from a file or snapshot: summaries, and details when they came along", () => {
  const read = readRuns([
    // A record from before details were kept apart, without a verdict.
    record({ id: "legacy", exitCode: 1, output: "[Compile failed]\n\nerror\n" }),
    // A summary, as rooms save them now.
    summarizeRun(record({ id: "summary", status: "time_limit", timedOut: true })),
    // A snapshot's full record with the file it ran.
    { ...record({ id: "full" }), source: { path: "A/main.cpp", content: "int main() {}\n" } },
    // A source that could not be a room file is left out.
    { ...record({ id: "bad-source" }), source: { path: "../etc/passwd", content: "x" } },
    "not a run",
    null,
  ]);

  assert.deepEqual(
    read.map(({ summary, details }) => [summary.id, summary.status, details?.output ?? null]),
    [
      ["legacy", "compile_error", "[Compile failed]\n\nerror\n"],
      ["summary", "time_limit", null],
      ["full", "ok", record().output],
      ["bad-source", "ok", record().output],
    ]
  );
  assert.equal(read[0].details?.stdinContent, "6 7\n");
  assert.deepEqual(read[2].details?.source, { path: "A/main.cpp", content: "int main() {}\n" });
  assert.equal(read[3].details?.source, undefined);
  // Summaries never carry output, input or source.
  for (const { summary } of read) {
    for (const field of ["output", "stdout", "stderr", "stdinContent", "source"]) {
      assert.equal(field in summary, false, field);
    }
  }
});
