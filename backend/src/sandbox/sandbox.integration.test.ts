import assert from "assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import test from "node:test";
import { createDefaultRoom } from "../roomActions";
import { runCodeInRoom } from "../runner";
import { prepareTestRun } from "../runTests";
import { prepareStressRun } from "../stressTest";
import type { FileItem, Room, RunResultMessage } from "../types";
import type { Executor } from "./executor";
import { createExecutorFromEnv } from "./index";
import { compileCommand, CPP_PROFILE, findPrecompiledHeader } from "./languages";
import { loadRunnerLimits } from "./limits";
import { createRunQueue } from "./runQueue";

// These tests run hostile programs against the real sandbox. They only make
// sense inside the deployment container, where nsjail and a delegated cgroup
// exist, started through its entrypoint like the server (`run`, not `exec`):
//
//   docker compose -f deploy/compose.yaml run --rm app \
//     node --test dist/sandbox/sandbox.integration.test.js
//
// The CI `sandbox` job runs them that way. Everywhere else (development
// machines, the other CI jobs) they are skipped.
const enabled = process.env.RUNNER_MODE === "nsjail";
const options = { skip: !enabled, timeout: 120_000 };

const limits = loadRunnerLimits({
  ...process.env,
  RUN_TIME_LIMIT_MS: "2000",
  RUN_MEMORY_LIMIT_MB: "128",
  RUN_OUTPUT_LIMIT_BYTES: "65536",
});
const executor = enabled ? createExecutorFromEnv() : null;
const queue = createRunQueue(limits);
const secretMarker = "ICPC-SECRET-THAT-MUST-NOT-LEAK";

function room(files: FileItem[], activeFilePath: string, consoleInput = ""): Room {
  return {
    ...createDefaultRoom(),
    currentController: "tester",
    files,
    activeFilePath,
    consoleInput,
  };
}

async function run(target: Room): Promise<RunResultMessage> {
  assert.ok(executor);

  return runCodeInRoom(target, "tester", () => {}, { executor, limits, queue });
}

const c = (body: string) => `#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <sys/types.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <sched.h>
#include <dirent.h>
int main(void) {
${body}
  return 0;
}
`;

async function runC(body: string, extraFiles: FileItem[] = []): Promise<RunResultMessage> {
  return run(room([{ path: "main.c", content: c(body) }, ...extraFiles], "main.c"));
}

test("sandbox: a normal C++ program runs and reports usage", options, async () => {
  const result = await run(
    room(
      [
        {
          path: "A/main.cpp",
          content:
            "#include <bits/stdc++.h>\nint main(){ long long a,b; std::cin>>a>>b; std::cout<<a+b<<'\\n'; }\n",
        },
      ],
      "A/main.cpp",
      "20 22\n"
    )
  );

  assert.equal(result.status, "ok", result.output);
  assert.equal(result.stdout.trim(), "42");
  assert.equal(typeof result.cpuTimeMs, "number");
  assert.equal(typeof result.memoryKb, "number");
});

test("sandbox: Python and Java run", options, async () => {
  const python = await run(room([{ path: "a.py", content: "print(sum(map(int, input().split())))\n" }], "a.py", "1 2 3\n"));

  assert.equal(python.status, "ok", python.output);
  assert.equal(python.stdout.trim(), "6");

  const java = await run(
    room(
      [
        {
          path: "Main.java",
          content:
            'public class Main { public static void main(String[] a) { System.out.println("java-ok"); } }\n',
        },
      ],
      "Main.java"
    )
  );

  assert.equal(java.status, "ok", java.output);
  assert.match(java.stdout, /java-ok/);
});

