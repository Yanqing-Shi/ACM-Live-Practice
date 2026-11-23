import assert from "assert/strict";
import test from "node:test";
import {
  generateRoomCode,
  isValidRoomId,
  normalizeRoomCode,
  parseClientMessage,
  ROOM_CODE_ALPHABET,
  roomIdCandidates,
} from "./validation";
import { isValidWorkspacePath } from "./workspace";

test("generated team codes are six unambiguous characters and valid room ids", () => {
  for (let index = 0; index < 200; index++) {
    const code = generateRoomCode();

    assert.equal(code.length, 6);
    assert.equal(isValidRoomId(code), true);
    assert.equal(/[01OIL]/.test(code), false);
    for (const char of code) {
      assert.equal(ROOM_CODE_ALPHABET.includes(char), true);
    }
  }
});

test("typed team codes are normalized", () => {
  assert.equal(normalizeRoomCode("abc-def"), "ABCDEF");
  assert.equal(normalizeRoomCode("  Abc Def "), "ABCDEF");
  assert.equal(normalizeRoomCode("ABCDE"), null);
  assert.equal(normalizeRoomCode("ABCDE0"), null);
});

test("room id candidates try the exact legacy id before the team code", () => {
  assert.deepEqual(roomIdCandidates("abc-def"), ["abc-def", "ABCDEF"]);
  assert.deepEqual(roomIdCandidates("ABCDEF"), ["ABCDEF"]);
  assert.deepEqual(roomIdCandidates("room-12ab34cd"), ["room-12ab34cd"]);
  assert.deepEqual(roomIdCandidates("abc def"), ["ABCDEF"]);
  assert.deepEqual(roomIdCandidates("../etc"), []);
});

test("client messages with wrong field types are rejected", () => {
  const bad: unknown[] = [
    null,
    "join_room",
    [],
    {},
    { type: "nope" },
    { type: "join_room", roomId: 5, userName: "A" },
    { type: "join_room", roomId: "ABCDEF", userName: "A", sessionToken: 1 },
    { type: "join_room", roomId: "ABCDEF", userName: "A", role: "judge" },
    { type: "join_room", roomId: "ABCDEF", userName: "A", role: 1 },
    { type: "update_file", content: 5 },
    { type: "update_file", path: 5, content: "" },
    { type: "create_file", path: "a".repeat(5000) },
    { type: "create_file", path: "a.txt", activate: "false" },
    { type: "create_file", path: "a.txt", activate: 0 },
    { type: "rename_item", itemType: "symlink", oldPath: "a", newPath: "b" },
    { type: "delete_item", itemType: "file" },
    { type: "update_stdin_mode", stdinMode: "socket" },
    { type: "approve_control" },
    { type: "give_control", targetUserName: 5 },
    { type: "set_room_lock" },
    { type: "set_room_lock", locked: "true" },
    { type: "problem_update", label: "A", patch: { status: "solved" } },
    { type: "contest_configure" },
    { type: "contest_configure", durationMinutes: "300" },
    { type: "run_code", activeFileContent: {} },
    { type: "update_cursor", path: "a.cpp" },
    { type: "update_cursor", path: "a.cpp", selections: [{ anchor: { line: 0, ch: 0 } }] },
    {
      type: "update_cursor",
      path: "a.cpp",
      selections: [{ anchor: { line: 0, ch: 0 }, head: { line: 1.5, ch: 0 } }],
    },
    {
      type: "update_cursor",
      path: "a.cpp",
      selections: Array.from({ length: 9 }, () => ({
        anchor: { line: 0, ch: 0 },
        head: { line: 0, ch: 0 },
      })),
    },
    { type: "point", path: "a.cpp", startLine: -1, endLine: 0 },
    { type: "point", path: "a.cpp", startLine: 0 },
    { type: "restore_run_file" },
    { type: "restore_run_file", runId: "" },
    { type: "restore_run_file", runId: "run-1", asCopy: "yes" },
    { type: "run_tests", activeFilePath: 3 },
    { type: "run_tests", activeFilePath: "a".repeat(5000) },
    { type: "run_interactive", activeFilePath: ["A/sol.py"] },
    { type: "stress_start", generatorPath: 7 },
    { type: "stress_start", seed: "42" },
    { type: "stress_start", seed: 1.5 },
    { type: "stress_start", budgetMs: 0 },
    { type: "stress_start", budgetMs: Number.POSITIVE_INFINITY },
  ];

  for (const message of bad) {
    assert.equal(parseClientMessage(message).ok, false, JSON.stringify(message));
  }
});

test("well-formed client messages are accepted", () => {
  const good: unknown[] = [
    { type: "join_room", roomId: "ABCDEF", userName: "A" },
    { type: "join_room", roomId: "ABCDEF", userName: "A", sessionToken: "t" },
    { type: "join_room", roomId: "ABCDEF", userName: "A", role: "coach" },
    { type: "leave_room" },
    { type: "update_file", content: "x" },
    { type: "update_file", path: "a.cpp", content: "x" },
    { type: "create_file", path: "A/main.cpp", content: "int main(){}" },
    { type: "create_file", path: "A/1.in", content: "1 2", activate: false },
    { type: "create_file", path: "A/2.in", activate: true },
    { type: "run_code" },
    { type: "give_control", targetUserName: "Bob" },
    { type: "set_room_lock", locked: true },
    { type: "set_room_lock", locked: false },
    { type: "run_tests" },
    { type: "run_tests", activeFilePath: "A/sol.py" },
    { type: "run_interactive" },
    { type: "run_interactive", activeFilePath: "A/sol.py" },
    { type: "stop_run" },
    { type: "stress_start" },
    { type: "stress_start", solutionPath: "A/sol.cpp", generatorPath: "A/gen.py", brutePath: "A/b.py", seed: -3, budgetMs: 5000 },
    { type: "contest_start" },
    { type: "contest_configure", durationMinutes: 150 },
    { type: "update_cursor", path: "a.cpp", selections: [] },
    {
      type: "update_cursor",
      path: "a.cpp",
      selections: [{ anchor: { line: 0, ch: 0 }, head: { line: 3, ch: 12 } }],
    },
    { type: "point", path: "a.cpp", startLine: 4, endLine: 2 },
  ];

  for (const message of good) {
    assert.equal(parseClientMessage(message).ok, true, JSON.stringify(message));
  }
});

test("workspace paths reject traversal, control characters and empty parts", () => {
  for (const path of ["a.cpp", "A/main.cpp", "A/tests/1.in"]) {
    assert.equal(isValidWorkspacePath(path), true, path);
  }

  for (const path of [
    "",
    "../x",
    "a/../b",
    "/abs",
    "a\\b",
    "a//b",
    "a/ /b",
    "a\nb",
    "x".repeat(201),
  ]) {
    assert.equal(isValidWorkspacePath(path), false, JSON.stringify(path));
  }
});
