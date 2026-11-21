import type { AuditEventAction, ClientInfo, ControlEventType, Room } from "./types";
import { createDefaultContest } from "./contestActions";
import { appendAuditEvent, appendControlEvent } from "./events";
import { ROOM_LIMITS, workspaceSize } from "./limits";
import { isCoach } from "./session";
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
    auditEvents: [],
    contest: createDefaultContest(),
    locked: false,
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
  appendAuditEvent(room, {
    action: "member_joined",
    actor: client.userName,
  });

  // A coach never takes control: with only coaches in, nobody has it, and
  // the first member of the team to arrive gets it.
  if (room.currentController === null && !isCoach(room, client.userName)) {
    moveControl(room, client.userName, {
      type: "assigned",
      actor: "system",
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
  appendAuditEvent(room, {
    action: "member_left",
    actor: removedUserName,
  });

  let newController = room.currentController;
  let controllerChanged = false;

  if (room.currentController === removedUserName) {
    newController = pickNextController(room);
    controllerChanged = true;
    moveControl(room, newController, {
      type: "auto_transferred",
      actor: "system",
      note: "Previous controller left the room",
      auditDetail: `Previous controller ${removedUserName} left`,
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
  appendAuditEvent(room, {
    action: "member_left",
    actor: removedUserName,
    detail: "disconnected",
  });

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

  if (previousController === null || isConnected(room, previousController)) {
    return { controllerChanged: false, newController: previousController };
  }

  const newController = pickNextController(room);

  moveControl(room, newController, {
    type: "auto_transferred",
    actor: "system",
    note,
    auditDetail: `Previous controller ${previousController} is gone`,
  });

  return { controllerChanged: true, newController };
}

/**
 * The controller stayed idle while `requester` was asking for control, so it
 * passes to them. When that is due is decided by `idleCountdown`.
 */
export function transferControlFromIdleController(
  room: Room,
  requester: string
): ActionResult {
  if (!room.controlRequests.includes(requester)) {
    return { ok: false, error: `User "${requester}" has not requested control` };
  }

  return moveControl(room, requester, {
    type: "idle_transferred",
    actor: "system",
    note: "Previous controller was idle",
    auditDetail: `Previous controller ${room.currentController} was idle`,
  });
}

/**
 * `userName` did something. If they hold control, they are not idle: the
 * automatic hand-over waits again from now. Returns whether that was so.
 */
export function markControllerActive(room: Room, userName: string): boolean {
  if (room.currentController !== userName) return false;

  room.controllerActiveAt = Date.now();
  return true;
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
    appendAuditEvent(room, {
      action: "control_requested",
      actor: userName,
      target: room.currentController || undefined,
    });
  }

  return { ok: true };
}

function isConnected(room: Room, userName: string): boolean {
  return room.clients.some((client) => client.userName === userName);
}

/**
 * Who takes over when control has to move on without the controller
 * choosing: the teammate who asked first, or else whoever has been connected
 * longest. Never a coach. Null when no other member of the team is connected.
 */
export function pickNextController(room: Room): string | null {
  const eligible = (name: string) =>
    name !== room.currentController && isConnected(room, name) && !isCoach(room, name);

  return (
    room.controlRequests.find(eligible) ??
    room.clients.map((client) => client.userName).find(eligible) ??
    null
  );
}

type ControlChange = {
  type: ControlEventType;
  /** The member who moved control, or "system". */
  actor: string;
  note?: string;
  auditDetail?: string;
};

/** How each kind of change is written in the audit log, if at all. */
const AUDIT_ACTIONS: Partial<Record<ControlEventType, AuditEventAction>> = {
  approved: "control_approved",
  handed_over: "control_handed_over",
  auto_transferred: "control_auto_transferred",
  idle_transferred: "control_idle_transferred",
};

/**
 * Make `next` the controller, or nobody, and record why. Every change of
 * controller goes through here, so the same rules hold on every path:
 * control only goes to a connected member of the team (never a coach) who
 * does not hold it yet, their own request is settled, and their idle time
 * starts from now. The caller has already checked that `change.actor` may
 * move control.
 */
function moveControl(room: Room, next: string | null, change: ControlChange): ActionResult {
  if (next !== null) {
    if (next === room.currentController) {
      return { ok: false, error: "You already have control" };
    }

    if (!isConnected(room, next)) {
      return { ok: false, error: `Target user "${next}" is not in this room` };
    }

    if (isCoach(room, next)) {
      return { ok: false, error: `${next} is a coach: coaches watch and never take control` };
    }
  }

  const previousController = room.currentController;
  const auditAction = AUDIT_ACTIONS[change.type];

  room.currentController = next;
  room.controllerActiveAt = Date.now();

  if (next !== null) {
    room.controlRequests = room.controlRequests.filter((name) => name !== next);
  }

  appendControlEvent(room, {
    type: change.type,
    actor: change.actor,
    targetUserName: next ?? undefined,
    previousController,
    nextController: next,
    ...(change.note ? { note: change.note } : {}),
  });

  if (auditAction) {
    appendAuditEvent(room, {
      action: auditAction,
      actor: change.actor,
      target: next ?? undefined,
      ...(change.auditDetail ? { detail: change.auditDetail } : {}),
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

  if (!room.controlRequests.includes(targetUserName)) {
    return {
      ok: false,
      error: `User "${targetUserName}" has not requested control`,
    };
  }

  return moveControl(room, targetUserName, { type: "approved", actor: currentUserName });
}

/** The controller hands control to a teammate who has not asked for it. */
export function giveControl(
  room: Room,
  currentUserName: string,
  targetUserName: string
): ActionResult {
  if (room.currentController !== currentUserName) {
    return {
      ok: false,
      error: "Only the current controller can give control away",
    };
  }

  return moveControl(room, targetUserName, { type: "handed_over", actor: currentUserName });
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
    appendAuditEvent(room, {
      action: "control_rejected",
      actor: currentUserName,
      target: targetUserName,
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
  content = "",
  options: { activate?: boolean } = {}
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

  // Uploads add files without moving everyone's editor to each of them.
  if (options.activate !== false) {
    room.activeFilePath = newPath;
  }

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

  // Moving a folder under itself would tangle its contents into a copy of
  // its own path. Clients refuse this too; the server does not rely on it.
  if (newPath.startsWith(oldPrefix)) {
    return {
      ok: false,
      error: "A folder cannot be moved into one of its own folders",
    };
  }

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
