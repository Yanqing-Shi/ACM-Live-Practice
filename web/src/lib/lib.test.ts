import { afterEach, describe, expect, test, vi } from "vitest";
import { formatEvent } from "../components/BottomPanel";
import type {
  ContestState,
  ControlEvent,
  RoomReview,
  RoomStateMessage,
  RunRecord,
  RunSummary,
} from "../protocol";
import {
  applyLocalFileEdit,
  applyServerMessage,
  displayedOutput,
  initialRoomClientState,
  showOutput,
  type LocalEditContext,
  type RunOutput,
} from "../state/roomReducer";
import { fetchReview, fetchRunDetails, fetchServerCaps } from "./api";
import { CLIENT_CAPABILITIES, readServerCaps, WEB_CLIENT } from "./capabilities";
import { createClockNotifyPref } from "./clockNotify";
import {
  CLOCK_ALERT_MINUTES,
  clockAlertDecision,
  crossedThresholds,
  describeClockAlert,
  formatClock,
  formatDuration,
  getContestClock,
  parseDuration,
  type ClockAlertMemory,
} from "./contest";
import { formatCountdown } from "./countdown";
import {
  createEditorPrefsStore,
  DEFAULT_EDITOR_PREFS,
  sanitizeEditorPrefs,
} from "./editorPrefs";
import { editorLanguageForPath, isRunnablePath, PROGRAM_EXTENSIONS } from "./language";
import {
  getActionAvailabilityState,
  getEditorDisplayState,
  getEditorPermissionState,
} from "./permissions";
import {
  axisPercent,
  formatSpan,
  reviewSpan,
  runLanes,
  verdictGroup,
} from "./review";
import { inlineRunRecord, listRuns, RunDetailsCache } from "./runs";
import { createSessionStore } from "./sessionStore";
import { applyTextEdit, minimalEdit } from "./textDiff";
import {
  decodeTextFile,
  describeUpload,
  MAX_UPLOAD_CHARS,
  planUpload,
  readUploadCandidate,
  uploadTooLarge,
} from "./upload";
import {
  cleanRoomInput,
  formatRoomCode,
  isJoinableRoomInput,
  isValidRoomId,
  isValidUserName,
  normalizeRoomCode,
  readRoomFromLocation,
  roomPath,
  roomTitle,
} from "./validation";
import {
  baseName,
  buildFileTree,
  creationParent,
  duplicateTarget,
  getEmptyWorkspaceMessage,
  parentFolders,
  parentOf,
  planDuplicate,
  planMove,
  resolveNewEntry,
  shouldShowItemActions,
} from "./workspaceTree";

// --- ported from frontend/tests/validation.test.js ----------------------------

describe("validation", () => {
  test("room id allows expected shareable ids", () => {
    expect(isValidRoomId("abc")).toBe(true);
    expect(isValidRoomId("room-123_ABC")).toBe(true);
  });

  test("room id rejects empty, short, long, and unsafe ids", () => {
    expect(isValidRoomId("")).toBe(false);
    expect(isValidRoomId("ab")).toBe(false);
    expect(isValidRoomId("a".repeat(65))).toBe(false);
    expect(isValidRoomId("room/abc")).toBe(false);
    expect(isValidRoomId("room abc")).toBe(false);
  });

  test("user name allows concise visible names", () => {
    expect(isValidUserName("Alice")).toBe(true);
    expect(isValidUserName("Team 1")).toBe(true);
  });

  test("user name rejects empty, long, and control-character names", () => {
    expect(isValidUserName("")).toBe(false);
    expect(isValidUserName("a".repeat(33))).toBe(false);
    expect(isValidUserName("Alice\nBob")).toBe(false);
  });

  test("team codes are normalized, formatted and read from the URL", () => {
    expect(normalizeRoomCode("abc-def")).toBe("ABCDEF");
    expect(normalizeRoomCode("abc def ")).toBe("ABCDEF");
    expect(normalizeRoomCode("ABCDE0")).toBe(null);
    expect(cleanRoomInput(" abc-def ")).toBe("ABCDEF");
    expect(cleanRoomInput(" room-12ab34cd ")).toBe("room-12ab34cd");
    expect(isJoinableRoomInput("abc def")).toBe(true);
    expect(isJoinableRoomInput("a b")).toBe(false);
    expect(formatRoomCode("ABCDEF")).toBe("ABC-DEF");
    expect(formatRoomCode("room-12ab34cd")).toBe("room-12ab34cd");
    expect(roomPath("ABCDEF")).toBe("/r/ABCDEF");
    expect(readRoomFromLocation({ pathname: "/r/ABCDEF", search: "" })).toBe("ABCDEF");
    expect(readRoomFromLocation({ pathname: "/room/old-id/", search: "" })).toBe("old-id");
    expect(readRoomFromLocation({ pathname: "/", search: "?room=abc" })).toBe("abc");
    expect(readRoomFromLocation({ pathname: "/", search: "" })).toBe("");
  });
});

// --- ported from frontend/tests/workspaceTree.test.js -------------------------

