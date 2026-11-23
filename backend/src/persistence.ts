import fs from "fs";
import path from "path";
import { sanitizeContest } from "./contestActions";
import { getRoomsDataDir, writeFileAtomic } from "./dataDir";
import { recordControlHolder, sanitizeControlTimeline } from "./events";
import { createDefaultRoom } from "./roomActions";
import { sanitizeRunConfig } from "./runConfig";
import { deleteRunDetails, loadRuns, saveRunDetails } from "./runDetails";
import { sanitizeMembers } from "./session";
import type { Room } from "./types";

export { getRoomsDataDir } from "./dataDir";

/** What a room file holds: everything but the runtime-only fields. */
type PersistedRoom = Omit<
  Room,
  | "clients"
  | "runInProgress"
  | "runDetails"
  | "controllerActiveAt"
  | "controlRequestedAt"
  | "controllerCursor"
  | "runStop"
  | "testRun"
  | "stressRun"
> & {
  savedAt: string;
};

export type PersistedRoomSummary = {
  roomId: string;
  savedAt: string | null;
  fileCount: number;
  folderCount: number;
  activeFilePath: string;
  runCount: number;
};

const pendingSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** See runDetailsPath; deliberately not ending in ".json", which marks rooms. */
const RUN_DETAILS_SUFFIX = ".runs.jsonl";

function getRoomFilePath(roomId: string): string {
  return path.join(getRoomsDataDir(), `${encodeURIComponent(roomId)}.json`);
}

export function roomExistsOnDisk(roomId: string): boolean {
  return fs.existsSync(getRoomFilePath(roomId));
}

export function deleteRoomFromDisk(roomId: string): boolean {
  const existingTimer = pendingSaveTimers.get(roomId);

  if (existingTimer) {
    clearTimeout(existingTimer);
    pendingSaveTimers.delete(roomId);
  }

  const filePath = getRoomFilePath(roomId);

  if (!fs.existsSync(filePath)) {
    return false;
  }

  fs.unlinkSync(filePath);
  deleteRunDetails(roomId);
  return true;
}

function toPersistedRoom(room: Room): PersistedRoom {
  return {
    savedAt: new Date().toISOString(),
    members: room.members,
    currentController: room.currentController,
    controlRequests: room.controlRequests,
    files: room.files,
    folders: room.folders,
    activeFilePath: room.activeFilePath,
    consoleInput: room.consoleInput,
    stdinMode: room.stdinMode,
    runHistory: room.runHistory,
    controlTimeline: room.controlTimeline,
    contest: room.contest,
    locked: room.locked,
    runConfig: room.runConfig,
  };
}

/**
 * When the room was last known to be in the state its file describes: the
 * save time, but never before its latest control event.
 */
function lastKnownTime(savedAt: unknown, room: Room): Date {
  const times = [typeof savedAt === "string" ? Date.parse(savedAt) : NaN];
  const lastEvent = room.controlTimeline[room.controlTimeline.length - 1];

  if (lastEvent) times.push(Date.parse(lastEvent.createdAt));

  const known = times.filter((time) => !Number.isNaN(time));

  return known.length > 0 ? new Date(Math.max(...known)) : new Date();
}

export function saveRoomToDisk(roomId: string, room: Room): void {
  fs.mkdirSync(getRoomsDataDir(), {
    recursive: true,
  });
  // Details first: the room file must not list a run whose details are lost.
  saveRunDetails(roomId, room);

  writeFileAtomic(
    getRoomFilePath(roomId),
    JSON.stringify(toPersistedRoom(room), null, 2)
  );
}

export function queueRoomSave(roomId: string, room: Room): void {
  const existingTimer = pendingSaveTimers.get(roomId);

  if (existingTimer) {
    clearTimeout(existingTimer);
  }

  const timer = setTimeout(() => {
    pendingSaveTimers.delete(roomId);
    saveRoomToDisk(roomId, room);
  }, 500);

  pendingSaveTimers.set(roomId, timer);
}

export function flushRoomSave(roomId: string, room: Room): void {
  const existingTimer = pendingSaveTimers.get(roomId);

  if (existingTimer) {
    clearTimeout(existingTimer);
    pendingSaveTimers.delete(roomId);
  }

  saveRoomToDisk(roomId, room);
}