test("sandbox: JavaScript, Perl, Ruby, PHP, Pike, Free Pascal, Rust and Go run", options, async () => {
  // Each adds the two numbers of its input. The compiled ones compile in a
  // read-only workspace, and Go against the image's precompiled library.
  const programs: Array<[string, string]> = [
    ["a.js", 'const [a, b] = readline().split(" ").map(Number);\nprint(a + b);\n'],
    ["b.js", 'const [a, b] = require("fs").readFileSync(0, "utf8").split(" ").map(Number);\nconsole.log(a + b);\n'],
    ["a.pl", 'my ($a, $b) = split " ", <STDIN>;\nprint $a + $b, "\\n";\n'],
    ["a.rb", "a, b = gets.split.map(&:to_i)\nputs a + b\n"],
    ["a.php", '<?php\n[$a, $b] = array_map("intval", explode(" ", trim(fgets(STDIN))));\necho $a + $b, "\\n";\n'],
    [
      "a.pike",
      'int main() {\n  array(int) v = (array(int)) (Stdio.stdin->gets() / " ");\n  write("%d\\n", v[0] + v[1]);\n  return 0;\n}\n',
    ],
    ["a.pas", "program a;\nvar x, y: longint;\nbegin\n  readln(x, y);\n  writeln(x + y);\nend.\n"],
    [
      "a.rs",
      'use std::io::Read;\nfn main() {\n    let mut s = String::new();\n    std::io::stdin().read_to_string(&mut s).unwrap();\n    let v: Vec<i64> = s.split_whitespace().map(|x| x.parse().unwrap()).collect();\n    println!("{}", v[0] + v[1]);\n}\n',
    ],
    [
      "a.go",
      'package main\n\nimport (\n\t"bufio"\n\t"fmt"\n\t"os"\n)\n\nfunc main() {\n\tvar a, b int\n\tfmt.Fscan(bufio.NewReader(os.Stdin), &a, &b)\n\tfmt.Println(a + b)\n}\n',
    ],
  ];

  for (const [path, content] of programs) {
    const result = await run(room([{ path, content }], path, "20 22\n"));

    assert.equal(result.status, "ok", `${path}: ${result.output}`);
    assert.equal(result.stdout.trim(), "42", path);
  }
});

test("sandbox: Rust and Go builds are kept, and run again without compiling", options, async () => {
  for (const [path, content] of [
    ["k.rs", 'fn main() { println!("kept-rust"); }\n'],
    ["k.go", 'package main\n\nimport "fmt"\n\nfunc main() { fmt.Println("kept-go") }\n'],
  ]) {
    const target = room([{ path, content }], path);
    const first = await run(target);
    const second = await run(target);

    assert.equal(first.status, "ok", first.output);
    assert.equal(second.compileCached, true, path);
    assert.match(second.stdout, /kept-/);
  }
});

test("sandbox: a fork bomb is contained and leaves nothing behind", options, async () => {
  const bomb = runC("  while (1) fork();");
  // Another room must still be served while the bomb is running.
  const neighbour = await run(room([{ path: "a.py", content: "print('alive')\n" }], "a.py"));

  assert.equal(neighbour.status, "ok", neighbour.output);

  const result = await bomb;

  assert.equal(result.status, "time_limit", result.output);

  const cgroupRoot = process.env.RUNNER_CGROUP_ROOT || "/sys/fs/cgroup/svc/runs";

  assert.deepEqual(
    fs.readdirSync(cgroupRoot).filter((name) => name.startsWith("run-")),
    [],
    "per-run cgroups are removed"
  );
});

test("sandbox: a stopped fork bomb and a stopped sleep end within a second and leave nothing behind", options, async () => {
  assert.ok(executor);

  const sandbox = executor;
  const cgroupRoot = process.env.RUNNER_CGROUP_ROOT || "/sys/fs/cgroup/svc/runs";

  for (const body of ["  while (1) fork();", "  sleep(100);"]) {
    const stop = new AbortController();
    let started: () => void = () => {};
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    // Tells when the program itself, not its compile, is running.
    const watched: Executor = {
      mode: sandbox.mode,
      sandboxed: sandbox.sandboxed,
      paths: (dirs) => sandbox.paths(dirs),
      exec: (request) => {
        if (request.step === "run") started();
        return sandbox.exec(request);
      },
    };
    const pending = runCodeInRoom(
      room([{ path: "main.c", content: c(body) }], "main.c"),
      "tester",
      () => {},
      { executor: watched, limits, queue },
      stop.signal
    );

    await running;
    // Long enough for the bomb to fill its process limit.
    await new Promise((resolve) => setTimeout(resolve, 500));

    const stoppedAt = Date.now();

    stop.abort({ stoppedBy: "tester" });

    const result = await pending;
    const took = Date.now() - stoppedAt;

    assert.equal(result.stopped, true, result.output);
    assert.equal(result.status, "runtime_error", result.output);
    assert.match(result.output, /^\[Stopped by tester\]/);
    assert.ok(took < 1000, `${body.trim()}: stopped after ${took} ms`);
    assert.deepEqual(
      fs.readdirSync(cgroupRoot).filter((name) => name.startsWith("run-")),
      [],
      "per-run cgroups are removed"
    );
  }
});

