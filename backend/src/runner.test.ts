import assert from "assert/strict";
import { createDefaultRoom, updateFileContent } from "./roomActions";
import { spawnSync } from "child_process";
import test from "node:test";
import { findRunDetails } from "./runDetails";
import { runCodeInRoom } from "./runner";
import { runTestsInRoom } from "./runTests";
import { prepareStressRun } from "./stressTest";
import type { FileItem, Room, RunResultMessage, TestCaseResultMessage } from "./types";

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

test("a second run of unchanged C++ reuses the compiled program", { skip: !commandExists("g++") }, async () => {
  const room = createRoom(
    [
      {
        path: "main.cpp",
        content: "#include <bits/stdc++.h>\nint main() { long long a, b; std::cin >> a >> b; std::cout << a + b << '\\n'; }\n",
      },
    ],
    "main.cpp",
    { consoleInput: "2 5\n" }
  );

  const first = await runRoom(room);

  room.consoleInput = "10 20\n";
  const second = await runRoom(room);

  assertSuccessfulRun(first.result);
  assertSuccessfulRun(second.result);
  assert.equal(first.result.compileCached, false);
  assert.equal(second.result.compileCached, true);
  assert.equal(second.result.stdout.trim(), "30");
  assert.match(second.result.output, /\[Compile skipped: code unchanged since the last build\]/);
  assert.equal(room.runHistory[1].compileCached, true);
});

test("editing an included header compiles again", { skip: !commandExists("g++") }, async () => {
  const room = createRoom(
    [
      {
        path: "A/main.cpp",
        content: '#include <cstdio>\n#include "x.h"\nint main() { std::printf("%d\\n", VALUE); }\n',
      },
      { path: "A/x.h", content: "#define VALUE 1\n" },
    ],
    "A/main.cpp"
  );

  const before = await runRoom(room);
  const header = room.files.find((file) => file.path === "A/x.h");

  assert.ok(header);
  header.content = "#define VALUE 2\n";

  const after = await runRoom(room);
  const again = await runRoom(room);

  assert.equal(before.result.stdout.trim(), "1", before.result.output);
  assert.equal(after.result.stdout.trim(), "2", after.result.output);
  assert.equal(after.result.compileCached, false);
  assert.equal(again.result.compileCached, true);
  assert.equal(again.result.stdout.trim(), "2");
});

test("sample tests run a real compiled solution: one passes, one fails", { skip: !commandExists("g++") }, async () => {
  const room = createRoom(
    [
      {
        path: "A/sol.cpp",
        content:
          "#include <iostream>\nint main() { long long a, b; std::cin >> a >> b; std::cout << a + b << '\\n'; }\n",
      },
      { path: "A/1.in", content: "2 5\n" },
      { path: "A/1.ans", content: "7\n" },
      { path: "A/2.in", content: "10 20\n" },
      { path: "A/2.ans", content: "31\n" },
    ],
    "A/sol.cpp"
  );
  const cases: TestCaseResultMessage[] = [];
  const result = await runTestsInRoom(room, "Alice", { onCase: (message) => cases.push(message) });

  assert.equal(result.status, "ok", result.output);
  assert.match(result.output, /\[Tests by Alice: 1 of 2 passed\]/);
  assert.deepEqual(
    cases.map((message) => [message.case.name, message.case.verdict, message.case.stdout]),
    [
      ["1", "accepted", "7\n"],
      ["2", "wrong_answer", "30\n"],
    ]
  );
  assert.deepEqual(cases[1].case.firstDifference, {
    kind: "different",
    line: 1,
    expectedLine: 1,
    expected: "31",
    actual: "30",
  });
  assert.equal(room.testRun?.state, "finished");
  assert.equal(room.runHistory[0].summary, "1/2 passed");
});

/** Prints n, then n random numbers, from the seed given as its first argument. */
const randomListGenerator = `import random, sys
random.seed(int(sys.argv[1]))
n = random.randint(1, 5)
print(n)
print(*[random.randint(1, 10) for _ in range(n)])
`;

const maximumBruteForce = "input()\nprint(max(map(int, input().split())))\n";

test("a stress test with real Python programs finds where the solution goes wrong", { skip: !hasPython() }, async () => {
  const room = createRoom(
    [
      { path: "S/gen.py", content: randomListGenerator },
      { path: "S/brute.py", content: maximumBruteForce },
      // Wrong when the largest number comes only first.
      { path: "S/sol.py", content: "input()\na = list(map(int, input().split()))\nprint(max(a[1:] or a))\n" },
    ],
    "S/sol.py"
  );
  const prepared = prepareStressRun(room, "Alice", { seed: 1, budgetMs: 20_000 });

  assert.ok(prepared.ok, prepared.ok ? "" : prepared.reason);

  const result = await prepared.start();
  const run = room.stressRun;

  assert.equal(run?.outcome, "difference", result.output);
  assert.equal(result.status, "ok");
  assert.deepEqual(run?.savedPaths, ["S/stress.in", "S/stress.ans", "S/stress.out"]);

  // The saved input really is one the two disagree on.
  const input = room.files.find((file) => file.path === "S/stress.in")?.content || "";
  const numbers = input.split("\n")[1].split(" ").map(Number);

  assert.equal(room.files.find((file) => file.path === "S/stress.ans")?.content.trim(), String(Math.max(...numbers)));
  assert.notEqual(room.files.find((file) => file.path === "S/stress.out")?.content.trim(), String(Math.max(...numbers)));

  // stress.in with stress.ans is now a sample test: it fails until the solution is fixed.
  const before = await runTestsInRoom(room, "Alice");

  assert.match(before.output, /0 of 1 passed/, before.output);

  const solution = room.files.find((file) => file.path === "S/sol.py");

  assert.ok(solution);
  solution.content = maximumBruteForce;

  const after = await runTestsInRoom(room, "Alice");

  assert.match(after.output, /1 of 1 passed/, after.output);
});

test("a correct solution survives its time budget; how many iterations a second", { skip: !hasPython() }, async (t) => {
  const room = createRoom(
    [
      { path: "gen.py", content: randomListGenerator },
      { path: "brute.py", content: maximumBruteForce },
      { path: "sol.py", content: "input()\nprint(max(map(int, input().split())))\n" },
    ],
    "sol.py"
  );
  const prepared = prepareStressRun(room, "Alice", { budgetMs: 2000 });

  assert.ok(prepared.ok);

  const result = await prepared.start();
  const run = room.stressRun;

  assert.equal(run?.outcome, "no_difference", result.output);
  assert.ok((run?.iterations ?? 0) > 0);
  t.diagnostic(
    `Python generator, brute force and solution, without a sandbox: ${run?.iterations} iterations in ${run?.elapsedMs} ms (${(
      ((run?.iterations ?? 0) * 1000) /
      (run?.elapsedMs || 1)
    ).toFixed(1)} per second)`
  );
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
