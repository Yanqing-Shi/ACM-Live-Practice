import assert from "assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import test, { after } from "node:test";
import {
  deleteRoomFromDisk,
  loadRoomFromDisk,
  purgeIdleRooms,
  saveRoomToDisk,
} from "./persistence";
import { createDefaultRoom } from "./roomActions";
import {
  findRun,
  findRunDetails,
  importRuns,
  latestRunRecords,
  recordRun,
  runDetailsPath,
  saveRunDetails,
  trimRunDetails,
} from "./runDetails";
import type { Room, RunRecord } from "./types";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "icpc-run-details-test-"));
process.env.ICPC_DATA_DIR = dataDir;

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const DAY_MS = 24 * 60 * 60 * 1000;

function record(id: string, overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id,
    runner: "Alice",
    filePath: "A/main.cpp",
    language: "cpp",
    startedAt: "2026-11-21T10:00:00.000Z",
    finishedAt: "2026-11-21T10:00:01.000Z",
    output: `[Finished by Alice]\noutput of ${id}\n`,
    stdout: `${id}\n`,
    stderr: "",
    exitCode: 0,
    timedOut: false,
    stdinMode: "console",
    stdinContent: `input of ${id}\n`,
    status: "ok",
    ...overrides,
  };
}

function detailsLines(roomId: string): Array<{ id: string }> {
  return fs
    .readFileSync(runDetailsPath(roomId), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { id: string });
}

test("a run's details are appended to the room's details file when the room is saved", () => {
  const room = createDefaultRoom();

  recordRun(room, record("run-1"), { path: "A/main.cpp", content: "int main() {}\n" });
  // Until the save, nothing is written.
  assert.equal(fs.existsSync(runDetailsPath("APPEND")), false);

  saveRoomToDisk("APPEND", room);
  recordRun(room, record("run-2"));
  saveRoomToDisk("APPEND", room);

  assert.deepEqual(detailsLines("APPEND").map((line) => line.id), ["run-1", "run-2"]);
  // The file sits next to the room file but does not look like a room.
  assert.equal(path.basename(runDetailsPath("APPEND")), "APPEND.runs.jsonl");

  // A fresh load reads them back from the file.
  const loaded = loadRoomFromDisk("APPEND") as Room;

  assert.deepEqual(findRunDetails("APPEND", loaded, "run-1")?.source, {
    path: "A/main.cpp",
    content: "int main() {}\n",
  });
  assert.equal(findRunDetails("APPEND", loaded, "run-2")?.stdinContent, "input of run-2\n");
  assert.equal(findRunDetails("APPEND", loaded, "run-2")?.source, undefined);
  assert.equal(findRunDetails("APPEND", loaded, "run-9"), null);
});

test("details of runs the room no longer lists are not served", () => {
  const room = createDefaultRoom();

  recordRun(room, record("run-1"));
  saveRoomToDisk("GONE", room);
  room.runHistory = [];

  assert.equal(findRun(room, "run-1"), undefined);
  assert.equal(findRunDetails("GONE", room, "run-1"), null);
});

test("older clients' full records are read from the file once, then kept in memory", () => {
  const room = createDefaultRoom();

  for (let index = 0; index < 60; index++) recordRun(room, record(`run-${index}`));

  saveRoomToDisk("MEMORY", room);

  const loaded = loadRoomFromDisk("MEMORY") as Room;
  const first = latestRunRecords("MEMORY", loaded);

  assert.equal(first.length, 50);
  assert.equal(first[0].id, "run-10");
  assert.equal(first[49].stdout, "run-59\n");

  // Without the file the next room update still has them.
  fs.rmSync(runDetailsPath("MEMORY"));
  assert.deepEqual(latestRunRecords("MEMORY", loaded), first);
});

