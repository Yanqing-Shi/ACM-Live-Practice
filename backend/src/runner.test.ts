import assert from "assert/strict";
import { createDefaultRoom, updateFileContent } from "./roomActions";
import { spawnSync } from "child_process";
import test from "node:test";
import { findRunDetails } from "./runDetails";
import { runCodeInRoom } from "./runner";
import type { FileItem, Room, RunResultMessage } from "./types";

function commandExists(command: string): boolean {
  const lookupCommand = process.platform === "win32" ? "where.exe" : "which";
  const result = spawnSync(lookupCommand, [command], {
    stdio: "ignore",
  });

  return result.status === 0;
}

function hasPython(): boolean {
  return commandExists(process.platform === "win32" ? "python" : "python3");
}

function createRoom(
  files: FileItem[],
  activeFilePath: string,
  options: Partial<Pick<Room, "consoleInput" | "stdinMode">> = {}
): Room {
  return {
    ...createDefaultRoom(),
    clients: [],
    currentController: "Alice",
    controlRequests: [],
    files,
    folders: [],
    activeFilePath,
    consoleInput: options.consoleInput ?? "",
    stdinMode: options.stdinMode ?? "console",
    runHistory: [],
    controlTimeline: [],
  };
}

async function runRoom(room: Room): Promise<{
  result: RunResultMessage;
  progress: RunResultMessage[];
}> {
  const progress: RunResultMessage[] = [];
  const result = await runCodeInRoom(room, "Alice", (message) => {
    progress.push(message);
  });

  return { result, progress };
}

/** The room's latest run: its summary, and the details kept with it. */
function lastRun(room: Room) {
  const summary = room.runHistory[room.runHistory.length - 1];

  return { summary, details: findRunDetails("runner-test", room, summary.id) };
}

function assertSuccessfulRun(result: RunResultMessage): void {
  assert.equal(result.timedOut, false, result.output);
  assert.equal(result.exitCode, 0, result.output);
}

test("runs C++ with console stdin", { skip: !commandExists("g++") }, async () => {
  const room = createRoom(
    [
      {
        path: "main.cpp",
        content: `
#include <bits/stdc++.h>
using namespace std;

int main() {
  int a, b;
  cin >> a >> b;
  cout << a + b << "\\n";
}
`,
      },
    ],
    "main.cpp",
    {
      consoleInput: "2 5\n",
    }
  );

  const { result, progress } = await runRoom(room);

  assert.equal(progress.length, 1);
  assertSuccessfulRun(result);
  assert.match(result.stdout, /7/);
  assert.equal(room.runHistory.length, 1);

  const { summary, details } = lastRun(room);

  assert.equal(summary.runner, "Alice");
  assert.equal(summary.filePath, "main.cpp");
  assert.equal(summary.language, "cpp");
  assert.equal(summary.stdinMode, "console");
  assert.equal(summary.status, "ok");
  assert.equal(details?.stdinContent, "2 5\n");
  assert.match(details?.output ?? "", /stdout:\n7/);
});

test("runs Python with console stdin", { skip: !hasPython() }, async () => {
  const room = createRoom(
    [
      {
        path: "main.py",
        content: "a, b = map(int, input().split())\nprint(a * b)\n",
      },
    ],
    "main.py",
    {
      consoleInput: "3 4\n",
    }
  );

  const { result } = await runRoom(room);

  assertSuccessfulRun(result);
  assert.match(result.stdout, /12/);
});

test("runs Java Main.java", { skip: !commandExists("javac") }, async () => {
  const room = createRoom(
    [
      {
        path: "Main.java",
        content: `
import java.util.*;

class Main {
  public static void main(String[] args) {
    Scanner sc = new Scanner(System.in);
    System.out.println(sc.nextInt() - sc.nextInt());
  }
}
`,
      },
    ],
    "Main.java",
    {
      consoleInput: "10 6\n",
    }
  );

  const { result } = await runRoom(room);

  assertSuccessfulRun(result);
  assert.match(result.stdout, /4/);
});

test(
  "runs Java class Main from a non-Main file",
  { skip: !commandExists("javac") },
  async () => {
    const room = createRoom(
      [
        {
          path: "solution.java",
          content: `
class Main {
  public static void main(String[] args) {
    System.out.println("java-fallback-main");
  }
}
`,
        },
      ],
      "solution.java"
    );

    const { result } = await runRoom(room);

    assertSuccessfulRun(result);
    assert.match(result.stdout, /java-fallback-main/);
  }
);

test("runs Kotlin", { skip: !commandExists("kotlinc") }, async () => {
  const room = createRoom(
    [
      {
        path: "main.kt",
        content: `
fun main() {
  val values = readLine()!!.split(" ").map { it.toInt() }
  println(values[0] + values[1])
}
`,
      },
    ],
    "main.kt",
    {
      consoleInput: "8 9\n",
    }
  );

  const { result } = await runRoom(room);

  assertSuccessfulRun(result);
  assert.match(result.stdout, /17/);
});

test("uses input.in next to the active file", { skip: !commandExists("g++") }, async () => {
  const room = createRoom(
    [
      {
        path: "A/main.cpp",
        content: `
#include <bits/stdc++.h>
using namespace std;

int main() {
  int x;
  cin >> x;
  cout << x * x << "\\n";
}
`,
      },
      {
        path: "A/input.in",
        content: "11\n",
      },
      {
        path: "input.in",
        content: "2\n",
      },
    ],
    "A/main.cpp",
    {
      stdinMode: "file",
    }
  );

  const { result } = await runRoom(room);

  assertSuccessfulRun(result);
  assert.match(result.stdout, /121/);
  assert.equal(lastRun(room).summary.stdinMode, "file");
  assert.equal(lastRun(room).details?.stdinContent, "11\n");
});

test("compile failures store stdin snapshots", { skip: !commandExists("g++") }, async () => {
  const room = createRoom(
    [
      {
        path: "main.cpp",
        content: "int main( { return 0; }\n",
      },
    ],
    "main.cpp",
    {
      consoleInput: "compile stdin\n",
      stdinMode: "console",
    }
  );

  const { result } = await runRoom(room);

  assert.notEqual(result.exitCode, 0);
  assert.equal(room.runHistory.length, 1);
  assert.equal(lastRun(room).summary.stdinMode, "console");
  assert.equal(lastRun(room).summary.status, "compile_error");
  assert.equal(lastRun(room).details?.stdinContent, "compile stdin\n");
  assert.match(lastRun(room).details?.output ?? "", /\[Compile failed\]/);
});

test("each run keeps the file it ran, as it was when it started", { skip: !hasPython() }, async () => {
  const room = createRoom([{ path: "A/main.py", content: "print('first')\n" }], "A/main.py");

  assertSuccessfulRun((await runRoom(room)).result);
  updateFileContent(room, "A/main.py", "print('second')\n");
  assertSuccessfulRun((await runRoom(room)).result);

  const [first, second] = room.runHistory.map((run) =>
    findRunDetails("runner-test", room, run.id)
  );

  assert.deepEqual(first?.source, { path: "A/main.py", content: "print('first')\n" });
  assert.deepEqual(second?.source, { path: "A/main.py", content: "print('second')\n" });
  assert.match(second?.output ?? "", /second/);
  // The summaries in the room carry neither output nor source.
  assert.equal(JSON.stringify(room.runHistory).includes("print("), false);
});