describe("workspace tree", () => {
  test("empty workspace builds an empty tree without creating main.cpp", () => {
    expect(buildFileTree([], [])).toEqual([]);
    expect(getEmptyWorkspaceMessage()).toBe("No files yet.");
  });

  test("workspace tree nests files under explicit and implicit folders", () => {
    const tree = buildFileTree(
      ["A/tests"],
      [{ path: "A/main.cpp" }, { path: "notes.txt" }]
    );
    const folderA = tree[0];

    expect(folderA).toMatchObject({ type: "folder", name: "A", path: "A" });
    if (folderA.type !== "folder") throw new Error("expected folder");
    expect(folderA.children).toEqual([
      { type: "folder", name: "tests", path: "A/tests", children: [] },
      { type: "file", name: "main.cpp", path: "A/main.cpp" },
    ]);
    expect(tree[1]).toEqual({ type: "file", name: "notes.txt", path: "notes.txt" });
  });

  test("workspace tree entries sort folders before files by name", () => {
    const tree = buildFileTree(["B", "A"], [{ path: "z.txt" }, { path: "a.txt" }]);

    expect(tree.map((node) => node.name)).toEqual(["A", "B", "a.txt", "z.txt"]);
  });

  test("tree mutation actions only show for selected controller items", () => {
    expect(shouldShowItemActions(true, true)).toBe(true);
    expect(shouldShowItemActions(true, false)).toBe(false);
    expect(shouldShowItemActions(false, true)).toBe(false);
  });

  test("parent folders are listed outermost first", () => {
    expect(parentFolders("A/tests/1.in")).toEqual(["A", "A/tests"]);
    expect(parentFolders("main.cpp")).toEqual([]);
    expect(parentOf("A/tests/1.in")).toBe("A/tests");
    expect(parentOf("main.cpp")).toBe("");
    expect(baseName("A/tests/1.in")).toBe("1.in");
    expect(baseName("main.cpp")).toBe("main.cpp");
  });

  test("a new entry goes into the selected folder, or beside the selected file", () => {
    expect(creationParent(null)).toBe("");
    expect(creationParent({ type: "folder", path: "A/tests" })).toBe("A/tests");
    expect(creationParent({ type: "file", path: "A/main.cpp" })).toBe("A");
    expect(creationParent({ type: "file", path: "notes.txt" })).toBe("");
  });

  test("a typed name becomes a path inside its parent folder", () => {
    const existing = new Set(["A", "A/main.cpp", "notes.txt"]);

    expect(resolveNewEntry("b.cpp", "", existing)).toEqual({ ok: true, path: "b.cpp" });
    expect(resolveNewEntry("  b.cpp ", "A", existing)).toEqual({ ok: true, path: "A/b.cpp" });
    // A name may create folders on the way, as in an editor.
    expect(resolveNewEntry("tests/1.in", "A", existing)).toEqual({
      ok: true,
      path: "A/tests/1.in",
    });
  });

  test("names that cannot be used are explained", () => {
    const existing = new Set(["A", "A/main.cpp", "notes.txt"]);
    const error = (name: string, parent = "") => {
      const resolved = resolveNewEntry(name, parent, existing);
      return resolved.ok ? null : resolved.error;
    };

    expect(error("")).toMatch(/required/);
    expect(error("   ")).toMatch(/required/);
    expect(error("notes.txt")).toMatch(/already exists/);
    expect(error("main.cpp", "A")).toMatch(/already exists/);
    expect(error("A")).toMatch(/already exists/);
    expect(error("a\\b")).toMatch(/Use \//);
    expect(error("/abs")).toMatch(/start or end/);
    expect(error("dir/")).toMatch(/start or end/);
    expect(error("../up")).toMatch(/two dots/);
    expect(error("a//b")).toMatch(/not a valid name/);
    expect(error("./a")).toMatch(/not a valid name/);
    expect(error("x".repeat(201))).toMatch(/too long/);
    expect(error("main.cpp")).toBe(null);
  });

  test("renaming to the same name is not a clash, to another entry is", () => {
    const existing = new Set(["A/main.cpp", "A/other.cpp"]);

    expect(resolveNewEntry("main.cpp", "A", existing, "A/main.cpp")).toEqual({
      ok: true,
      path: "A/main.cpp",
    });
    expect(resolveNewEntry("other.cpp", "A", existing, "A/main.cpp").ok).toBe(false);
    expect(resolveNewEntry("solution.cpp", "A", existing, "A/main.cpp")).toEqual({
      ok: true,
      path: "A/solution.cpp",
    });
  });
});

describe("drag to move", () => {
  const existing = new Set(["A", "A/main.cpp", "A/sub", "A/sub/1.in", "AB", "B", "B/main.cpp", "notes.txt"]);
  const file = (path: string) => ({ type: "file" as const, path });
  const folder = (path: string) => ({ type: "folder" as const, path });

  test("a row dropped on a folder moves into it", () => {
    expect(planMove(file("notes.txt"), "A", existing)).toEqual({ kind: "move", path: "A/notes.txt" });
    expect(planMove(file("A/sub/1.in"), "", existing)).toEqual({ kind: "move", path: "1.in" });
    expect(planMove(folder("A/sub"), "B", existing)).toEqual({ kind: "move", path: "B/sub" });
    // A folder whose name merely starts the same is not inside it.
    expect(planMove(folder("A"), "AB", existing)).toEqual({ kind: "move", path: "AB/A" });
  });

  test("dropping where it already is does nothing", () => {
    expect(planMove(file("A/main.cpp"), "A", existing)).toEqual({ kind: "none" });
    expect(planMove(file("notes.txt"), "", existing)).toEqual({ kind: "none" });
    expect(planMove(folder("A/sub"), "A", existing)).toEqual({ kind: "none" });
    expect(planMove(folder("A"), "A", existing)).toEqual({ kind: "none" });
  });

  test("a folder cannot go into one of its own folders", () => {
    expect(planMove(folder("A"), "A/sub", existing)).toEqual({
      kind: "refused",
      error: "A folder cannot be moved into one of its own folders.",
    });
  });

  test("a name that is taken in the target is refused, never overwritten", () => {
    expect(planMove(file("A/main.cpp"), "B", existing)).toEqual({
      kind: "refused",
      error: '"B" already has something named "main.cpp".',
    });
    expect(planMove(file("A/sub/1.in"), "", new Set([...existing, "1.in"]))).toEqual({
      kind: "refused",
      error: 'The top level already has something named "1.in".',
    });
  });

  test("a move that would make a path too long is refused", () => {
    const deep = "d".repeat(150);
    const long = `${"x".repeat(60)}.txt`;
    const names = new Set([deep, long]);

    expect(planMove(file(long), deep, names)).toEqual({
      kind: "refused",
      error: "That path is too long.",
    });
  });
});

describe("duplicate", () => {
  const file = (path: string) => ({ type: "file" as const, path });
  const folder = (path: string) => ({ type: "folder" as const, path });
  const target = (item: { type: "file" | "folder"; path: string }, names: string[]) => {
    const resolved = duplicateTarget(item, new Set(names));
    return resolved.ok ? resolved.path : resolved.error;
  };

  test("copies are named like an editor names them", () => {
    expect(target(file("main.cpp"), ["main.cpp"])).toBe("main copy.cpp");
    expect(target(file("main.cpp"), ["main.cpp", "main copy.cpp"])).toBe("main copy 2.cpp");
    expect(
      target(file("A/main.cpp"), ["A", "A/main.cpp", "A/main copy.cpp", "A/main copy 2.cpp"])
    ).toBe("A/main copy 3.cpp");
    // The extension is the last one; a leading dot is part of the name.
    expect(target(file("in.tar.gz"), ["in.tar.gz"])).toBe("in.tar copy.gz");
    expect(target(file(".gitignore"), [".gitignore"])).toBe(".gitignore copy");
    expect(target(file("Makefile"), ["Makefile"])).toBe("Makefile copy");
    // A folder name has no extension, even with a dot in it.
    expect(target(folder("A"), ["A", "A/main.cpp"])).toBe("A copy");
    expect(target(folder("v1.2"), ["v1.2"])).toBe("v1.2 copy");
  });

  test("copying a copy numbers on instead of adding copy again", () => {
    const names = ["main.cpp", "main copy.cpp", "main copy 2.cpp"];

    expect(target(file("main copy.cpp"), names)).toBe("main copy 3.cpp");
    expect(target(file("main copy 2.cpp"), names)).toBe("main copy 3.cpp");
    expect(target(folder("A copy"), ["A", "A copy"])).toBe("A copy 2");
  });

  test("a copy whose path would be too long is refused", () => {
    const long = `${"x".repeat(195)}.cpp`;

    expect(target(file(long), [long])).toMatch(/too long/);
  });

  test("a folder copy brings its subfolders and files along", () => {
    const files = [
      { path: "A/main.cpp", content: "int main(){}" },
      { path: "A/tests/1.in", content: "1 2" },
      { path: "AB/other.cpp", content: "no" },
    ];
    const folders = ["A", "A/tests", "A/empty", "AB"];

    expect(planDuplicate(folder("A"), files, folders)).toEqual({
      ok: true,
      target: "A copy",
      folders: ["A copy", "A copy/tests", "A copy/empty"],
      files: [
        { path: "A copy/main.cpp", content: "int main(){}" },
        { path: "A copy/tests/1.in", content: "1 2" },
      ],
    });
    expect(planDuplicate(file("A/main.cpp"), files, folders)).toEqual({
      ok: true,
      target: "A/main copy.cpp",
      folders: [],
      files: [{ path: "A/main copy.cpp", content: "int main(){}" }],
    });
    expect(planDuplicate(file("gone.cpp"), files, folders).ok).toBe(false);
  });

  test("a folder copy with a path inside that would be too long is refused", () => {
    const deep = `A/${"d".repeat(190)}`;
    const copy = planDuplicate(folder("A"), [{ path: `${deep}/x.txt`, content: "" }], ["A", deep]);

    expect(copy.ok ? "" : copy.error).toMatch(/too long/);
  });
});

describe("upload", () => {
  const bytes = (text: string) => new TextEncoder().encode(text);

  test("text files are read as UTF-8; binaries and other encodings are refused", () => {
    expect(decodeTextFile(bytes("int main() {}\n"))).toEqual({ ok: true, text: "int main() {}\n" });
    expect(decodeTextFile(bytes("héllo, 世界\r\n"))).toEqual({ ok: true, text: "héllo, 世界\r\n" });
    // A byte-order mark is not part of the text.
    expect(decodeTextFile(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]))).toEqual({ ok: true, text: "a" });
    expect(decodeTextFile(new Uint8Array())).toEqual({ ok: true, text: "" });
    expect(decodeTextFile(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0, 1]))).toEqual({
      ok: false,
      error: "is not a text file",
    });
    // Latin-1 "é" on its own is not valid UTF-8.
    expect(decodeTextFile(new Uint8Array([0x63, 0x61, 0x66, 0xe9]))).toEqual({
      ok: false,
      error: "is not UTF-8 text",
    });
  });

  test("the server's per-file limit is checked before sending", () => {
    expect(decodeTextFile(bytes("x".repeat(MAX_UPLOAD_CHARS))).ok).toBe(true);
    expect(decodeTextFile(bytes("x".repeat(MAX_UPLOAD_CHARS + 1)))).toEqual({
      ok: false,
      error: "is larger than 256 KiB, the most one room file can hold",
    });
    // Too big to be worth reading at all.
    expect(uploadTooLarge(3 * MAX_UPLOAD_CHARS)).toBe(false);
    expect(uploadTooLarge(3 * MAX_UPLOAD_CHARS + 1)).toBe(true);
  });

  test("reading a file turns it into a candidate or a reason", async () => {
    const fakeFile = (name: string, content: Uint8Array) => ({
      name,
      size: content.length,
      arrayBuffer: async () => content.slice().buffer,
    });

    expect(await readUploadCandidate(fakeFile("a.txt", bytes("hi")))).toEqual({
      name: "a.txt",
      text: "hi",
    });
    expect(await readUploadCandidate(fakeFile("a.out", new Uint8Array([0, 0])))).toEqual({
      name: "a.out",
      error: "is not a text file",
    });
    expect(
      await readUploadCandidate({
        name: "huge.in",
        size: 10_000_000,
        arrayBuffer: async () => {
          throw new Error("must not be read");
        },
      })
    ).toMatchObject({ name: "huge.in", error: expect.stringMatching(/256 KiB/) });
    expect(
      await readUploadCandidate({
        name: "folder",
        size: 0,
        arrayBuffer: async () => {
          throw new Error("NotFoundError");
        },
      })
    ).toMatchObject({ error: expect.stringMatching(/folders cannot be uploaded/) });
  });

  test("names that are taken are skipped, never overwritten", () => {
    const existing = new Set(["A", "A/main.cpp", "notes.txt"]);
    const plan = planUpload(
      [
        { name: "main.cpp", text: "new" },
        { name: "1.in", text: "1 2" },
        { name: "data.bin", error: "is not a text file" },
        { name: "a..b.txt", text: "x" },
        { name: "1.in", text: "dropped twice" },
      ],
      "A",
      existing
    );

    expect(plan.create).toEqual([{ path: "A/1.in", content: "1 2" }]);
    expect(plan.skipped).toEqual(["main.cpp", "1.in"]);
    expect(plan.refused).toEqual([
      { name: "data.bin", error: "is not a text file" },
      {
        name: "a..b.txt",
        error: "has a name that cannot be used (The name cannot contain two dots in a row.)",
      },
    ]);
    expect(planUpload([{ name: "notes.txt", text: "x" }], "", existing).skipped).toEqual([
      "notes.txt",
    ]);
    expect(planUpload([{ name: "notes.txt", text: "x" }], "A", existing).create).toEqual([
      { path: "A/notes.txt", content: "x" },
    ]);
  });

  test("the uploader hears about skipped and refused files only", () => {
    const quiet = { create: [{ path: "a.txt", content: "" }], skipped: [], refused: [] };

    expect(describeUpload(quiet, "")).toEqual([]);
    expect(
      describeUpload(
        {
          create: [],
          skipped: ["main.cpp"],
          refused: [{ name: "data.bin", error: "is not a text file" }],
        },
        "A"
      )
    ).toEqual([
      {
        kind: "info",
        text: "Skipped main.cpp: that name is already taken in A. Nothing was overwritten.",
      },
      { kind: "error", text: "Not uploaded: data.bin is not a text file." },
    ]);
    expect(
      describeUpload({ create: [], skipped: ["a", "b", "c", "d", "e"], refused: [] }, "")[0].text
    ).toBe("Skipped a, b, c and 2 more: those names are already taken at the top level. Nothing was overwritten.");
    expect(
      describeUpload(
        {
          create: [],
          skipped: [],
          refused: ["1", "2", "3", "4", "5"].map((name) => ({ name, error: "is bad" })),
        },
        ""
      )[0].text
    ).toBe("Not uploaded: 1 is bad; 2 is bad; 3 is bad; and 2 more.");
  });
});