test("a run whose details are gone is listed with empty output for older clients", () => {
  const room = createDefaultRoom();

  recordRun(room, record("run-1"));
  saveRoomToDisk("NO-DETAILS", room);
  fs.rmSync(runDetailsPath("NO-DETAILS"));

  const loaded = loadRoomFromDisk("NO-DETAILS") as Room;

  assert.deepEqual(
    latestRunRecords("NO-DETAILS", loaded).map((run) => [run.id, run.output, run.status]),
    [["run-1", "", "ok"]]
  );
  assert.equal(findRunDetails("NO-DETAILS", loaded, "run-1"), null);
});

test("beyond its size limit the details file drops the oldest runs", () => {
  const room = createDefaultRoom();
  const big = "x".repeat(10_000);

  for (let index = 0; index < 20; index++) {
    recordRun(room, record(`run-${index}`, { stdout: big }));
  }

  saveRunDetails("CAPPED", room);
  // Run 0 is no longer listed: its details go first whatever their age.
  room.runHistory = room.runHistory.slice(1);
  trimRunDetails("CAPPED", room, 100_000);

  const kept = detailsLines("CAPPED").map((line) => line.id);

  assert.ok(fs.statSync(runDetailsPath("CAPPED")).size <= 75_000);
  assert.equal(kept[kept.length - 1], "run-19");
  assert.equal(kept.includes("run-0"), false);
  assert.deepEqual(kept, room.runHistory.slice(-kept.length).map((run) => run.id));

  // Under the limit nothing is rewritten.
  const before = fs.readFileSync(runDetailsPath("CAPPED"), "utf8");

  trimRunDetails("CAPPED", room, 100_000);
  assert.equal(fs.readFileSync(runDetailsPath("CAPPED"), "utf8"), before);
});

test("an import starts the details file again with the imported runs", () => {
  const room = createDefaultRoom();

  recordRun(room, record("run-old"));
  saveRoomToDisk("IMPORT", room);

  importRuns(room, [record("run-a"), { ...record("run-b"), output: undefined }]);

  const [a, b] = room.runHistory;

  // New ids; the second came without output, so only its summary is kept.
  assert.notEqual(a.id, "run-a");
  assert.equal(findRunDetails("IMPORT", room, a.id)?.stdout, "run-a\n");
  assert.equal(findRunDetails("IMPORT", room, b.id), null);

  saveRoomToDisk("IMPORT", room);
  assert.deepEqual(detailsLines("IMPORT").map((line) => line.id), [a.id]);
});

/** A saved room with one run, so it has a details file. */
function saveRoomWithRun(roomId: string): void {
  const room = createDefaultRoom();

  recordRun(room, record("run-1"));
  saveRoomToDisk(roomId, room);
}

test("deleting or purging a room removes its details file too", () => {
  const now = Date.now();

  saveRoomWithRun("DELETED");
  assert.equal(fs.existsSync(runDetailsPath("DELETED")), true);
  assert.equal(deleteRoomFromDisk("DELETED"), true);
  assert.equal(fs.existsSync(runDetailsPath("DELETED")), false);

  // An idle room goes with its details; details whose room file is gone
  // (left by a crash) go too; a room that is in use keeps its details.
  saveRoomWithRun("IDLE");
  saveRoomWithRun("ORPHAN");
  saveRoomWithRun("ONLINE");
  fs.rmSync(path.join(dataDir, "rooms", "ORPHAN.json"));

  const old = new Date(now - 40 * DAY_MS);

  for (const name of ["IDLE.json", "IDLE.runs.jsonl", "ORPHAN.runs.jsonl", "ONLINE.json", "ONLINE.runs.jsonl"]) {
    fs.utimesSync(path.join(dataDir, "rooms", name), old, old);
  }

  const removed = purgeIdleRooms(30 * DAY_MS, ["ONLINE"], now);

  assert.equal(removed.includes("IDLE"), true);
  assert.equal(fs.existsSync(runDetailsPath("IDLE")), false);
  assert.equal(fs.existsSync(runDetailsPath("ORPHAN")), false);
  assert.equal(fs.existsSync(runDetailsPath("ONLINE")), true);
});