test("sandbox: stress test iterations per second (benchmark)", options, async (t) => {
  assert.ok(executor);

  // Each iteration starts three jails: generator, brute force, solution.
  const sumOfList = "#include <stdio.h>\nint main(void) { int n, x; long s = 0; scanf(\"%d\", &n); while (n-- > 0 && scanf(\"%d\", &x) == 1) s += x; printf(\"%ld\\n\", s); return 0; }\n";
  const sets: Array<[string, FileItem[], string]> = [
    [
      "C",
      [
        {
          path: "gen.c",
          content:
            "#include <stdio.h>\n#include <stdlib.h>\nint main(int argc, char **argv) { srand(atoi(argv[1])); int n = rand() % 10 + 1; printf(\"%d\\n\", n); for (int i = 0; i < n; i++) printf(\"%d \", rand() % 100); puts(\"\"); return 0; }\n",
        },
        { path: "brute.c", content: sumOfList },
        { path: "sol.c", content: sumOfList },
      ],
      "sol.c",
    ],
    [
      "Python",
      [
        {
          path: "gen.py",
          content:
            "import random, sys\nrandom.seed(int(sys.argv[1]))\nn = random.randint(1, 10)\nprint(n)\nprint(*[random.randint(0, 99) for _ in range(n)])\n",
        },
        { path: "brute.py", content: "input()\nprint(sum(map(int, input().split())))\n" },
        { path: "sol.py", content: "input()\nprint(sum(map(int, input().split())))\n" },
      ],
      "sol.py",
    ],
  ];

  for (const [language, files, solution] of sets) {
    const target = room(files, solution);
    const prepared = prepareStressRun(target, "tester", { seed: 1, budgetMs: 5000 }, { executor, limits, queue });

    assert.ok(prepared.ok, prepared.ok ? "" : prepared.reason);

    const result = await prepared.start();
    const run = target.stressRun;

    assert.equal(run?.outcome, "no_difference", result.output);
    assert.ok((run?.iterations ?? 0) > 0, result.output);
    t.diagnostic(
      `${language} in the sandbox: ${run?.iterations} iterations in ${run?.elapsedMs} ms (${(
        ((run?.iterations ?? 0) * 1000) /
        (run?.elapsedMs || 1)
      ).toFixed(1)} per second)`
    );
  }
});

