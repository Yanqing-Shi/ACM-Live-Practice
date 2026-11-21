// Where a room's runs live. The room and its file keep a summary of each
// run; what a run printed and read, and the file it ran, go to one line of
// `rooms/<code>.runs.jsonl` per run. The room file is rewritten after every
// typing pause, so it must stay small; the details file is only appended to.
import { randomBytes } from "crypto";
import fs from "fs";
import path from "path";
import { getRoomsDataDir, writeFileAtomic } from "./dataDir";
import { ROOM_LIMITS } from "./limits";
import { readRuns, summarizeRun } from "./runHistory";
import type {
  Room,
  RunDetails,
  RunDetailsMemory,
  RunRecord,
  RunSource,
  RunSummary,
  StoredRunDetails,
} from "./types";

/** Runs a room keeps, enough for a contest's review. */
export const MAX_RUNS = 500;
/** Runs in a room update, as summaries or, for older clients, full records. */
export const ROOM_STATE_RUNS = 50;
/** Details kept in memory per loaded room after they were read or written. */
const RECENT_DETAILS = 64;
/**
 * Bytes of run details in a snapshot. With a full workspace and timeline a
 * snapshot then stays under the 8 MB that an import may send.
 */
export const SNAPSHOT_DETAILS_BYTES = 2 * 1024 * 1024;

/** The details file: its name does not end in ".json", which marks rooms. */
export function runDetailsPath(roomId: string): string {
  return path.join(getRoomsDataDir(), `${encodeURIComponent(roomId)}.runs.jsonl`);
}

export function createRunId(): string {
  return `run_${Date.now()}_${randomBytes(6).toString("base64url")}`;
}

function memoryOf(room: Room): RunDetailsMemory {
  room.runDetails ??= { unsaved: [], replaceFile: false, recent: new Map() };
  return room.runDetails;
}

function remember(memory: RunDetailsMemory, details: StoredRunDetails): void {
  memory.recent.delete(details.id);
  memory.recent.set(details.id, details);

  for (const oldest of memory.recent.keys()) {
    if (memory.recent.size <= RECENT_DETAILS) break;
    memory.recent.delete(oldest);
  }
}

function keepLatestRuns(room: Room): void {
  if (room.runHistory.length > MAX_RUNS) {
    room.runHistory = room.runHistory.slice(-MAX_RUNS);
  }
}

/** A finished run: its summary goes in the room, its details out with the next save. */
export function recordRun(room: Room, record: RunRecord, source?: RunSource): void {
  const memory = memoryOf(room);
  const details: StoredRunDetails = {
    id: record.id,
    output: record.output,
    stdout: record.stdout,
    stderr: record.stderr,
    stdinContent: record.stdinContent,
    ...(source ? { source } : {}),
  };

  room.runHistory.push(summarizeRun(record));
  keepLatestRuns(room);
  memory.unsaved.push(details);
  remember(memory, details);
}

/**
 * Runs read from a room file. Details that came inline (files saved before
 * details were kept apart) stay in memory and move to the details file with
 * the room's next save, so a room only read over HTTP is not written.
 */
export function loadRuns(room: Room, value: unknown): void {
  const memory = memoryOf(room);

  room.runHistory = [];

  for (const { summary, details } of readRuns(value).slice(-MAX_RUNS)) {
    room.runHistory.push(summary);
    if (details) memory.unsaved.push({ id: summary.id, ...details });
  }
}

/**
 * Replace the room's runs with a snapshot's. Every run gets a new id, so
 * neither the details file nor a client's cache can mix them up with the
 * runs they replace, and the details file starts again with the next save.
 */
export function importRuns(room: Room, value: unknown): void {
  const memory = memoryOf(room);

  room.runHistory = [];
  memory.unsaved = [];
  memory.recent.clear();
  memory.replaceFile = true;

  for (const { summary, details } of readRuns(value).slice(-MAX_RUNS)) {
    const id = createRunId();

    room.runHistory.push({ ...summary, id });
    if (details) memory.unsaved.push({ id, ...details });
  }
}

/** The id of a details line, read without parsing the whole line. */
function lineId(line: string): string | null {
  const match = /^\{"id":("(?:[^"\\]|\\.)*")/.exec(line);

  if (!match) return null;

  try {
    return JSON.parse(match[1]) as string;
  } catch {
    return null;
  }
}

function parseLine(line: string): StoredRunDetails | null {
  try {
    const value = JSON.parse(line) as Partial<StoredRunDetails> | null;

    if (
      !value ||
      typeof value.id !== "string" ||
      typeof value.output !== "string" ||
      typeof value.stdout !== "string" ||
      typeof value.stderr !== "string" ||
      typeof value.stdinContent !== "string"
    ) {
      return null;
    }

    return value as StoredRunDetails;
  } catch {
    return null;
  }
}

function readLines(roomId: string): string[] {
  try {
    return fs.readFileSync(runDetailsPath(roomId), "utf8").split("\n");
  } catch {
    return [];
  }
}

/**
 * Details of the given runs, from memory when there, else from the file in
 * one pass; the newest line for a run wins. `rememberRead` keeps what was
 * read for next time, which an export of every run should not do.
 */