// --- ported from frontend/tests/workspaceState.test.js ------------------------

describe("permissions and editor display", () => {
  test("empty workspace has read-only editor copy without requiring main.cpp", () => {
    const display = getEditorDisplayState([], "", "");
    const permission = getEditorPermissionState({
      currentController: "Alice",
      currentUserName: "Alice",
      activeFilePath: "",
      displayedFilePath: display.path,
    });

    expect(display.hasFile).toBe(false);
    expect(display.path).toBe("");
    expect(display.content).toMatch(/No file selected/);
    expect(permission.canEdit).toBe(false);
    expect(permission.statusText).toBe("Editing status: no file selected");
  });

  test("run code is disabled when the controller has no active file", () => {
    const availability = getActionAvailabilityState({
      joined: true,
      currentControllerName: "Alice",
      currentUserName: "Alice",
      activeFilePath: "",
    });

    expect(availability.canControl).toBe(true);
    expect(availability.hasActiveFile).toBe(false);
    expect(availability.runCodeDisabled).toBe(true);
    expect(availability.createFileDisabled).toBe(false);
    expect(availability.createFolderDisabled).toBe(false);
  });

  test("observer controls are read-only while file viewing remains possible", () => {
    const files = [{ path: "A/main.cpp", content: "int main() {}" }];
    const display = getEditorDisplayState(files, "A/main.cpp", "");
    const availability = getActionAvailabilityState({
      joined: true,
      currentControllerName: "Alice",
      currentUserName: "Bob",
      activeFilePath: "A/main.cpp",
    });
    const permission = getEditorPermissionState({
      currentController: "Alice",
      currentUserName: "Bob",
      activeFilePath: "A/main.cpp",
      displayedFilePath: display.path,
    });

    expect(display.content).toBe("int main() {}");
    expect(availability.runCodeDisabled).toBe(true);
    expect(availability.createFileDisabled).toBe(true);
    expect(availability.consoleInputDisabled).toBe(true);
    expect(availability.stdinModeDisabled).toBe(true);
    expect(permission.canEdit).toBe(false);
    expect(permission.statusText).toBe("Editing status: read-only");
  });

  test("observer can display a locally selected file without changing active file", () => {
    const files = [
      { path: "A/main.cpp", content: "active" },
      { path: "B/main.cpp", content: "local" },
    ];
    const display = getEditorDisplayState(files, "A/main.cpp", "B/main.cpp");

    expect(display.path).toBe("B/main.cpp");
    expect(display.content).toBe("local");
  });

  test("a deleted local file falls back to the active file", () => {
    const files = [{ path: "A/main.cpp", content: "active" }];

    expect(getEditorDisplayState(files, "A/main.cpp", "gone.cpp").path).toBe("A/main.cpp");
  });

  test("the run button is disabled while a run is in progress", () => {
    const availability = getActionAvailabilityState({
      joined: true,
      currentControllerName: "Alice",
      currentUserName: "Alice",
      activeFilePath: "a.cpp",
      running: true,
    });

    expect(availability.runCodeDisabled).toBe(true);
    expect(availability.canStopRun).toBe(false);
  });

  test("Run turns into Stop for the controller while something runs, if the server can stop", () => {
    const state = (overrides: Partial<Parameters<typeof getActionAvailabilityState>[0]>) =>
      getActionAvailabilityState({
        joined: true,
        currentControllerName: "Alice",
        currentUserName: "Alice",
        activeFilePath: "a.cpp",
        running: true,
        serverCanStop: true,
        ...overrides,
      });

    expect(state({}).canStopRun).toBe(true);
    expect(state({ running: false }).canStopRun).toBe(false);
    // An older server cannot stop a run: the button stays "Running…".
    expect(state({ serverCanStop: false }).canStopRun).toBe(false);
    // Only the member with control may stop it.
    expect(state({ currentUserName: "Bob" }).canStopRun).toBe(false);
    expect(state({ joined: false }).canStopRun).toBe(false);
  });
});

// --- new client logic ---------------------------------------------------------

describe("minimal text edits", () => {
  const cases: Array<[string, string]> = [
    ["", ""],
    ["abc", "abc"],
    ["", "abc"],
    ["abc", ""],
    ["hello world", "hello brave world"],
    ["hello brave world", "hello world"],
    ["aaaa", "aaa"],
    ["aaa", "aaaa"],
    ["int main(){}", "int main(){ return 0; }"],
    ["line1\nline2\nline3", "line1\nLINE2\nline3"],
    ["a😀b", "a😁b"],
    ["😀", "😀😀"],
  ];

  test.each(cases)("%j -> %j round-trips", (before, after) => {
    expect(applyTextEdit(before, minimalEdit(before, after))).toBe(after);
  });

  test("only the changed span is replaced", () => {
    expect(minimalEdit("hello world", "hello brave world")).toEqual({
      start: 6,
      end: 6,
      text: "brave ",
    });
    expect(minimalEdit("same", "same")).toBe(null);
  });

  test("surrogate pairs are never split", () => {
    const edit = minimalEdit("a😀b", "a😁b");

    expect(edit).toEqual({ start: 1, end: 3, text: "😁" });
  });
});

function roomState(overrides: Partial<RoomStateMessage> = {}): RoomStateMessage {
  return {
    type: "room_state",
    roomId: "ABCDEF",
    members: ["Alice", "Bob"],
    memberStates: [
      { name: "Alice", connected: true },
      { name: "Bob", connected: true },
    ],
    currentController: "Alice",
    controlRequests: [],
    files: [{ path: "main.cpp", content: "v1" }],
    folders: [],
    activeFilePath: "main.cpp",
    consoleInput: "",
    stdinMode: "console",
    runHistory: [],
    controlTimeline: [],
    contest: contest(),
    running: false,
    serverTime: "2026-11-01T10:00:00.000Z",
    ...overrides,
  };
}