test("sandbox: an interactive pair talks across two jails; a missing flush and Stop are reported", options, async () => {
  assert.ok(executor);

  // The interactor reads the secret from /box/<test>.in inside its own jail.
  const interactor = {
    path: "G/interactor.cpp",
    content: `#include <cstdio>
int main(int argc, char **argv) {
  FILE *in = fopen(argv[1], "r");
  int secret = 500;
  if (in && fscanf(in, "%d", &secret) != 1) secret = 500;
  for (int turn = 0; turn < 20; turn++) {
    int guess;
    if (scanf("%d", &guess) != 1) { fprintf(stderr, "no guess\\n"); return 1; }
    if (guess == secret) { puts("correct"); fflush(stdout); return 0; }
    puts(guess < secret ? "higher" : "lower");
    fflush(stdout);
  }
  fprintf(stderr, "too many guesses\\n");
  return 1;
}
`,
  };
  const solution = (flush: boolean) => ({
    path: "G/sol.py",
    content: `import sys
low, high = 1, 1000
while True:
    guess = (low + high) // 2
    print(guess${flush ? ", flush=True" : ""})
    reply = sys.stdin.readline().strip()
    if reply == "correct":
        break
    if reply == "higher":
        low = guess + 1
    else:
        high = guess - 1
`,
  });
  const files = (flush: boolean): FileItem[] => [
    solution(flush),
    interactor,
    { path: "G/1.in", content: "37\n" },
    { path: "G/2.in", content: "999\n" },
  ];

  const good = room(files(true), "G/sol.py");
  const prepared = prepareTestRun(good, "tester", { executor, limits, queue }, "G/sol.py", { interactive: true });

  assert.ok(prepared.ok, prepared.ok ? "" : prepared.reason);

  const result = await prepared.start();

  assert.deepEqual(
    good.testRun?.cases.map((testCase) => testCase.verdict),
    ["accepted", "accepted"],
    result.output
  );
  assert.deepEqual(good.testRun?.cases[0].transcript?.slice(-1), [{ from: "interactor", text: "correct" }]);

  // Without flush, both jails wait until the solution's timer ends it.
  const stuck = room(files(false), "G/sol.py");
  const stuckRun = prepareTestRun(stuck, "tester", { executor, limits, queue }, "G/sol.py", { interactive: true });

  assert.ok(stuckRun.ok);
  await stuckRun.start();
  assert.equal(stuck.testRun?.cases[0].verdict, "time_limit");
  assert.match(stuck.testRun?.cases[0].message || "", /missing flush/);

  // Stop half a second in ends both jails at once and leaves no cgroup.
  const stopped = room(files(false), "G/sol.py");
  const stoppedRun = prepareTestRun(stopped, "tester", { executor, limits, queue }, "G/sol.py", { interactive: true });
  const stop = new AbortController();

  assert.ok(stoppedRun.ok);
  setTimeout(() => stop.abort({ stoppedBy: "tester" }), 500);

  const startedAt = Date.now();
  const stoppedResult = await stoppedRun.start({ signal: stop.signal });

  assert.equal(stoppedResult.stopped, true, stoppedResult.output);
  assert.ok(Date.now() - startedAt < 2000, `stopped after ${Date.now() - startedAt} ms`);

  const cgroupRoot = process.env.RUNNER_CGROUP_ROOT || "/sys/fs/cgroup/svc/runs";

  assert.deepEqual(
    fs.readdirSync(cgroupRoot).filter((name) => name.startsWith("run-")),
    [],
    "per-run cgroups are removed"
  );
});

test("sandbox: memory above the limit is a memory-limit verdict", options, async () => {
  const result = await runC(
    "  size_t n = 1024UL * 1024 * 1024;\n  char *p = malloc(n);\n  if (!p) return 3;\n  memset(p, 1, n);\n  printf(\"%d\\n\", p[n - 1]);"
  );

  assert.equal(result.status, "memory_limit", result.output);
});

test("sandbox: endless output is cut off", options, async () => {
  const result = await runC("  while (1) puts(\"yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy\");");

  assert.equal(result.status, "output_limit", result.output);
  assert.equal(result.outputTruncated, true);
  assert.equal(result.stdout.length <= 65536, true);
});

test("sandbox: a busy loop and a long sleep both hit the time limit", options, async () => {
  const spin = await runC("  volatile unsigned long x = 0;\n  while (1) x++;");
  const sleep = await runC("  sleep(100);");

  assert.equal(spin.status, "time_limit", spin.output);
  assert.equal(sleep.status, "time_limit", sleep.output);
});

test("sandbox: there is no network", options, async () => {
  const result = await runC(
    "  int s = socket(AF_INET, SOCK_STREAM, 0);\n  if (s < 0) { puts(\"no-socket\"); return 0; }\n  struct sockaddr_in a; memset(&a, 0, sizeof a);\n  a.sin_family = AF_INET; a.sin_port = htons(80);\n  inet_pton(AF_INET, \"1.1.1.1\", &a.sin_addr);\n  puts(connect(s, (struct sockaddr*)&a, sizeof a) == 0 ? \"CONNECTED\" : \"no-route\");"
  );

  assert.doesNotMatch(result.stdout, /CONNECTED/, result.output);
});

