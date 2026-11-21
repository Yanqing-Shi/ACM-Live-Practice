import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import type { FileItem } from "../protocol";

/**
 * What a kept build was made from. It is reused only while every recorded
 * input still has the same content and the watched paths are the same set.
 */
export type BuildInputs = {
  /** Workspace files the build read, with the SHA-256 of their content. */
  hashes: ReadonlyMap<string, string>;
  /**
   * Which workspace paths can change the build just by existing: a new
   * header, for example, can shadow what an include found before.
   */
  watches: (workspacePath: string) => boolean;
  /** The watched paths that existed when the build was made, sorted. */
  watchedPaths: readonly string[];
};

export type KeptBuild = {
  inputs: BuildInputs;
  /** The class `java` runs; empty for other languages. */
  javaClassName: string;
};

/** A kept build in use. Its directory is not deleted until it is released. */
export type BuildLease = {
  readonly dir: string;
  readonly build: KeptBuild;
  /** Safe to call more than once. */
  release(): void;
};

export type BuildCache = {
  /** Directory that holds every kept build. */
  readonly root: string;
  /** A new empty directory to compile into, so keeping the result needs no copy. */
  createDir(): string;
  /** The room's build for `key`, when it is still valid for `files`. */
  lookup(room: object, key: string, files: readonly FileItem[]): BuildLease | null;
  /**
   * Keep a successful build of `key` for the room, taking over `dir`. Returns
   * null when it cannot be kept; `dir` then still belongs to the caller.
   */
  store(room: object, key: string, dir: string, build: KeptBuild): BuildLease | null;
  /** Forget the room's builds and delete their directories once unused. */
  dropRoom(room: object): void;
  /** Delete every kept build and the root directory, for shutdown. */
  clear(): void;
  readonly entryCount: number;
  readonly totalBytes: number;
};

export type BuildCacheOptions = {
  root: string;
  maxEntriesPerRoom?: number;
  /** Bytes kept across all rooms. Builds live on the runner's tmpfs. */
  maxBytes?: number;
};

const DEFAULT_MAX_ENTRIES_PER_ROOM = 10;
const DEFAULT_MAX_BYTES = 128 * 1024 * 1024;

export function hashContent(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

export function watchedPaths(
  files: readonly FileItem[],
  watches: (workspacePath: string) => boolean
): string[] {
  return files
    .map((file) => file.path)
    .filter(watches)
    .sort();
}

export function inputsStillMatch(
  inputs: BuildInputs,
  files: readonly FileItem[]
): boolean {
  const contents = new Map(files.map((file) => [file.path, file.content]));

  for (const [filePath, hash] of inputs.hashes) {
    const content = contents.get(filePath);

    if (content === undefined || hashContent(content) !== hash) {
      return false;
    }
  }

  const now = watchedPaths(files, inputs.watches);

  return (
    now.length === inputs.watchedPaths.length &&
    now.every((filePath, index) => filePath === inputs.watchedPaths[index])
  );
}

/** Bytes of all files under `dir`. Symlinks count as themselves. */
function directorySize(dir: string): number {
  let total = 0;

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);

    total += entry.isDirectory()
      ? directorySize(fullPath)
      : fs.lstatSync(fullPath).size;
  }

  return total;
}

function removeDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

type Entry = {
  key: string;
  dir: string;
  bytes: number;
  build: KeptBuild;
  /** The room's entries, to remove this one from. */
  roomEntries: Map<string, Entry>;
  leases: number;
  removed: boolean;
};

/**
 * Compiled programs kept per room, in memory, with their directories on disk.
 * Rooms are keyed by their object, so a room loaded again starts empty and
 * no room can ever be handed another room's build.
 */
