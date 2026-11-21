import type { ClientInfo, Room, RunSource } from "./types";
import { createDefaultContest } from "./contestActions";
import { appendControlEvent } from "./events";
import { ROOM_LIMITS, workspaceSize } from "./limits";
import {
  addParentFolders,
  chooseNextActiveFile,
  getParentFolders,
  hasFile,
  hasFolder,
  isValidWorkspacePath,
  normalizeWorkspacePath,
} from "./workspace";

export type ActionResult = {
  ok: boolean;
  error?: string;
};

export function createDefaultRoom(): Room {
  return {
    clients: [],
    members: [],
    currentController: null,
    controlRequests: [],
    folders: [],
    files: [],
    activeFilePath: "",
    consoleInput: "",
    stdinMode: "console",
    runHistory: [],
    controlTimeline: [],
    contest: createDefaultContest(),
  };
}

export function addClientToRoom(room: Room, client: ClientInfo): ActionResult {
  const alreadyInRoom = room.clients.some(
    (existingClient) => existingClient.userName === client.userName
  );

  if (alreadyInRoom) {
    return {
      ok: false,
      error: `User name "${client.userName}" already exists in room`,
    };
  }

  room.clients.push(client);

  if (room.currentController === null) {
    room.currentController = client.userName;
    appendControlEvent(room, {
      type: "assigned",
      actor: "system",
      targetUserName: client.userName,
      previousController: null,
      nextController: client.userName,
      note: "First room member became controller",
    });
  }

  return { ok: true };
}

export function removeClientFromRoomState(
  room: Room,
  client: ClientInfo
): {
  removedUserName: string;
  roomEmpty: boolean;
  newController: string | null;
  controllerChanged: boolean;
} {
  const removedUserName = client.userName;

  room.clients = room.clients.filter(
    (existingClient) => existingClient.socket !== client.socket
  );
  room.controlRequests = room.controlRequests.filter(
    (name) => name !== removedUserName
  );

  let newController = room.currentController;
  let controllerChanged = false;

  if (room.currentController === removedUserName) {
    newController = room.clients.length > 0 ? room.clients[0].userName : null;
    room.currentController = newController;
    controllerChanged = true;
    appendControlEvent(room, {
      type: "auto_transferred",
      actor: "system",
      targetUserName: newController || undefined,
      previousController: removedUserName,
      nextController: newController,
      note: "Previous controller left the room",
    });
  }

  return {
    removedUserName,
    roomEmpty: room.clients.length === 0,
    newController,
    controllerChanged,
  };
}

/**
 * Remove a dropped connection without touching control. The caller decides
 * when (or whether) control moves, so a short network blip does not reshuffle
 * the keyboard. Use `removeClientFromRoomState` for an explicit leave.
 */
export function detachClient(
  room: Room,
  client: ClientInfo
): { removedUserName: string; roomEmpty: boolean; wasController: boolean } {
  const removedUserName = client.userName;

  room.clients = room.clients.filter(
    (existingClient) => existingClient.socket !== client.socket
  );
  room.controlRequests = room.controlRequests.filter(
    (name) => name !== removedUserName
  );

  return {
    removedUserName,
    roomEmpty: room.clients.length === 0,
    wasController: room.currentController === removedUserName,
  };
}

/** Move control away from a controller that is no longer connected. */
export function transferControlFromAbsentController(
  room: Room,
  note = "Previous controller disconnected"
): { controllerChanged: boolean; newController: string | null } {
  const previousController = room.currentController;

  if (
    previousController === null ||
    room.clients.some((client) => client.userName === previousController)
  ) {
    return { controllerChanged: false, newController: previousController };
  }

  const newController =
    room.clients.length > 0 ? room.clients[0].userName : null;

  room.currentController = newController;
  room.controlRequests = room.controlRequests.filter(
    (name) => name !== newController
  );
  appendControlEvent(room, {
    type: "auto_transferred",
    actor: "system",
    targetUserName: newController || undefined,
    previousController,
    nextController: newController,
    note,
  });

  return { controllerChanged: true, newController };
}

export function requestControl(room: Room, userName: string): ActionResult {
  if (room.currentController === userName) {
    return {
      ok: false,
      error: "You are already the controller",
    };
  }

  if (!room.controlRequests.includes(userName)) {
    room.controlRequests.push(userName);
    appendControlEvent(room, {
      type: "requested",
      actor: userName,
      targetUserName: room.currentController || undefined,
      previousController: room.currentController,
      nextController: room.currentController,
    });
  }

  return { ok: true };
}