function contest(overrides: Partial<ContestState> = {}): ContestState {
  return {
    durationMinutes: 300,
    startedAt: null,
    endedAt: null,
    ...overrides,
  };
}

function editContext(overrides: Partial<LocalEditContext> = {}): LocalEditContext {
  return {
    userName: "Alice",
    unackedPaths: new Set(),
    consoleUnacked: false,
    ...overrides,
  };
}

describe("room state reducer", () => {
  const joined = applyServerMessage(initialRoomClientState, roomState(), 0, editContext());

  test("the server clock offset is taken from room updates", () => {
    const at = Date.parse("2026-11-01T09:59:58.000Z");
    const state = applyServerMessage(initialRoomClientState, roomState(), at, editContext());

    expect(state.serverTimeOffsetMs).toBe(2000);
  });

  test("the typing controller keeps text the server has not acknowledged", () => {
    const typed = applyLocalFileEdit(joined, "main.cpp", "v1 plus more typing");
    const next = applyServerMessage(
      typed,
      roomState({ files: [{ path: "main.cpp", content: "v1 plus" }], controlRequests: ["Bob"] }),
      0,
      editContext({ unackedPaths: new Set(["main.cpp"]) })
    );

    expect(next.room?.files[0].content).toBe("v1 plus more typing");
    expect(next.room?.controlRequests).toEqual(["Bob"]);
    expect(next.remoteRevs["main.cpp"]).toBe(joined.remoteRevs["main.cpp"]);
  });

  test("a state from before the first keystroke does not wipe what was typed", () => {
    // The file was just created empty; the controller has typed, and an
    // update generated before the server saw any of it arrives late.
    const created = applyServerMessage(
      initialRoomClientState,
      roomState({ files: [{ path: "main.cpp", content: "" }] }),
      0,
      editContext()
    );
    const typed = applyLocalFileEdit(created, "main.cpp", "line 0 abc");
    const next = applyServerMessage(
      typed,
      roomState({ files: [{ path: "main.cpp", content: "" }] }),
      0,
      editContext({ unackedPaths: new Set(["main.cpp"]) })
    );

    expect(next.room?.files[0].content).toBe("line 0 abc");
  });

  test("once every edit is acknowledged the server's text is authoritative", () => {
    const typed = applyLocalFileEdit(joined, "main.cpp", "local");
    const next = applyServerMessage(
      typed,
      roomState({ files: [{ path: "main.cpp", content: "imported snapshot" }] }),
      0,
      editContext()
    );

    expect(next.room?.files[0].content).toBe("imported snapshot");
    expect(next.remoteRevs["main.cpp"]).toBe((typed.remoteRevs["main.cpp"] || 0) + 1);
  });

  test("unacknowledged edits to one file do not shield another file", () => {
    const two = applyServerMessage(
      initialRoomClientState,
      roomState({
        files: [
          { path: "main.cpp", content: "a" },
          { path: "out.txt", content: "old" },
        ],
      }),
      0,
      editContext()
    );
    const typed = applyLocalFileEdit(two, "main.cpp", "ab");
    const next = applyServerMessage(
      typed,
      roomState({
        files: [
          { path: "main.cpp", content: "a" },
          { path: "out.txt", content: "written by the run" },
        ],
      }),
      0,
      editContext({ unackedPaths: new Set(["main.cpp"]) })
    );

    expect(next.room?.files.map((file) => file.content)).toEqual(["ab", "written by the run"]);
  });

  test("an observer always takes the server's text", () => {
    const bob = editContext({ userName: "Bob", unackedPaths: new Set(["main.cpp"]) });
    const state = applyServerMessage(initialRoomClientState, roomState(), 0, bob);
    const next = applyServerMessage(
      state,
      roomState({ files: [{ path: "main.cpp", content: "v2" }] }),
      0,
      bob
    );

    expect(next.room?.files[0].content).toBe("v2");
  });

  test("someone who just received control starts from the server's text", () => {
    const bob = editContext({ userName: "Bob", unackedPaths: new Set(["main.cpp"]) });
    const state = applyServerMessage(initialRoomClientState, roomState(), 0, bob);
    const next = applyServerMessage(
      state,
      roomState({ currentController: "Bob", files: [{ path: "main.cpp", content: "handed over" }] }),
      0,
      bob
    );

    expect(next.room?.files[0].content).toBe("handed over");
  });

  test("the console input follows the same rule", () => {
    const typed = { ...joined, room: { ...joined.room!, consoleInput: "1 2 3" } };
    const stale = roomState({ consoleInput: "1 2" });

    expect(
      applyServerMessage(typed, stale, 0, editContext({ consoleUnacked: true })).room
        ?.consoleInput
    ).toBe("1 2 3");
    expect(applyServerMessage(typed, stale, 0, editContext()).room?.consoleInput).toBe("1 2");
  });

  test("file and console updates from the controller patch the room", () => {
    let state = applyServerMessage(
      joined,
      { type: "file_updated", path: "main.cpp", content: "v2", updatedBy: "Alice" },
      0,
      editContext({ userName: "Bob" })
    );
    state = applyServerMessage(
      state,
      { type: "console_input_updated", consoleInput: "1 2\n", updatedBy: "Alice" },
      0,
      editContext({ userName: "Bob" })
    );

    expect(state.room?.files[0].content).toBe("v2");
    expect(state.room?.consoleInput).toBe("1 2\n");
    expect(state.remoteRevs["main.cpp"]).toBe((joined.remoteRevs["main.cpp"] || 0) + 1);
  });

  test("the room lock comes with each update; servers without it send none", () => {
    expect(applyServerMessage(joined, roomState({ locked: true }), 0, editContext()).room?.locked).toBe(true);
    expect(joined.room?.locked).toBe(undefined);
  });

  test("typing locally never counts as a server revision", () => {
    const typed = applyLocalFileEdit(joined, "main.cpp", "typed here");

    expect(typed.remoteRevs).toBe(joined.remoteRevs);
  });

  test("run results set the output with a status, including legacy messages", () => {
    const base = { type: "run_result" as const, stdout: "", stderr: "", runner: "Alice" };
    const outputStatus = (message: Record<string, unknown>) =>
      applyServerMessage(joined, { ...base, ...message } as never, 5, editContext()).output
        ?.status;

    expect(outputStatus({ output: "x", exitCode: 0, timedOut: false, status: "memory_limit" })).toBe("memory_limit");
    expect(outputStatus({ output: "[Running by Alice...]\n", exitCode: null, timedOut: false })).toBe("running");
    expect(outputStatus({ output: "[Compile failed]\n", exitCode: 1, timedOut: false })).toBe("compile_error");
    expect(outputStatus({ output: "x", exitCode: 0, timedOut: false })).toBe("ok");
    expect(outputStatus({ output: "x", exitCode: 3, timedOut: false })).toBe("runtime_error");
    expect(outputStatus({ output: "x", exitCode: null, timedOut: true })).toBe("time_limit");
  });

  test("a stopped run keeps its existing status and is marked as stopped", () => {
    const stopped = applyServerMessage(
      joined,
      {
        type: "run_result",
        output: "[Stopped by Alice]\n",
        stdout: "",
        stderr: "",
        exitCode: null,
        timedOut: false,
        runner: "Alice",
        status: "runtime_error",
        stopped: true,
      },
      5,
      editContext()
    ).output;

    expect(stopped?.status).toBe("runtime_error");
    expect(stopped?.stopped).toBe(true);

    const finished = applyServerMessage(
      joined,
      { type: "run_result", output: "x", stdout: "", stderr: "", exitCode: 0, timedOut: false, runner: "Alice", status: "ok" },
      6,
      editContext()
    ).output;

    expect(finished?.stopped).toBeUndefined();
  });

  test("a running program's output shows as it arrives, until the final result replaces it", () => {
    const result = (status: "running" | "ok", output: string) =>
      ({ type: "run_result", output, stdout: "", stderr: "", exitCode: status === "ok" ? 0 : null, timedOut: false, runner: "Alice", status, runId: "run_1" }) as const;
    const chunk = (stream: "stdout" | "stderr", data: string, reset?: boolean) =>
      ({ type: "run_output", runId: "run_1", stream, data, ...(reset ? { reset } : {}) }) as const;

    let state = applyServerMessage(joined, result("running", "[Running by Alice...]\n"), 5, editContext());

    expect(state.output?.live).toEqual({ stdout: "", stderr: "" });

    state = applyServerMessage(state, chunk("stdout", "step 1\n"), 6, editContext());
    state = applyServerMessage(state, chunk("stderr", "warn\n"), 7, editContext());
    state = applyServerMessage(state, chunk("stdout", "step 2\n"), 8, editContext());

    expect(state.output).toMatchObject({
      text: "[Running by Alice...]\n",
      status: "running",
      runner: "Alice",
      liveRunId: "run_1",
      live: { stdout: "step 1\nstep 2\n", stderr: "warn\n" },
    });
    // A live run is shown as it is, not fetched from the history like a picked run.
    expect(displayedOutput(state.output, undefined, () => undefined)).toBe(state.output);
    // Output arriving is not a new result: the tab is not brought forward again.
    expect(state.output?.receivedAt).toBe(5);

    // A second "running" result of the same run keeps what arrived.
    state = applyServerMessage(state, result("running", "[Running by Alice...]\n"), 9, editContext());
    expect(state.output?.live?.stdout).toBe("step 1\nstep 2\n");

    state = applyServerMessage(state, result("ok", "[Finished by Alice]\nstdout:\nstep 1\nstep 2\n"), 10, editContext());
    expect(state.output?.live).toBeUndefined();
    expect(state.output?.text).toMatch(/^\[Finished by Alice\]/);

    // Output of a run that has ended changes nothing.
    expect(applyServerMessage(state, chunk("stdout", "late\n"), 11, editContext())).toBe(state);
  });

  test("someone who joins mid-run is caught up with the output so far", () => {
    const reset = (stream: "stdout" | "stderr", data: string) =>
      ({ type: "run_output", runId: "run_2", stream, data, reset: true }) as const;
    let state = applyServerMessage(joined, reset("stdout", "so far\n"), 5, editContext());

    expect(state.output).toMatchObject({ status: "running", liveRunId: "run_2", live: { stdout: "so far\n", stderr: "" } });

    state = applyServerMessage(state, reset("stderr", "oops\n"), 6, editContext());
    state = applyServerMessage(state, reset("stdout", "again\n"), 7, editContext());
    expect(state.output?.live).toEqual({ stdout: "again\n", stderr: "oops\n" });
  });
});