test("sandbox: the server's files and environment are invisible", options, async () => {
  const dataDir = process.env.ICPC_DATA_DIR || path.resolve(process.cwd(), "data");
  const secretFile = path.join(dataDir, "rooms", "SECRET-TEST.json");

  fs.mkdirSync(path.dirname(secretFile), { recursive: true });
  fs.writeFileSync(secretFile, secretMarker);
  process.env.ICPC_TEST_SECRET = secretMarker;

  try {
    const result = await runC(
      `  const char *paths[] = {"${secretFile}", "/app/backend/dist/index.js", "/app/sandbox/nsjail.cfg", "/etc/shadow", "/root", "/proc/1/environ"};
  for (int i = 0; i < 6; i++) { FILE *f = fopen(paths[i], "r"); printf("%s:%s\\n", paths[i], f ? "READABLE" : "hidden"); if (f) fclose(f); }
  FILE *e = fopen("/proc/self/environ", "r"); char buf[4096]; size_t n = e ? fread(buf, 1, sizeof buf - 1, e) : 0;
  for (size_t i = 0; i < n; i++) if (buf[i] == 0) buf[i] = ' '; buf[n] = 0; printf("ENV:%s\\n", buf);
  DIR *d = opendir("/"); struct dirent *x; printf("ROOT:"); while (d && (x = readdir(d))) printf("%s ", x->d_name); puts("");`
    );

    assert.equal(result.status, "ok", result.output);
    assert.doesNotMatch(result.stdout, /READABLE/, result.stdout);
    assert.doesNotMatch(result.stdout, new RegExp(secretMarker), result.stdout);
    assert.doesNotMatch(result.stdout, /ROOT:.*\bapp\b/, result.stdout);
    assert.match(result.stdout, /ENV:.*PATH=\/usr\/bin:\/bin/);
  } finally {
    delete process.env.ICPC_TEST_SECRET;
    fs.rmSync(secretFile, { force: true });
  }
});

test("sandbox: a symlink to server data is not copied back into the room", options, async () => {
  const dataDir = process.env.ICPC_DATA_DIR || path.resolve(process.cwd(), "data");
  const secretFile = path.join(dataDir, "rooms", "SECRET-LINK-TEST.json");

  fs.mkdirSync(path.dirname(secretFile), { recursive: true });
  fs.writeFileSync(secretFile, secretMarker);

  try {
    const target = room(
      [
        {
          path: "main.c",
          content: c(
            `  symlink("${secretFile}", "leak.txt");\n  symlink("/proc/self/environ", "env.txt");\n  FILE *f = fopen("real.txt", "w"); fputs("real\\n", f); fclose(f);`
          ),
        },
      ],
      "main.c"
    );
    const result = await run(target);

    assert.equal(result.status, "ok", result.output);
    assert.equal(target.files.find((file) => file.path === "real.txt")?.content, "real\n");
    assert.equal(target.files.some((file) => file.path === "leak.txt"), false);
    assert.equal(target.files.some((file) => file.path === "env.txt"), false);
    assert.equal(JSON.stringify(target.files).includes(secretMarker), false);
  } finally {
    fs.rmSync(secretFile, { force: true });
  }
});

test("sandbox: a huge file write stops at the file-size limit", options, async () => {
  const target = room(
    [
      {
        path: "main.c",
        content: c(
          "  signal(SIGXFSZ, SIG_IGN);\n  FILE *f = fopen(\"big.txt\", \"w\"); char block[65536]; memset(block, 'z', sizeof block);\n  long written = 0; while (fwrite(block, 1, sizeof block, f) == sizeof block && written < 2000000000L) written += sizeof block;\n  printf(\"wrote %ld\\n\", written);"
        ),
      },
    ],
    "main.c"
  );
  const result = await run(target);

  assert.match(result.stdout, /wrote \d+/, result.output);
  assert.equal(Number(/wrote (\d+)/.exec(result.stdout)?.[1]) <= 17 * 1024 * 1024, true);
  assert.equal(target.files.some((file) => file.path === "big.txt"), false, "too large to sync back");
});