export function approveControl(
  room: Room,
  currentUserName: string,
  targetUserName: string
): ActionResult {
  if (room.currentController !== currentUserName) {
    return {
      ok: false,
      error: "Only the current controller can approve control requests",
    };
  }

  const targetExists = room.clients.some(
    (client) => client.userName === targetUserName
  );

  if (!targetExists) {
    return {
      ok: false,
      error: `Target user "${targetUserName}" is not in this room`,
    };
  }

  if (!room.controlRequests.includes(targetUserName)) {
    return {
      ok: false,
      error: `User "${targetUserName}" has not requested control`,
    };
  }

  const previousController = room.currentController;
  room.currentController = targetUserName;
  room.controlRequests = room.controlRequests.filter(
    (name) => name !== targetUserName
  );
  appendControlEvent(room, {
    type: "approved",
    actor: currentUserName,
    targetUserName,
    previousController,
    nextController: targetUserName,
  });

  return { ok: true };
}

export function rejectControl(
  room: Room,
  currentUserName: string,
  targetUserName: string
): ActionResult {
  if (room.currentController !== currentUserName) {
    return {
      ok: false,
      error: "Only the current controller can reject control requests",
    };
  }

  const hadRequest = room.controlRequests.includes(targetUserName);

  room.controlRequests = room.controlRequests.filter(
    (name) => name !== targetUserName
  );

  if (hadRequest) {
    appendControlEvent(room, {
      type: "rejected",
      actor: currentUserName,
      targetUserName,
      previousController: room.currentController,
      nextController: room.currentController,
    });
  }

  return { ok: true };
}

export function updateFileContent(
  room: Room,
  targetPath: string,
  content: string
): ActionResult {
  const file = room.files.find((f) => f.path === targetPath);

  if (!file) {
    return {
      ok: false,
      error:
        targetPath === room.activeFilePath
          ? "Active file not found"
          : `File "${targetPath}" not found`,
    };
  }

  if (content.length > ROOM_LIMITS.maxFileSize) {
    return {
      ok: false,
      error: `File is too large (limit ${ROOM_LIMITS.maxFileSize} characters)`,
    };
  }

  const nextWorkspaceSize =
    workspaceSize(room.files) - file.content.length + content.length;

  if (
    nextWorkspaceSize > ROOM_LIMITS.maxWorkspaceSize &&
    content.length > file.content.length
  ) {
    return {
      ok: false,
      error: "Workspace is full. Delete some files first.",
    };
  }

  file.content = content;
  return { ok: true };
}

export function updateActiveFileContent(
  room: Room,
  content: string
): ActionResult {
  return updateFileContent(room, room.activeFilePath, content);
}

export function switchActiveFile(room: Room, targetPath: string): ActionResult {
  const exists = room.files.some((f) => f.path === targetPath);

  if (!exists) {
    return {
      ok: false,
      error: `File "${targetPath}" not found`,
    };
  }

  room.activeFilePath = targetPath;
  return { ok: true };
}

export function createFolder(room: Room, rawPath: string): ActionResult {
  const folderPath = rawPath.trim().replace(/\/+$/, "");

  if (!isValidWorkspacePath(folderPath)) {
    return {
      ok: false,
      error: "Invalid folder path",
    };
  }

  if (
    !room.folders.includes(folderPath) &&
    room.folders.length >= ROOM_LIMITS.maxFolders
  ) {
    return {
      ok: false,
      error: `Too many folders (limit ${ROOM_LIMITS.maxFolders})`,
    };
  }

  const fileWithSamePath = room.files.some((f) => f.path === folderPath);

  if (fileWithSamePath) {
    return {
      ok: false,
      error: `A file named "${folderPath}" already exists`,
    };
  }

  const parentFolders = getParentFolders(folderPath);

  for (const parent of parentFolders) {
    if (!room.folders.includes(parent)) {
      room.folders.push(parent);
    }
  }

  if (!room.folders.includes(folderPath)) {
    room.folders.push(folderPath);
  }

  return { ok: true };
}

export function createFile(
  room: Room,
  rawPath: string,
  content = ""
): ActionResult {
  const newPath = rawPath.trim();

  if (!newPath) {
    return {
      ok: false,
      error: "File name is required",
    };
  }

  if (!isValidWorkspacePath(newPath)) {
    return {
      ok: false,
      error: "Invalid file path",
    };
  }

  const alreadyExists = room.files.some((f) => f.path === newPath);

  if (alreadyExists) {
    return {
      ok: false,
      error: `File "${newPath}" already exists`,
    };
  }

  if (room.folders.includes(newPath)) {
    return {
      ok: false,
      error: `A folder named "${newPath}" already exists`,
    };
  }

  if (room.files.length >= ROOM_LIMITS.maxFiles) {
    return {
      ok: false,
      error: `Too many files (limit ${ROOM_LIMITS.maxFiles})`,
    };
  }

  if (content.length > ROOM_LIMITS.maxFileSize) {
    return {
      ok: false,
      error: `File is too large (limit ${ROOM_LIMITS.maxFileSize} characters)`,
    };
  }

  if (workspaceSize(room.files) + content.length > ROOM_LIMITS.maxWorkspaceSize) {
    return {
      ok: false,
      error: "Workspace is full. Delete some files first.",
    };
  }

  addParentFolders(room, newPath);

  room.files.push({
    path: newPath,
    content,
  });

  room.activeFilePath = newPath;

  return { ok: true };
}