describe("contest clock", () => {
  const start = Date.parse("2026-11-01T10:00:00.000Z");
  const running = contest({ startedAt: "2026-11-01T10:00:00.000Z" });

  test("before the start the full duration remains", () => {
    expect(getContestClock(contest(), start)).toEqual({
      phase: "not_started",
      elapsedMs: 0,
      remainingMs: 300 * 60_000,
      timeUp: false,
    });
  });

  test("a running contest counts down and finishes when time is up", () => {
    const mid = getContestClock(running, start + 90 * 60_000);

    expect(mid.phase).toBe("running");
    expect(formatClock(mid.remainingMs)).toBe("3:30:00");

    const over = getContestClock(running, start + 301 * 60_000);

    expect(over.phase).toBe("finished");
    expect(over.timeUp).toBe(true);
    expect(over.remainingMs).toBe(0);
  });

  test("an ended contest freezes at its end time", () => {
    const ended = contest({
      startedAt: "2026-11-01T10:00:00.000Z",
      endedAt: "2026-11-01T11:00:00.000Z",
    });
    const clock = getContestClock(ended, start + 200 * 60_000);

    expect(clock.phase).toBe("finished");
    expect(clock.timeUp).toBe(false);
    expect(formatClock(clock.elapsedMs)).toBe("1:00:00");
  });

  test("clock and duration formatting", () => {
    expect(formatClock(0)).toBe("0:00:00");
    expect(formatClock(999)).toBe("0:00:01");
    expect(formatClock(5 * 3600_000)).toBe("5:00:00");
    expect(formatClock(-5)).toBe("0:00:00");
    expect(formatDuration(300)).toBe("5 h");
    expect(formatDuration(45)).toBe("45 min");
    expect(formatDuration(150)).toBe("2 h 30 min");
  });

  test("a contest length can be anything from a minute to thirty days", () => {
    expect(parseDuration("5", "0")).toEqual({ ok: true, minutes: 300 });
    expect(parseDuration("", "20")).toEqual({ ok: true, minutes: 20 });
    expect(parseDuration("2", "")).toEqual({ ok: true, minutes: 120 });
    expect(parseDuration("0", "90")).toEqual({ ok: true, minutes: 90 });
    expect(parseDuration("72", "0")).toEqual({ ok: true, minutes: 4320 });
    expect(parseDuration("720", "0")).toEqual({ ok: true, minutes: 43200 });
    expect(parseDuration("720", "1").ok).toBe(false);
    expect(parseDuration("0", "0").ok).toBe(false);
    expect(parseDuration("", "").ok).toBe(false);
    expect(parseDuration("1.5", "0").ok).toBe(false);
    expect(parseDuration("-1", "30").ok).toBe(false);
    expect(parseDuration("abc", "0").ok).toBe(false);
  });

  test("long contests show hours past 24 on the clock", () => {
    const long = contest({ durationMinutes: 72 * 60, startedAt: "2026-11-01T10:00:00.000Z" });
    const clock = getContestClock(long, start + 60_000);

    expect(clock.phase).toBe("running");
    expect(formatClock(clock.remainingMs)).toBe("71:59:00");
    expect(formatDuration(72 * 60)).toBe("72 h");
  });
});

describe("clock alerts", () => {
  const start = Date.parse("2026-11-01T10:00:00.000Z");
  const minute = 60_000;
  const running = (durationMinutes = 300) =>
    contest({ durationMinutes, startedAt: "2026-11-01T10:00:00.000Z" });
  /** Run the check at each time (minutes after the start); collect the alerts. */
  function watch(steps: Array<{ at: number; contest: ContestState }>) {
    let memory: ClockAlertMemory = null;
    const alerts: number[] = [];

    for (const step of steps) {
      const decision = clockAlertDecision(
        step.contest,
        start + step.at * minute,
        CLOCK_ALERT_MINUTES,
        memory
      );

      memory = decision.memory;
      if (decision.alert !== null) alerts.push(decision.alert);
    }

    return alerts;
  }

  test("a threshold counts when the time left passes it", () => {
    expect(crossedThresholds(15 * minute + 1, 15 * minute, [60, 15, 5])).toBe(15);
    expect(crossedThresholds(15 * minute + 1000, 15 * minute - 1000, [60, 15, 5])).toBe(15);
    expect(crossedThresholds(15 * minute, 15 * minute - 1000, [60, 15, 5])).toBe(null);
    expect(crossedThresholds(20 * minute, 16 * minute, [60, 15, 5])).toBe(null);
    expect(crossedThresholds(1000, 0, [5, 0])).toBe(0);
    expect(crossedThresholds(0, 0, [5, 0])).toBe(null);
    expect(crossedThresholds(16 * minute, 14 * minute, [])).toBe(null);
  });

  test("several thresholds passed in one tick report only the smallest", () => {
    // The laptop slept from 70 minutes left to 3 minutes left.
    expect(crossedThresholds(70 * minute, 3 * minute, [60, 15, 5, 1, 0])).toBe(5);
    expect(crossedThresholds(70 * minute, 0, [60, 15, 5, 1, 0])).toBe(0);
    expect(watch([{ at: 230, contest: running() }, { at: 297, contest: running() }])).toEqual([5]);
  });

  test("each alert comes once, as the clock runs down to time up", () => {
    const steps = [];

    for (let at = 235; at <= 302; at += 0.5) steps.push({ at, contest: running() });

    expect(watch(steps)).toEqual([60, 15, 5, 1, 0]);
  });

  test("joining late or reloading does not announce what already passed", () => {
    // First seen with 10 minutes left: nothing about 60 or 15 minutes, but
    // the next threshold still comes when it is reached.
    expect(watch([{ at: 290, contest: running() }, { at: 290.5, contest: running() }])).toEqual([]);
    expect(
      watch([
        { at: 290, contest: running() },
        { at: 295.5, contest: running() },
      ])
    ).toEqual([5]);
  });

  test("a changed length starts afresh instead of replaying alerts", () => {
    // 20 minutes left, then the length is cut so only 3 remain: no 15 or 5.
    expect(
      watch([
        { at: 280, contest: running(300) },
        { at: 280.5, contest: running(283) },
        { at: 281, contest: running(283) },
      ])
    ).toEqual([]);
    // Lengthened past an alert already given: it comes again when reached.
    expect(
      watch([
        { at: 284, contest: running(300) },
        { at: 286, contest: running(300) },
        { at: 286.5, contest: running(320) },
        { at: 305.5, contest: running(320) },
      ])
    ).toEqual([15, 15]);
  });

  test("a reset re-arms the alerts for the next contest", () => {
    const again = contest({ durationMinutes: 300, startedAt: "2026-11-01T15:30:00.000Z" });

    expect(
      watch([
        { at: 299, contest: running() },
        { at: 300.5, contest: running() },
        { at: 301, contest: contest() },
        { at: 330, contest: again },
        { at: 330 + 300.5, contest: again },
      ])
    ).toEqual([0, 0]);
  });

  test("a contest ended by hand, or not started, has nothing to announce", () => {
    const ended = contest({
      startedAt: "2026-11-01T10:00:00.000Z",
      endedAt: "2026-11-01T14:50:00.000Z",
    });

    expect(watch([{ at: 280, contest: running() }, { at: 296, contest: ended }])).toEqual([]);
    expect(watch([{ at: 0, contest: contest() }, { at: 400, contest: contest() }])).toEqual([]);
    expect(clockAlertDecision(null, start, CLOCK_ALERT_MINUTES, null)).toEqual({
      alert: null,
      memory: null,
    });
  });

  test("a clock correction that adds time back does not repeat an alert", () => {
    expect(
      watch([
        { at: 284, contest: running() },
        { at: 285.1, contest: running() },
        { at: 284.9, contest: running() },
        { at: 285.2, contest: running() },
      ])
    ).toEqual([15]);
  });

  test("alerts are worded for people", () => {
    expect(describeClockAlert(60)).toBe("1 hour left in the contest.");
    expect(describeClockAlert(120)).toBe("2 hours left in the contest.");
    expect(describeClockAlert(15)).toBe("15 minutes left in the contest.");
    expect(describeClockAlert(1)).toBe("1 minute left in the contest.");
    expect(describeClockAlert(0)).toBe("Time is up. The contest is over.");
    expect(roomTitle("ABCDEF")).toBe("ABC-DEF · ICPC Live");
    expect(roomTitle("room-12ab34cd")).toBe("room-12ab34cd · ICPC Live");
  });

  test("the notification choice is remembered, and blocked storage means no", () => {
    const data = new Map<string, string>();
    const storage = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => void data.set(key, value),
    };
    const broken = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };

    expect(createClockNotifyPref(storage).get()).toBe(false);
    createClockNotifyPref(storage).set(true);
    expect(createClockNotifyPref(storage).get()).toBe(true);
    expect([...data.keys()]).toEqual(["icpc.clockNotify"]);
    createClockNotifyPref(storage).set(false);
    expect(createClockNotifyPref(storage).get()).toBe(false);
    expect(createClockNotifyPref(broken).get()).toBe(false);
    expect(() => createClockNotifyPref(broken).set(true)).not.toThrow();
    expect(createClockNotifyPref(null).get()).toBe(false);
  });
});