test("sandbox: the program cannot overwrite the binary it runs from", options, async () => {
  const result = await runC(
    "  FILE *f = fopen(\"/build/program\", \"w\"); puts(f ? \"WRITABLE\" : \"read-only\");\n  FILE *g = fopen(\"/usr/bin/evil\", \"w\"); puts(g ? \"WRITABLE\" : \"read-only\");"
  );

  assert.doesNotMatch(result.stdout, /WRITABLE/, result.output);
});

test("sandbox: a reused build is still read-only to the program", options, async () => {
  const target = room(
    [{ path: "main.c", content: c('  FILE *f = fopen("/build/program", "w"); puts(f ? "WRITABLE" : "read-only");') }],
    "main.c"
  );
  const first = await run(target);
  const second = await run(target);

  assert.equal(first.compileCached, false, first.output);
  assert.equal(second.compileCached, true, second.output);
  assert.match(second.stdout, /read-only/, second.output);
});

test("sandbox: C++ compiles use the image's precompiled bits/stdc++.h", options, async () => {
  assert.ok(executor);

  const pchDir = findPrecompiledHeader(CPP_PROFILE);

  assert.ok(pchDir, "the image has a precompiled header");

  const job = fs.mkdtempSync(path.join(process.env.RUNNER_WORK_DIR || os.tmpdir(), "pch-check-"));
  const workspaceDir = path.join(job, "ws");
  const buildDir = path.join(job, "build");

  fs.mkdirSync(workspaceDir);
  fs.mkdirSync(buildDir);
  fs.writeFileSync(path.join(workspaceDir, "main.cpp"), "#include <bits/stdc++.h>\nint main() {}\n");

  try {
    const command = compileCommand({
      language: "cpp",
      sourcePath: "/box/main.cpp",
      buildDir: "/build",
      join: path.posix.join,
      sandboxed: true,
      platform: "linux",
      runMemoryMb: limits.run.memoryMb,
      pchDir,
    });

    assert.ok(command);

    // -H lists the headers read; "!" marks a precompiled one that was used.
    const result = await executor.exec({
      step: "compile",
      argv: [...command.argv, "-H"],
      cwd: "/box",
      limits: limits.compile,
      workspaceDir,
      buildDir,
      logDir: job,
    });

    assert.equal(result.verdict, "ok", result.systemError || result.stderr);
    assert.ok(
      result.stderr.split("\n").includes(`! ${pchDir}/bits/stdc++.h.gch`),
      result.stderr.slice(0, 2000)
    );
  } finally {
    fs.rmSync(job, { recursive: true, force: true });
  }
});

test("sandbox: C++20 and C++23 code compiles when the room chooses those standards", options, async () => {
  const cpp20 = room(
    [
      {
        path: "main.cpp",
        content:
          "#include <bits/stdc++.h>\nconsteval int answer() { return 42; }\nint main() { std::vector<int> v{3, 1, 2}; std::ranges::sort(v); std::cout << answer() << ' ' << v[0] << '\\n'; }\n",
      },
    ],
    "main.cpp"
  );

  cpp20.runConfig.cppStandard = "20";

  const twenty = await run(cpp20);

  assert.equal(twenty.status, "ok", twenty.output);
  assert.equal(twenty.stdout.trim(), "42 1");
  assert.equal(twenty.profile, "C++20, release");

  const cpp23 = room(
    [
      {
        path: "main.cpp",
        content:
          '#include <bits/stdc++.h>\nstatic_assert(__cplusplus > 202002L, "needs C++23");\nint main() { std::size_t n = 5uz; std::cout << n * 2 << \'\\n\'; }\n',
      },
    ],
    "main.cpp"
  );

  cpp23.runConfig.cppStandard = "23";

  const twentyThree = await run(cpp23);

  assert.equal(twentyThree.status, "ok", twentyThree.output);
  assert.equal(twentyThree.stdout.trim(), "10");
});