export function createBuildCache(options: BuildCacheOptions): BuildCache {
  const maxEntriesPerRoom = options.maxEntriesPerRoom ?? DEFAULT_MAX_ENTRIES_PER_ROOM;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const rooms = new WeakMap<object, Map<string, Entry>>();
  // Every entry, least recently used first. Maps and sets keep insertion
  // order, so using an entry moves it to the end.
  const recent = new Set<Entry>();
  let totalBytes = 0;

  function remove(entry: Entry): void {
    if (entry.removed) return;

    entry.removed = true;

    if (entry.roomEntries.get(entry.key) === entry) {
      entry.roomEntries.delete(entry.key);
    }

    recent.delete(entry);
    totalBytes -= entry.bytes;

    // A run still using it deletes it when done.
    if (entry.leases === 0) removeDir(entry.dir);
  }

  function touch(entry: Entry): void {
    entry.roomEntries.delete(entry.key);
    entry.roomEntries.set(entry.key, entry);
    recent.delete(entry);
    recent.add(entry);
  }

  function lease(entry: Entry): BuildLease {
    let released = false;

    entry.leases += 1;

    return {
      dir: entry.dir,
      build: entry.build,
      release() {
        if (released) return;

        released = true;
        entry.leases -= 1;

        if (entry.leases === 0 && entry.removed) removeDir(entry.dir);
      },
    };
  }

  /** Remove unused entries, oldest first, until `enough()` holds. */
  function evict(entries: Iterable<Entry>, enough: () => boolean): void {
    for (const entry of [...entries]) {
      if (enough()) return;
      if (entry.leases === 0) remove(entry);
    }
  }

  return {
    root: options.root,

    get entryCount() {
      return recent.size;
    },

    get totalBytes() {
      return totalBytes;
    },

    createDir() {
      fs.mkdirSync(options.root, { recursive: true });
      return fs.mkdtempSync(path.join(options.root, "build-"));
    },

    lookup(room, key, files) {
      const entry = rooms.get(room)?.get(key);

      if (!entry) return null;

      if (!fs.existsSync(entry.dir) || !inputsStillMatch(entry.build.inputs, files)) {
        remove(entry);
        return null;
      }

      touch(entry);
      return lease(entry);
    },

    store(room, key, dir, build) {
      let bytes: number;

      try {
        bytes = directorySize(dir);
      } catch {
        return null;
      }

      // Never worth emptying the cache for.
      if (bytes > maxBytes) return null;

      const roomEntries = rooms.get(room) ?? new Map<string, Entry>();
      const previous = roomEntries.get(key);

      rooms.set(room, roomEntries);

      if (previous) remove(previous);

      evict(recent, () => totalBytes + bytes <= maxBytes);

      if (totalBytes + bytes > maxBytes) return null;

      const entry: Entry = {
        key,
        dir,
        bytes,
        build,
        roomEntries,
        leases: 0,
        removed: false,
      };

      roomEntries.set(key, entry);
      recent.add(entry);
      totalBytes += bytes;

      // The new entry is leased, so this only removes the room's older builds.
      const held = lease(entry);

      evict(roomEntries.values(), () => roomEntries.size <= maxEntriesPerRoom);
      return held;
    },

    dropRoom(room) {
      const roomEntries = rooms.get(room);

      if (!roomEntries) return;

      rooms.delete(room);

      for (const entry of [...roomEntries.values()]) {
        remove(entry);
      }
    },

    clear() {
      for (const entry of [...recent]) {
        remove(entry);
      }

      removeDir(options.root);
    },
  };
}

// --- the process-wide cache ----------------------------------------------------

let defaultCache: BuildCache | null = null;

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Remove builds left by earlier server processes. Each process keeps its
 * builds in a directory named after its pid, so starting a second server on
 * the same machine (a test run next to a dev server) leaves the first one's
 * builds alone.
 */
export function sweepBuildCacheBase(base: string): void {
  let entries: fs.Dirent[];

  try {
    entries = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const pid = Number(entry.name);
    const anotherLiveServer =
      entry.isDirectory() &&
      String(pid) === entry.name &&
      pid > 0 &&
      pid !== process.pid &&
      isProcessAlive(pid);

    if (anotherLiveServer) continue;

    try {
      removeDir(path.join(base, entry.name));
    } catch {
      // Not ours to remove; it does no harm.
    }
  }
}

/**
 * The cache runs use unless told otherwise, created on first use under
 * `<RUNNER_WORK_DIR or the system temp dir>/icpc-build-cache/<pid>`.
 */
export function getDefaultBuildCache(): BuildCache {
  if (!defaultCache) {
    const base = path.join(
      process.env.RUNNER_WORK_DIR || os.tmpdir(),
      "icpc-build-cache"
    );

    sweepBuildCacheBase(base);

    const cache = createBuildCache({ root: path.join(base, String(process.pid)) });

    process.once("exit", () => cache.clear());
    defaultCache = cache;
  }

  return defaultCache;
}

/** Forget a room's builds in the process-wide cache, if it was ever created. */
export function dropRoomFromDefaultCache(room: object): void {
  defaultCache?.dropRoom(room);
}