describe("session store", () => {
  function memoryStorage() {
    const data = new Map<string, string>();

    return {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => void data.set(key, value),
      removeItem: (key: string) => void data.delete(key),
    };
  }

  test("tokens are shared across tabs, the seat in use is per tab", () => {
    const local = memoryStorage();
    const tabOne = createSessionStore(local, memoryStorage());
    const tabTwo = createSessionStore(local, memoryStorage());

    tabOne.saveToken("ABCDEF", "Alice", "t-alice");
    tabOne.setTabUser("ABCDEF", "Alice");
    tabOne.setLastName("Alice");

    expect(tabTwo.getToken("ABCDEF", "Alice")).toBe("t-alice");
    expect(tabTwo.getToken("ABCDEF", "Bob")).toBe(undefined);
    expect(tabTwo.getToken("OTHER1", "Alice")).toBe(undefined);
    expect(tabTwo.getTabUser("ABCDEF")).toBe("");
    expect(tabOne.getTabUser("ABCDEF")).toBe("Alice");
    expect(tabTwo.getLastName()).toBe("Alice");

    tabOne.forgetToken("ABCDEF", "Alice");
    tabOne.clearTabUser("ABCDEF");
    expect(tabTwo.getToken("ABCDEF", "Alice")).toBe(undefined);
    expect(tabOne.getTabUser("ABCDEF")).toBe("");
  });

  test("blocked storage degrades to no saved session instead of throwing", () => {
    const broken = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    const store = createSessionStore(broken, broken);

    expect(store.getToken("ABCDEF", "Alice")).toBe(undefined);
    expect(() => store.saveToken("ABCDEF", "Alice", "t")).not.toThrow();
    expect(store.getTabUser("ABCDEF")).toBe("");
    expect(store.getLastName()).toBe("");
  });
});

describe("editor settings", () => {
  function memoryStorage(initial: Record<string, string> = {}) {
    const data = new Map(Object.entries(initial));

    return {
      data,
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => void data.set(key, value),
    };
  }

  test("nothing stored gives the defaults", () => {
    expect(DEFAULT_EDITOR_PREFS).toEqual({
      fontSize: 14,
      tabSize: 4,
      wordWrap: false,
      vimKeys: false,
    });
    expect(createEditorPrefsStore(memoryStorage()).load()).toEqual(DEFAULT_EDITOR_PREFS);
    expect(createEditorPrefsStore(null).load()).toEqual(DEFAULT_EDITOR_PREFS);
  });

  test("settings are saved under an icpc key and read back", () => {
    const storage = memoryStorage();
    const prefs = { fontSize: 18, tabSize: 2, wordWrap: true, vimKeys: true };

    expect(createEditorPrefsStore(storage).save(prefs)).toEqual(prefs);
    expect([...storage.data.keys()]).toEqual(["icpc.editorPrefs"]);
    expect(createEditorPrefsStore(storage).load()).toEqual(prefs);
  });

  test("bad stored values fall back to the default, field by field", () => {
    const load = (stored: string) =>
      createEditorPrefsStore(memoryStorage({ "icpc.editorPrefs": stored })).load();

    expect(load("not json")).toEqual(DEFAULT_EDITOR_PREFS);
    expect(load("null")).toEqual(DEFAULT_EDITOR_PREFS);
    expect(load("[18, 2]")).toEqual(DEFAULT_EDITOR_PREFS);
    expect(load('"big"')).toEqual(DEFAULT_EDITOR_PREFS);
    expect(load('{"fontSize": 18, "tabSize": 3, "wordWrap": "yes", "vimKeys": true}')).toEqual({
      fontSize: 18,
      tabSize: 4,
      wordWrap: false,
      vimKeys: true,
    });

    for (const fontSize of [9, 33, 14.5, "16", null, Number.NaN]) {
      expect(sanitizeEditorPrefs({ fontSize }).fontSize).toBe(14);
    }

    expect(sanitizeEditorPrefs({ fontSize: 10 }).fontSize).toBe(10);
    expect(sanitizeEditorPrefs({ fontSize: 32 }).fontSize).toBe(32);
    expect(sanitizeEditorPrefs({ tabSize: 8 }).tabSize).toBe(8);
  });

  test("saving cleans the values first", () => {
    const storage = memoryStorage();
    const saved = createEditorPrefsStore(storage).save({
      fontSize: 500,
      tabSize: 4,
      wordWrap: true,
      vimKeys: false,
    });

    expect(saved.fontSize).toBe(14);
    expect(JSON.parse(storage.data.get("icpc.editorPrefs") as string)).toEqual(saved);
  });

  test("blocked storage degrades to the defaults instead of throwing", () => {
    const broken = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    const store = createEditorPrefsStore(broken);
    const prefs = { fontSize: 20, tabSize: 8, wordWrap: true, vimKeys: false };

    expect(store.load()).toEqual(DEFAULT_EDITOR_PREFS);
    // The choice still applies for this visit; it just is not remembered.
    expect(store.save(prefs)).toEqual(prefs);
  });
});