export function renameItem(
  room: Room,
  itemType: "file" | "folder",
  rawOldPath: string,
  rawNewPath: string
): ActionResult {
  const oldPath = normalizeWorkspacePath(rawOldPath);
  const newPath = normalizeWorkspacePath(rawNewPath);

  if (!isValidWorkspacePath(oldPath) || !isValidWorkspacePath(newPath)) {
    return {
      ok: false,
      error: "Invalid path",
    };
  }

  if (oldPath === newPath) {
    return { ok: true };
  }

  if (hasFile(room, newPath) || hasFolder(room, newPath)) {
    return {
      ok: false,
      error: `Path "${newPath}" already exists`,
    };
  }

  if (itemType === "file") {
    const file = room.files.find((f) => f.path === oldPath);

    if (!file) {
      return {
        ok: false,
        error: `File "${oldPath}" not found`,
      };
    }

    file.path = newPath;
    addParentFolders(room, newPath);

    if (room.activeFilePath === oldPath) {
      room.activeFilePath = newPath;
    }

    return { ok: true };
  }

  if (!room.folders.includes(oldPath)) {
    return {
      ok: false,
      error: `Folder "${oldPath}" not found`,
    };
  }

  const oldPrefix = oldPath + "/";

  room.folders = room.folders.map((folder) => {
    if (folder === oldPath) return newPath;

    if (folder.startsWith(oldPrefix)) {
      return newPath + folder.slice(oldPath.length);
    }

    return folder;
  });

  room.files = room.files.map((file) => {
    if (file.path.startsWith(oldPrefix)) {
      return {
        ...file,
        path: newPath + file.path.slice(oldPath.length),
      };
    }

    return file;
  });

  if (room.activeFilePath.startsWith(oldPrefix)) {
    room.activeFilePath = newPath + room.activeFilePath.slice(oldPath.length);
  }

  addParentFolders(room, newPath);

  room.folders = Array.from(new Set(room.folders));

  return { ok: true };
}

export function deleteItem(
  room: Room,
  itemType: "file" | "folder",
  rawPath: string
): ActionResult {
  const targetPath = normalizeWorkspacePath(rawPath);

  if (!isValidWorkspacePath(targetPath)) {
    return {
      ok: false,
      error: "Invalid path",
    };
  }

  if (itemType === "file") {
    const beforeCount = room.files.length;

    room.files = room.files.filter((f) => f.path !== targetPath);

    if (room.files.length === beforeCount) {
      return {
        ok: false,
        error: `File "${targetPath}" not found`,
      };
    }

    if (room.activeFilePath === targetPath) {
      chooseNextActiveFile(room);
    }

    return { ok: true };
  }

  if (!room.folders.includes(targetPath)) {
    return {
      ok: false,
      error: `Folder "${targetPath}" not found`,
    };
  }

  const prefix = targetPath + "/";

  room.folders = room.folders.filter(
    (folder) => folder !== targetPath && !folder.startsWith(prefix)
  );

  room.files = room.files.filter((file) => !file.path.startsWith(prefix));

  if (room.activeFilePath.startsWith(prefix)) {
    chooseNextActiveFile(room);
  }

  return { ok: true };
}

/** A free name next to `filePath`: "A/main.cpp" gives "A/main.restored.cpp". */
export function restoredCopyPath(room: Room, filePath: string): string {
  const slash = filePath.lastIndexOf("/");
  const dir = filePath.slice(0, slash + 1);
  const name = filePath.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";

  for (let attempt = 1; ; attempt++) {
    const candidate = `${dir}${stem}.restored${attempt > 1 ? `-${attempt}` : ""}${extension}`;

    if (!hasFile(room, candidate) && !hasFolder(room, candidate)) return candidate;
  }
}

/**
 * Put a run's file back as it was when the run started, or create it again
 * if it is gone. With `asCopy` it goes next to the file under a new name
 * instead. Either way it becomes the active file, so everyone sees it.
 */
export function restoreRunFile(
  room: Room,
  source: RunSource,
  asCopy: boolean
): ActionResult & { path?: string } {
  const target = asCopy ? restoredCopyPath(room, source.path) : source.path;
  const result = hasFile(room, target)
    ? updateFileContent(room, target, source.content)
    : createFile(room, target, source.content);

  if (!result.ok) return result;

  room.activeFilePath = target;
  return { ok: true, path: target };
}