export function loadRoomFromDisk(roomId: string): Room | null {
  const filePath = getRoomFilePath(roomId);

  if (!fs.existsSync(filePath)) {
    return null;
  }

  let parsed: Partial<PersistedRoom>;

  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;

    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return null;
    }

    parsed = raw as Partial<PersistedRoom>;
  } catch (error) {
    console.error(`[ROOM LOAD FAILED] ${roomId}`, error);
    return null;
  }

  const room = createDefaultRoom();

  room.clients = [];
  room.members = sanitizeMembers(parsed.members);
  room.contest = sanitizeContest(parsed.contest);
  // Rooms saved before the lock existed are unlocked.
  room.locked = parsed.locked === true;
  // Rooms saved before run settings existed get the defaults.
  room.runConfig = sanitizeRunConfig(parsed.runConfig);
  room.currentController =
    typeof parsed.currentController === "string"
      ? parsed.currentController
      : null;
  room.controlRequests = Array.isArray(parsed.controlRequests)
    ? parsed.controlRequests.filter((item): item is string => typeof item === "string")
    : [];
  room.files = Array.isArray(parsed.files)
    ? parsed.files.filter(
        (file) =>
          typeof file === "object" &&
          file !== null &&
          typeof file.path === "string" &&
          typeof file.content === "string"
      )
    : room.files;
  room.folders = Array.isArray(parsed.folders)
    ? parsed.folders.filter((folder) => typeof folder === "string")
    : room.folders;
  room.activeFilePath =
    typeof parsed.activeFilePath === "string"
      ? parsed.activeFilePath
      : room.activeFilePath;
  room.consoleInput =
    typeof parsed.consoleInput === "string" ? parsed.consoleInput : "";
  room.stdinMode = parsed.stdinMode === "file" ? "file" : "console";
  loadRuns(room, parsed.runHistory);
  room.controlTimeline = sanitizeControlTimeline(parsed.controlTimeline);

  if (!room.files.some((file) => file.path === room.activeFilePath)) {
    room.activeFilePath = room.files[0]?.path || "";
  }

  // Control is never restored: the first member back takes it. A timeline
  // that still ends with someone holding control was saved by a server that
  // stopped with the room open (or, before this was recorded, that closed
  // it), so that member's keyboard time ends when the file was saved.
  room.currentController = null;
  room.controlRequests = [];
  recordControlHolder(room, "The room was closed", lastKnownTime(parsed.savedAt, room));

  return room;
}

export function listPersistedRooms(): PersistedRoomSummary[] {
  if (!fs.existsSync(getRoomsDataDir())) {
    return [];
  }

  const summaries: PersistedRoomSummary[] = [];

  for (const entry of fs.readdirSync(getRoomsDataDir(), { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      continue;
    }

    try {
      const encodedRoomId = entry.name.slice(0, -".json".length);
      const roomId = decodeURIComponent(encodedRoomId);
      const filePath = path.join(getRoomsDataDir(), entry.name);
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<
        PersistedRoom
      >;

      summaries.push({
        roomId,
        savedAt: typeof parsed.savedAt === "string" ? parsed.savedAt : null,
        fileCount: Array.isArray(parsed.files) ? parsed.files.length : 0,
        folderCount: Array.isArray(parsed.folders) ? parsed.folders.length : 0,
        activeFilePath:
          typeof parsed.activeFilePath === "string"
            ? parsed.activeFilePath
            : "",
        runCount: Array.isArray(parsed.runHistory)
          ? parsed.runHistory.length
          : 0,
      });
    } catch {
      continue;
    }
  }

  return summaries.sort((a, b) => {
    const left = a.savedAt || "";
    const right = b.savedAt || "";
    return right.localeCompare(left);
  });
}

/**
 * Delete saved rooms nobody has touched for `maxIdleMs`, with their run
 * details. Rooms that are currently loaded are skipped. Returns the ids
 * that were removed.
 */
export function purgeIdleRooms(
  maxIdleMs: number,
  onlineRoomIds: Iterable<string> = [],
  now = Date.now()
): string[] {
  const dataDir = getRoomsDataDir();

  if (!fs.existsSync(dataDir)) {
    return [];
  }

  const online = new Set(onlineRoomIds);
  const removed: string[] = [];

  for (const entry of fs.readdirSync(dataDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;

    const filePath = path.join(dataDir, entry.name);

    try {
      const stat = fs.statSync(filePath);

      if (now - stat.mtimeMs <= maxIdleMs) continue;

      if (entry.name.endsWith(".tmp")) {
        fs.unlinkSync(filePath);
        continue;
      }

      if (entry.name.endsWith(RUN_DETAILS_SUFFIX)) {
        // Run details whose room file is gone, say after a crash mid-delete.
        const roomId = decodeURIComponent(entry.name.slice(0, -RUN_DETAILS_SUFFIX.length));

        if (!online.has(roomId) && !roomExistsOnDisk(roomId)) fs.unlinkSync(filePath);
        continue;
      }

      if (!entry.name.endsWith(".json")) continue;

      const roomId = decodeURIComponent(entry.name.slice(0, -".json".length));

      if (online.has(roomId)) continue;

      fs.unlinkSync(filePath);
      deleteRunDetails(roomId);
      removed.push(roomId);
    } catch {
      continue;
    }
  }

  return removed;
}