describe("editor language", () => {
  test("paths map to editor languages and runnable types", () => {
    expect(editorLanguageForPath("A/main.cpp")).toBe("cpp");
    expect(editorLanguageForPath("a.py")).toBe("python");
    expect(editorLanguageForPath("Main.java")).toBe("java");
    expect(editorLanguageForPath("a.kt")).toBe("kotlin");
    expect(editorLanguageForPath("input.in")).toBe("plaintext");
    expect(isRunnablePath("A/main.cpp")).toBe(true);
    expect(isRunnablePath("input.in")).toBe(false);
  });

  test("the languages added for Codeforces are coloured and can be run", () => {
    const cases: Array<[string, string]> = [
      ["a.js", "javascript"],
      ["a.pl", "perl"],
      ["a.rb", "ruby"],
      ["a.php", "php"],
      ["a.pike", "c"],
      ["a.pas", "pascal"],
      ["unit.pp", "pascal"],
      ["src/main.rs", "rust"],
      ["a.go", "go"],
    ];

    for (const [path, language] of cases) {
      expect(editorLanguageForPath(path)).toBe(language);
    }

    for (const path of ["a.js", "a.pl", "a.rb", "a.php", "a.pike", "a.pas", "a.rs", "a.go"]) {
      expect(isRunnablePath(path)).toBe(true);
    }

    // As on the server: Free Pascal's .pp units and other endings are not run.
    for (const path of ["unit.pp", "a.ts", "a.JS", "dir.go/README"]) {
      expect(isRunnablePath(path)).toBe(false);
    }

    // The server's order for gen.*, brute.* and interactor.*: the old languages first.
    expect(PROGRAM_EXTENSIONS.slice(0, 5)).toEqual(["cpp", "c", "py", "java", "kt"]);
    expect(PROGRAM_EXTENSIONS).toHaveLength(13);
  });
});

describe("activity log", () => {
  const event = (overrides: Partial<ControlEvent>): ControlEvent => ({
    id: "e1",
    type: "approved",
    createdAt: "2026-11-01T10:00:00.000Z",
    actor: "Alice",
    targetUserName: "Bob",
    previousController: "Alice",
    nextController: "Bob",
    ...overrides,
  });

  test("control given with or without a request reads the same", () => {
    expect(formatEvent(event({ type: "approved" }))).toBe("Alice gave control to Bob");
    expect(formatEvent(event({ type: "handed_over" }))).toBe("Alice gave control to Bob");
  });

  test("a kind of event from a newer server still gets a line", () => {
    const future = event({ type: "made_up" as ControlEvent["type"] });

    expect(formatEvent(future)).toBe("Bob has control");
    expect(formatEvent({ ...future, nextController: null })).toBe("Control changed");
  });

  test("control that passed from an idle controller says so", () => {
    expect(formatEvent(event({ type: "idle_transferred", actor: "system" }))).toBe(
      "Control moved to Bob (Alice was idle)"
    );
  });
});

describe("idle hand-over countdown", () => {
  const countdownMessage = (requester: string | null, deadline: string | null) =>
    ({ type: "control_countdown", requester, deadline }) as const;

  test("a countdown message starts, moves and clears the countdown", () => {
    const started = applyServerMessage(
      initialRoomClientState,
      countdownMessage("Bob", "2026-11-01T10:00:42.000Z"),
      0,
      editContext()
    );

    expect(started.countdown).toEqual({
      requester: "Bob",
      deadlineMs: Date.parse("2026-11-01T10:00:42.000Z"),
    });

    const cleared = applyServerMessage(started, countdownMessage(null, null), 0, editContext());

    expect(cleared.countdown).toBe(null);
    expect(
      applyServerMessage(started, countdownMessage("Bob", "soon"), 0, editContext()).countdown
    ).toBe(null);
  });

  test("a new connection forgets the countdown until the server repeats it", () => {
    const started = applyServerMessage(
      initialRoomClientState,
      countdownMessage("Bob", "2026-11-01T10:00:42.000Z"),
      0,
      editContext()
    );
    const session = {
      type: "session",
      roomId: "ABCDEF",
      userName: "Bob",
      sessionToken: "t",
    } as const;

    expect(applyServerMessage(started, session, 0, editContext()).countdown).toBe(null);
  });

  test("time left reads as minutes and seconds, rounded up", () => {
    expect(formatCountdown(42_000)).toBe("0:42");
    expect(formatCountdown(41_001)).toBe("0:42");
    expect(formatCountdown(60_000)).toBe("1:00");
    expect(formatCountdown(605_000)).toBe("10:05");
    expect(formatCountdown(-3000)).toBe("0:00");
  });
});