test("sandbox: a room set to PyPy runs Python with it", options, async () => {
  const target = room(
    [{ path: "a.py", content: "import sys\nprint(sys.implementation.name, sum(map(int, input().split())))\n" }],
    "a.py",
    "1 2 3\n"
  );

  target.runConfig.pythonImpl = "pypy";

  const result = await run(target);

  assert.equal(result.status, "ok", result.output);
  assert.equal(result.stdout.trim(), "pypy 6");
  assert.equal(result.profile, "PyPy");
});

/** A C++ program built in debug mode, with the sanitizers. */
function debugRoom(body: string, consoleInput: string): Room {
  const target = room(
    [{ path: "main.cpp", content: `#include <bits/stdc++.h>\nint main() {\n${body}\n}\n` }],
    "main.cpp",
    consoleInput
  );

  target.runConfig.buildMode = "debug";
  return target;
}

test("sandbox: a debug build stops a heap overflow with a sanitizer report", options, async () => {
  // The index comes from the input, so the compiler cannot see the overflow.
  const result = await run(
    debugRoom(
      "  int n; std::cin >> n;\n  int *p = (int *)malloc(n * sizeof(int));\n  volatile int i = n;\n  p[i] = 1;\n  std::printf(\"%d\\n\", p[0]);\n  free(p);",
      "4\n"
    )
  );

  assert.equal(result.status, "runtime_error", result.output);
  assert.equal(result.profile, "C++17, debug");
  assert.match(result.stderr, /AddressSanitizer|runtime error/, result.output);
});

test("sandbox: a debug build stops a signed overflow with a sanitizer report", options, async () => {
  const result = await run(
    debugRoom("  int x; std::cin >> x;\n  int y = x + 1;\n  std::printf(\"%d\\n\", y);", "2147483647\n")
  );

  assert.equal(result.status, "runtime_error", result.output);
  assert.match(result.stderr, /runtime error: signed integer overflow/, result.output);
});

test("sandbox: a clean program built in debug mode exits normally", options, async () => {
  const result = await run(
    debugRoom(
      "  std::vector<long long> v(1000);\n  std::iota(v.begin(), v.end(), 1);\n  long long n; std::cin >> n;\n  std::cout << std::accumulate(v.begin(), v.begin() + n, 0LL) << '\\n';",
      "1000\n"
    )
  );

  assert.equal(result.status, "ok", result.output);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.trim(), "500500");
});

test("sandbox: namespace and tracing syscalls are refused", options, async () => {
  const result = await runC(
    "  printf(\"unshare:%s\\n\", unshare(CLONE_NEWUSER) == 0 ? \"ALLOWED\" : \"refused\");\n  FILE *f = fopen(\"/proc/self/status\", \"r\"); char line[256];\n  while (f && fgets(line, sizeof line, f)) if (!strncmp(line, \"NoNewPrivs\", 10) || !strncmp(line, \"Seccomp:\", 8) || !strncmp(line, \"CapEff\", 6)) fputs(line, stdout);"
  );

  assert.equal(result.status, "ok", result.output);
  assert.match(result.stdout, /unshare:refused/);
  assert.match(result.stdout, /NoNewPrivs:\s+1/);
  assert.match(result.stdout, /Seccomp:\s+2/);
  assert.match(result.stdout, /CapEff:\s+0+\s/);
});

test("sandbox: a compile bomb fails as a compile error", options, async () => {
  const result = await run(
    room([{ path: "main.c", content: '#include "/dev/zero"\nint main(void){return 0;}\n' }], "main.c")
  );

  assert.equal(result.status, "compile_error", result.output);
});

test("sandbox: unread stdin does not break the server", options, async () => {
  const result = await run(
    room([{ path: "a.py", content: "print('done')\n" }], "a.py", "z".repeat(200_000))
  );

  assert.equal(result.status, "ok", result.output);
});
