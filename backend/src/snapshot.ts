import { sanitizeContest } from "./contestActions";
import { recordControlHolder, sanitizeControlTimeline } from "./events";
import { ROOM_LIMITS, workspaceSize } from "./limits";
import { sanitizeRunExtras } from "./persistence";
import { withUniqueRunIds } from "./runHistory";
import type { FileItem, Room, RunRecord } from "./types";
import {
  addParentFolders,
  isValidWorkspacePath,
  normalizeWorkspacePath,
} from "./workspace";
import { isObject } from "./validation";

export function buildRoomSnapshot(roomId: string, room: Room) {
  return {
    roomId,
    exportedAt: new Date().toISOString(),
    members: room.clients.map((client) => client.userName),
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
  };
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];

  return value.filter((item): item is string => typeof item === "string");
}

function sanitizeSnapshotFiles(value: unknown): FileItem[] {
  if (!Array.isArray(value)) {
    throw new Error("Snapshot files must be an array");
  }

  if (value.length > ROOM_LIMITS.maxFiles) {
    throw new Error(`Snapshot has too many files (limit ${ROOM_LIMITS.maxFiles})`);
  }

  const files: FileItem[] = [];
  const seenPaths = new Set<string>();

  for (const item of value) {
    if (!isObject(item)) {
      throw new Error("Snapshot file item must be an object");
    }

    if (typeof item.path !== "string" || typeof item.content !== "string") {
      throw new Error("Snapshot file item requires string path and content");
    }

    const filePath = normalizeWorkspacePath(item.path);

    if (!isValidWorkspacePath(filePath)) {
      throw new Error(`Invalid snapshot file path: ${item.path}`);
    }

    if (seenPaths.has(filePath)) {
      throw new Error(`Duplicate snapshot file path: ${filePath}`);
    }

    if (item.content.length > ROOM_LIMITS.maxFileSize) {
      throw new Error(`Snapshot file is too large: ${filePath}`);
    }

    seenPaths.add(filePath);
    files.push({
      path: filePath,
      content: item.content,
    });
  }

  if (workspaceSize(files) > ROOM_LIMITS.maxWorkspaceSize) {
    throw new Error("Snapshot workspace is too large");
  }

  return files;
}

function sanitizeSnapshotFolders(
  value: unknown,
  files: FileItem[]
): string[] {
  const folders = new Set<string>();
  const filePaths = new Set(files.map((file) => file.path));

  for (const folder of readStringArray(value)) {
    const folderPath = normalizeWorkspacePath(folder);

    if (!isValidWorkspacePath(folderPath)) continue;
    if (filePaths.has(folderPath)) continue;
    if (folders.size >= ROOM_LIMITS.maxFolders) break;

    folders.add(folderPath);
  }

  const tempRoom = {
    folders: Array.from(folders),
  } as Room;

  for (const file of files) {
    addParentFolders(tempRoom, file.path);
  }

  for (const folder of Array.from(folders)) {
    addParentFolders(tempRoom, folder);
  }

  return Array.from(new Set(tempRoom.folders));
}

function sanitizeRunHistory(value: unknown): Room["runHistory"] {
  if (!Array.isArray(value)) {
    return [];
  }

  const records = value
    .filter((item): item is Partial<Room["runHistory"][number]> => {
      return typeof item === "object" && item !== null;
    })
    .map((item): RunRecord => ({
      id: typeof item.id === "string" ? item.id : "",
      runner: typeof item.runner === "string" ? item.runner : "",
      filePath: typeof item.filePath === "string" ? item.filePath : "",
      language: typeof item.language === "string" ? item.language : "",
      startedAt: typeof item.startedAt === "string" ? item.startedAt : "",
      finishedAt: typeof item.finishedAt === "string" ? item.finishedAt : "",
      output: typeof item.output === "string" ? item.output : "",
      stdout: typeof item.stdout === "string" ? item.stdout : "",
      stderr: typeof item.stderr === "string" ? item.stderr : "",
      exitCode: typeof item.exitCode === "number" ? item.exitCode : null,
      timedOut: item.timedOut === true,
      stdinMode: item.stdinMode === "file" ? "file" : "console",
      stdinContent:
        typeof item.stdinContent === "string" ? item.stdinContent : "",
      ...sanitizeRunExtras(item),
    }))
    .slice(-50);

  return withUniqueRunIds(records);
}

export function restoreRoomFromSnapshot(room: Room, snapshot: unknown): void {
  if (!isObject(snapshot)) {
    throw new Error("Snapshot must be a JSON object");
  }

  const files = sanitizeSnapshotFiles(snapshot.files);
  const folders = sanitizeSnapshotFolders(snapshot.folders, files);
  const activeFilePath =
    typeof snapshot.activeFilePath === "string"
      ? normalizeWorkspacePath(snapshot.activeFilePath)
      : "";
  const activeFileExists = files.some((file) => file.path === activeFilePath);
  const onlineUsers = new Set(room.clients.map((client) => client.userName));
  const requestedController =
    typeof snapshot.currentController === "string"
      ? snapshot.currentController
      : null;
  const previousController = room.currentController;

  room.files = files;
  room.folders = folders;
  room.activeFilePath = activeFileExists ? activeFilePath : files[0]?.path || "";
  room.consoleInput =
    typeof snapshot.consoleInput === "string" ? snapshot.consoleInput : "";
  room.stdinMode = snapshot.stdinMode === "file" ? "file" : "console";
  if (snapshot.contest !== undefined) {
    room.contest = sanitizeContest(snapshot.contest);
  }
  room.runHistory = sanitizeRunHistory(snapshot.runHistory);
  room.controlTimeline = Array.isArray(snapshot.controlTimeline)
    ? sanitizeControlTimeline(snapshot.controlTimeline)
    : room.controlTimeline;

  if (requestedController && onlineUsers.has(requestedController)) {
    room.currentController = requestedController;
  } else if (previousController && onlineUsers.has(previousController)) {
    room.currentController = previousController;
  } else {
    room.currentController =
      room.clients.length > 0 ? room.clients[0].userName : null;
  }

  room.controlRequests = readStringArray(snapshot.controlRequests).filter(
    (name) => onlineUsers.has(name) && name !== room.currentController
  );
  // An imported timeline ends with whoever held control when it was
  // exported; from now on it is this room's controller.
  recordControlHolder(room, "Snapshot imported");
}