describe("server features before joining", () => {
  const replying = (body: unknown, ok = true) =>
    vi.fn(async () => ({ ok, json: async () => body }) as unknown as Response);

  test("GET /health says whether coach seats exist; anything unclear means no", async () => {
    try {
      vi.stubGlobal("fetch", replying({ message: "running", caps: ["handoff", "roles", 3] }));
      expect(await fetchServerCaps()).toEqual(["handoff", "roles"]);

      // A server from before the list, an error, or no connection at all.
      vi.stubGlobal("fetch", replying({ message: "running" }));
      expect(await fetchServerCaps()).toEqual([]);
      vi.stubGlobal("fetch", replying({ caps: ["roles"] }, false));
      expect(await fetchServerCaps()).toEqual([]);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          throw new Error("offline");
        })
      );
      expect(await fetchServerCaps()).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("capability handshake", () => {
  test("reads the server's feature list defensively", () => {
    expect(readServerCaps(undefined)).toEqual([]);
    expect(readServerCaps("tests")).toEqual([]);
    expect(readServerCaps(["tests", 3, null, "stop"])).toEqual(["tests", "stop"]);
  });

  test("introduces itself as the web app", () => {
    expect(WEB_CLIENT.app).toBe("web");
    expect(typeof WEB_CLIENT.version).toBe("string");
  });

  test("announces live output and interactive problems", () => {
    expect(CLIENT_CAPABILITIES).toEqual(expect.arrayContaining(["live_output", "interactive"]));
  });

  test("announces run settings", () => {
    expect(CLIENT_CAPABILITIES).toContain("run_config");
  });

  test("announces sample tests, stopping and stress testing", () => {
    expect(CLIENT_CAPABILITIES).toEqual(expect.arrayContaining(["tests", "stop", "stress"]));
  });

  test("asks for run summaries instead of full run records", () => {
    expect(CLIENT_CAPABILITIES).toContain("runs");
  });
});

// --- run history: summaries in room updates, details fetched on demand ---------

function runRecord(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: "run-1",
    runner: "Alice",
    filePath: "A/main.cpp",
    language: "cpp",
    startedAt: "2026-11-21T10:00:00.000Z",
    finishedAt: "2026-11-21T10:00:01.000Z",
    output: "[Finished by Alice]\nExit code: 0\n\nstdout:\nsum=42\n",
    stdout: "sum=42\n",
    stderr: "",
    exitCode: 0,
    timedOut: false,
    stdinMode: "console",
    stdinContent: "20 22\n",
    ...overrides,
  };
}

function runSummary(overrides: Partial<RunSummary> = {}): RunSummary {
  return {
    id: "run-1",
    runner: "Alice",
    filePath: "A/main.cpp",
    language: "cpp",
    startedAt: "2026-11-21T10:00:00.000Z",
    finishedAt: "2026-11-21T10:00:01.000Z",
    exitCode: 0,
    timedOut: false,
    stdinMode: "console",
    status: "ok",
    ...overrides,
  };
}

describe("run history", () => {
  test("summaries are listed as sent; an older server's records the same way", () => {
    const slim = roomState({ runs: [runSummary({ id: "a" }), runSummary({ id: "b", status: "time_limit" })] });

    expect(listRuns(slim).map((run) => [run.id, run.status])).toEqual([
      ["a", "ok"],
      ["b", "time_limit"],
    ]);
    expect(inlineRunRecord(slim, "a")).toBe(undefined);

    const old = roomState({
      runHistory: [
        runRecord({ id: "x" }),
        runRecord({ id: "y", exitCode: 1, output: "[Compile failed]\n\nerror\n" }),
        runRecord({ id: "z", exitCode: null, timedOut: true }),
        runRecord({ id: "w", exitCode: 0, status: "memory_limit" }),
      ],
    });

    expect(listRuns(old).map((run) => [run.id, run.status])).toEqual([
      ["x", "ok"],
      ["y", "compile_error"],
      ["z", "time_limit"],
      ["w", "memory_limit"],
    ]);
    expect(inlineRunRecord(old, "y")?.stdinContent).toBe("20 22\n");
  });

  test("a run's details are fetched once, kept, and fetched again after a failure", async () => {
    const fetched: string[] = [];
    let offline = true;
    const cache = new RunDetailsCache(async (runId) => {
      fetched.push(runId);
      if (runId === "flaky" && offline) throw new Error("Failed to fetch");
      return runRecord({ id: runId });
    });
    let notified = 0;

    cache.subscribe(() => (notified += 1));

    const first = cache.load("run-1");

    expect(cache.get("run-1")).toEqual({ state: "loading" });
    expect(cache.load("run-1")).toBe(first);
    expect((await first).id).toBe("run-1");
    expect(cache.get("run-1")).toEqual({ state: "ready", record: runRecord() });
    expect((await cache.load("run-1")).id).toBe("run-1");
    expect(fetched).toEqual(["run-1"]);
    expect(notified).toBe(2);

    await expect(cache.load("flaky")).rejects.toThrow("Failed to fetch");
    expect(cache.get("flaky")).toEqual({ state: "failed", error: "Failed to fetch" });

    offline = false;
    expect((await cache.load("flaky")).id).toBe("flaky");
    expect(fetched).toEqual(["run-1", "flaky", "flaky"]);
  });

  test("the cache keeps the runs used most recently", async () => {
    const cache = new RunDetailsCache(async (runId) => runRecord({ id: runId }), 2);

    await cache.load("a");
    await cache.load("b");
    await cache.load("a");
    await cache.load("c");

    expect(cache.get("b")).toBe(undefined);
    expect(cache.get("a")?.state).toBe("ready");
    expect(cache.get("c")?.state).toBe("ready");
  });

  test("the output tab shows the live result, a run picked from history, or the last run", () => {
    const live: RunOutput = { text: "live", status: "ok", runner: "Alice", receivedAt: 5 };
    const nothing = () => undefined;
    const ready = (record: RunRecord) => () => ({ state: "ready" as const, record });

    expect(displayedOutput(live, runSummary(), nothing)).toBe(live);
    expect(displayedOutput(null, undefined, nothing)).toBe(null);

    // Joined after a run: the last run is shown while its output loads, and
    // without a new time, so the Output tab is not brought to the front.
    expect(
      displayedOutput(null, runSummary({ id: "r1", status: "runtime_error", runner: "Bob" }), nothing)
    ).toEqual({
      text: "Loading this run's output…",
      status: "runtime_error",
      runner: "Bob",
      receivedAt: 0,
      runId: "r1",
    });
    expect(displayedOutput(null, runSummary(), ready(runRecord()))?.text).toContain("sum=42");
    expect(displayedOutput(null, runSummary(), ready(runRecord({ output: "" })))?.text).toBe(
      "(No saved output)"
    );
    expect(
      displayedOutput(null, runSummary(), () => ({ state: "failed", error: "Failed to fetch" }))?.text
    ).toBe("Could not load this run's output: Failed to fetch");

    // A picked run keeps the time it was picked at while its text arrives.
    const picked: RunOutput = { text: "", status: "ok", runner: "Alice", receivedAt: 9, runId: "r2" };
    const details = (runId: string) =>
      runId === "r2" ? { state: "ready" as const, record: runRecord({ output: "picked" }) } : undefined;

    expect(displayedOutput(picked, runSummary({ id: "r3" }), details)).toEqual({
      ...picked,
      text: "picked",
    });
  });

  test("room updates keep the summaries; a live result replaces a picked run", () => {
    const state = applyServerMessage(
      initialRoomClientState,
      roomState({ runs: [runSummary()] }),
      0,
      editContext()
    );

    expect(state.room?.runs).toEqual([runSummary()]);
    expect(state.room?.runHistory).toEqual([]);

    const picked = showOutput(state, {
      text: "",
      status: "ok",
      runner: "Alice",
      receivedAt: 1,
      runId: "run-1",
    });
    const next = applyServerMessage(
      picked,
      {
        type: "run_result",
        output: "fresh",
        stdout: "fresh",
        stderr: "",
        exitCode: 0,
        timedOut: false,
        runner: "Bob",
        status: "ok",
      },
      2,
      editContext()
    );

    expect(next.output).toEqual({ text: "fresh", status: "ok", runner: "Bob", receivedAt: 2 });
  });
});

describe("run details over HTTP", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("one run is fetched with the seat's token", async () => {
    const calls: unknown[][] = [];

    vi.stubGlobal("fetch", async (...args: unknown[]) => {
      calls.push(args);
      return new Response(JSON.stringify(runRecord({ id: "run 1/2" })), { status: 200 });
    });

    expect((await fetchRunDetails("ABCDEF", "seat-token", "run 1/2")).id).toBe("run 1/2");
    expect(calls).toEqual([
      ["/rooms/ABCDEF/runs/run%201%2F2", { headers: { Authorization: "Bearer seat-token" } }],
    ]);
  });

  test("refusals and unreadable answers become readable errors", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ type: "error", message: "You are not a member of this room" }), {
          status: 403,
        })
    );
    await expect(fetchRunDetails("ABCDEF", "t", "run-1")).rejects.toThrow(
      "You are not a member of this room"
    );

    vi.stubGlobal("fetch", async () => new Response("null", { status: 200 }));
    await expect(fetchRunDetails("ABCDEF", "t", "run-1")).rejects.toThrow(/could not be read/);
  });
});

describe("review", () => {
  function review(overrides: Partial<RoomReview> = {}): RoomReview {
    return {
      generatedAt: "2026-11-21T12:00:00.000Z",
      window: { start: "2026-11-21T10:00:00.000Z", end: "2026-11-21T12:00:00.000Z", contest: true },
      members: [],
      runs: [],
      ...overrides,
    };
  }

  test("moments are placed along the window, kept inside its ends", () => {
    const span = reviewSpan(review());

    expect(span).not.toBe(null);
    expect(axisPercent("2026-11-21T10:00:00.000Z", span!)).toBe(0);
    expect(axisPercent("2026-11-21T10:30:00.000Z", span!)).toBe(25);
    expect(axisPercent("2026-11-21T12:00:00.000Z", span!)).toBe(100);
    expect(axisPercent("2026-11-21T09:00:00.000Z", span!)).toBe(0);
    expect(axisPercent("2026-11-21T13:00:00.000Z", span!)).toBe(100);
    expect(axisPercent("not a time", span!)).toBe(0);
    expect(reviewSpan(review({ window: null }))).toBe(null);
    // A window of no length still has a usable axis.
    const instant = reviewSpan(
      review({ window: { start: "2026-11-21T10:00:00.000Z", end: "2026-11-21T10:00:00.000Z", contest: false } })
    );

    expect(instant!.end - instant!.start).toBe(1);
  });

  test("keyboard time reads in hours, minutes or seconds", () => {
    expect(formatSpan(0)).toBe("0 s");
    expect(formatSpan(40_000)).toBe("40 s");
    expect(formatSpan(12 * 60_000)).toBe("12 min");
    expect(formatSpan(125 * 60_000)).toBe("2 h 5 min");
    expect(formatSpan(5 * 3_600_000)).toBe("5 h 0 min");
  });

  test("runs get one lane per file, in the order the files were first run", () => {
    const lanes = runLanes([
      runSummary({ id: "1", filePath: "B/main.py" }),
      runSummary({ id: "2", filePath: "A/main.cpp" }),
      runSummary({ id: "3", filePath: "B/main.py" }),
    ]);

    expect(lanes.map((lane) => [lane.filePath, lane.runs.map((run) => run.id)])).toEqual([
      ["B/main.py", ["1", "3"]],
      ["A/main.cpp", ["2"]],
    ]);
  });

  test("verdicts are grouped for colour", () => {
    expect(verdictGroup("ok")).toBe("ok");
    expect(verdictGroup("compile_error")).toBe("compile");
    expect(verdictGroup("time_limit")).toBe("time");
    expect(verdictGroup("runtime_error")).toBe("error");
    expect(verdictGroup("memory_limit")).toBe("error");
    expect(verdictGroup("rejected")).toBe("other");
  });
});

describe("review over HTTP", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("the review is fetched with the seat's token; refusals are explained", async () => {
    const calls: unknown[][] = [];
    const body: RoomReview = { generatedAt: "", window: null, members: [], runs: [] };

    vi.stubGlobal("fetch", async (...args: unknown[]) => {
      calls.push(args);
      return new Response(JSON.stringify(body), { status: 200 });
    });

    expect(await fetchReview("ABCDEF", "seat-token")).toEqual(body);
    expect(calls).toEqual([["/rooms/ABCDEF/review", { headers: { Authorization: "Bearer seat-token" } }]]);

    vi.stubGlobal(
      "fetch",
      async () => new Response(JSON.stringify({ message: "You are not a member of this room" }), { status: 403 })
    );
    await expect(fetchReview("ABCDEF", "t")).rejects.toThrow("You are not a member of this room");

    vi.stubGlobal("fetch", async () => new Response("{}", { status: 200 }));
    await expect(fetchReview("ABCDEF", "t")).rejects.toThrow(/could not be read/);
  });
});