function lookupDetails(
  roomId: string,
  room: Room,
  ids: readonly string[],
  rememberRead = true
): Map<string, StoredRunDetails> {
  const memory = room.runDetails;
  const found = new Map<string, StoredRunDetails>();
  const missing = new Set<string>();

  for (const id of ids) {
    const known =
      memory?.recent.get(id) ?? memory?.unsaved.find((details) => details.id === id);

    if (known) {
      found.set(id, known);
      if (memory && rememberRead) remember(memory, known);
    } else {
      missing.add(id);
    }
  }

  // After an import the file still holds the replaced runs until the next save.
  if (missing.size === 0 || memory?.replaceFile) return found;

  const lines = readLines(roomId);

  for (let index = lines.length - 1; index >= 0 && missing.size > 0; index--) {
    const id = lineId(lines[index]);

    if (!id || !missing.has(id)) continue;

    const details = parseLine(lines[index]);

    if (!details) continue;

    missing.delete(id);
    found.set(id, details);
    if (rememberRead) remember(memoryOf(room), details);
  }

  return found;
}

/** A run the room still lists. */
export function findRun(room: Room, runId: string): RunSummary | undefined {
  return room.runHistory.find((run) => run.id === runId);
}

function withDetails(summary: RunSummary, details: StoredRunDetails): RunDetails {
  return {
    ...summary,
    output: details.output,
    stdout: details.stdout,
    stderr: details.stderr,
    stdinContent: details.stdinContent,
    ...(details.source ? { source: details.source } : {}),
  };
}

/**
 * A run the room lists, with its output, input and source; null when the
 * room does not list it or its details are no longer kept.
 */
export function findRunDetails(roomId: string, room: Room, runId: string): RunDetails | null {
  const summary = findRun(room, runId);
  const details = summary ? lookupDetails(roomId, room, [runId]).get(runId) : undefined;

  return summary && details ? withDetails(summary, details) : null;
}

/**
 * The latest runs as full records, for clients that did not announce "runs".
 * Their details stay in memory, so the file is read once, not per update.
 */
export function latestRunRecords(roomId: string, room: Room): RunRecord[] {
  const latest = room.runHistory.slice(-ROOM_STATE_RUNS);
  const details = lookupDetails(roomId, room, latest.map((run) => run.id));

  return latest.map((summary) => {
    const found = details.get(summary.id);

    return {
      ...summary,
      output: found?.output ?? "",
      stdout: found?.stdout ?? "",
      stderr: found?.stderr ?? "",
      stdinContent: found?.stdinContent ?? "",
    };
  });
}

/**
 * Runs for a snapshot, oldest first: the newest runs in full, with their
 * source, as long as their details fit in `budgetBytes`; the rest as
 * summaries.
 */
export function exportRuns(
  roomId: string,
  room: Room,
  budgetBytes = SNAPSHOT_DETAILS_BYTES
): Array<RunSummary | RunDetails> {
  const runs = room.runHistory;
  const details = lookupDetails(roomId, room, runs.map((run) => run.id), false);
  const exported: Array<RunSummary | RunDetails> = [];
  let budget = budgetBytes;

  for (let index = runs.length - 1; index >= 0; index--) {
    const found = details.get(runs[index].id);
    const size = found ? Buffer.byteLength(JSON.stringify(found)) : 0;

    if (found && size <= budget) {
      exported.push(withDetails(runs[index], found));
      budget -= size;
    } else {
      exported.push(runs[index]);
      budget = found ? 0 : budget;
    }
  }

  return exported.reverse();
}

/**
 * Drop the oldest details once the file is larger than `maxBytes`: keep the
 * newest line of each run the room still lists, up to three quarters of the
 * limit, so that the file is not rewritten on every save.
 */
export function trimRunDetails(
  roomId: string,
  room: Room,
  maxBytes = ROOM_LIMITS.runDetailsMaxBytes
): void {
  const filePath = runDetailsPath(roomId);

  if (!fs.existsSync(filePath) || fs.statSync(filePath).size <= maxBytes) return;

  const listed = new Set(room.runHistory.map((run) => run.id));
  const lines = readLines(roomId);
  const kept: string[] = [];
  let bytes = 0;

  for (let index = lines.length - 1; index >= 0; index--) {
    const id = lineId(lines[index]);

    if (!id || !listed.has(id)) continue;

    const size = Buffer.byteLength(lines[index]) + 1;

    if (bytes + size > maxBytes * 0.75) break;

    listed.delete(id);
    kept.push(lines[index]);
    bytes += size;
  }

  writeFileAtomic(filePath, kept.reverse().map((line) => `${line}\n`).join(""));
}

/** Write the details of runs since the last save. Called just before a room is saved. */
export function saveRunDetails(roomId: string, room: Room): void {
  const memory = room.runDetails;

  if (!memory || (memory.unsaved.length === 0 && !memory.replaceFile)) return;

  const filePath = runDetailsPath(roomId);
  const lines = memory.unsaved.map((details) => `${JSON.stringify(details)}\n`).join("");

  fs.mkdirSync(path.dirname(filePath), { recursive: true });

  if (memory.replaceFile) {
    writeFileAtomic(filePath, lines);
  } else {
    fs.appendFileSync(filePath, lines, "utf8");
  }

  memory.unsaved = [];
  memory.replaceFile = false;
  trimRunDetails(roomId, room);
}

export function deleteRunDetails(roomId: string): void {
  fs.rmSync(runDetailsPath(roomId), { force: true });
}
