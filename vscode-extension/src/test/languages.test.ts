import assert from "node:assert/strict";
import test from "node:test";
import { isRunnablePath, PROGRAM_EXTENSIONS, RUNNABLE_LANGUAGES } from "../languages";

test("the files the server runs, the languages added for Codeforces included", () => {
  for (const path of ["A/main.cpp", "a.c", "a.py", "Main.java", "a.kt", "a.js", "a.pl", "a.rb", "a.php", "a.pike", "a.pas", "src/main.rs", "a.go"]) {
    assert.equal(isRunnablePath(path), true, path);
  }

  for (const path of ["1.in", "1.ans", "unit.pp", "a.ts", "a.JS", "dir.go/README", "notes.md"]) {
    assert.equal(isRunnablePath(path), false, path);
  }

  // The server's order for gen.*, brute.* and interactor.*: the old languages first.
  assert.deepEqual(PROGRAM_EXTENSIONS.slice(0, 5), ["cpp", "c", "py", "java", "kt"]);
  assert.equal(PROGRAM_EXTENSIONS.length, 13);
  assert.match(RUNNABLE_LANGUAGES, /Rust and Go$/);
});
