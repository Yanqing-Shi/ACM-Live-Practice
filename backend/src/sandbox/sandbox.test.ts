import assert from "assert/strict";
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import test, { after } from "node:test";
import { createDefaultRoom } from "../roomActions";
import { findRunDetails } from "../runDetails";
import { runCodeInRoom } from "../runner";
import type { FileItem, Room, RunConfig, RunResultMessage } from "../types";
import { mergeSyncedFilesIntoRoom, scanWorkspace } from "../workspace";
import { buildProgram, isCFamilyPath, parseDependencyFile, parseRustDependencyFile } from "./build";
import {
  createBuildCache,
  hashContent,
  sweepBuildCacheBase,
  watchedPaths,
  type BuildCache,
  type KeptBuild,
} from "./buildCache";
import { buildPrecompiledHeader, profilesNamed } from "./buildPch";
import { DirectExecutor } from "./directExecutor";
import type { ExecDirs, ExecRequest, ExecResult, Executor } from "./executor";
import { createExecutorFromEnv, isKotlinEnabled, resolveRunnerMode } from "./index";
import { JS_PRELUDE_URL } from "./jsPrelude";
import {
  allCppProfiles,
  compileCommand,
  CPP_PROFILE,
  cppProfile,
  DEFAULT_GO_LIBRARY_DIR,
  DEFAULT_RUN_CONFIG,
  describeProfile,
  findGoLibrary,
  findPrecompiledHeader,
  getLanguageFromPath,
  PROGRAM_EXTENSIONS,
  pchRoot,
  precompileCommand,
  runCommand,
  usesSanitizers,
  type LanguageContext,
} from "./languages";
import {
  clampTimeLimit,
  loadRunnerLimits,
  readContainerMemoryMb,
  runStepLimits,
  type RunnerLimits,
} from "./limits";
import {
  buildNsjailArgs,
  classify,
  NsjailExecutor,
  parseCgroupKeyValues,
  type ClassifyInput,
} from "./nsjailExecutor";
import {
  createRunQueue,
  RunQueueAbortedError,
  RunQueueFullError,
  RunQueueTimeoutError,
} from "./runQueue";
import { findOnPath, SANDBOX_PYPY } from "./toolchain";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "icpc-sandbox-test-"));

after(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

function hasCommand(command: string): boolean {
  const lookup = process.platform === "win32" ? "where.exe" : "which";
  return spawnSync(lookup, [command], { stdio: "ignore" }).status === 0;
}

const python = process.platform === "win32" ? "python" : "python3";
const hasPython = hasCommand(python);
const limits = loadRunnerLimits({});

function roomWith(files: FileItem[], activeFilePath: string, overrides: Partial<Room> = {}): Room {
  return {
    ...createDefaultRoom(),
    currentController: "Alice",
    files,
    activeFilePath,
    ...overrides,
  };
}

// --- limits ---------------------------------------------------------------

test("runner limits have safe defaults and clamp environment values", () => {
  assert.equal(limits.run.cpuMs, 3000);
  assert.equal(limits.run.wallMs, 7000);
  assert.equal(limits.run.memoryMb, 256);
  assert.equal(limits.run.outputBytes, 64 * 1024);
  assert.equal(limits.maxConcurrent, 2);

  const custom = loadRunnerLimits({
    RUN_TIME_LIMIT_MS: "999999",
    RUN_MEMORY_LIMIT_MB: "1",
    RUN_OUTPUT_LIMIT_BYTES: "abc",
    RUN_MAX_CONCURRENT: "0",
  });

  assert.equal(custom.run.cpuMs, 10_000);
  assert.equal(custom.run.memoryMb, 64);
  assert.equal(custom.run.outputBytes, 64 * 1024);
  assert.equal(custom.maxConcurrent, 1);
  assert.equal(custom.kotlinCompile.wallMs >= 40_000, true);
});

// --- executor selection -----------------------------------------------------

test("production refuses the unsandboxed runner unless explicitly allowed", () => {
  assert.equal(resolveRunnerMode({}), "direct");
  assert.equal(resolveRunnerMode({ NODE_ENV: "production" }), "nsjail");
  assert.equal(resolveRunnerMode({ RUNNER_MODE: "nsjail" }), "nsjail");
  assert.throws(
    () => resolveRunnerMode({ NODE_ENV: "production", RUNNER_MODE: "direct" }),
    /refused/
  );
  assert.equal(
    resolveRunnerMode({
      NODE_ENV: "production",
      RUNNER_MODE: "direct",
      RUNNER_ALLOW_UNSANDBOXED: "1",
    }),
    "direct"
  );
  assert.throws(() => resolveRunnerMode({ RUNNER_MODE: "docker" }), /Unknown RUNNER_MODE/);

  const direct = createExecutorFromEnv({});
  assert.equal(direct.mode, "direct");
  assert.equal(direct.sandboxed, false);
  assert.equal(isKotlinEnabled(direct, {}), true);

  const sandboxed = new NsjailExecutor({
    nsjailPath: "/x",
    configPath: "/c",
    seccompPolicyPath: "/s",
    cgroupRoot: "/cg",
  });
  assert.equal(isKotlinEnabled(sandboxed, {}), false);
  assert.equal(isKotlinEnabled(sandboxed, { ENABLE_KOTLIN: "1" }), true);
});

// --- language commands --------------------------------------------------------

function context(overrides: Partial<LanguageContext>): LanguageContext {
  return {
    language: "cpp",
    sourcePath: "/box/A/main.cpp",
    buildDir: "/build",
    join: path.posix.join,
    sandboxed: true,
    platform: "linux",
    runMemoryMb: 256,
    ...overrides,
  };
}

test("sandboxed commands use absolute tools and keep binaries out of the workspace", () => {
  assert.deepEqual(compileCommand(context({}))?.argv, [
    "/usr/bin/g++",
    "/box/A/main.cpp",
    "-std=c++17",
    "-O2",
    "-Wall",
    "-o",
    "/build/program",
    "-MMD",
    "-MF",
    "/build/program.d",
  ]);
  assert.deepEqual(compileCommand(context({ language: "c", sourcePath: "/box/a.c" }))?.argv, [
    "/usr/bin/gcc",
    "/box/a.c",
    "-O2",
    "-Wall",
    "-o",
    "/build/program",
    "-MMD",
    "-MF",
    "/build/program.d",
  ]);
  assert.deepEqual(runCommand(context({}), "").argv, ["/build/program"]);

  assert.equal(compileCommand(context({ language: "python" })), null);
  assert.deepEqual(
    runCommand(context({ language: "python", sourcePath: "/box/a.py" }), "").argv,
    ["/usr/bin/python3", "/box/a.py"]
  );

  const java = context({ language: "java", sourcePath: "/box/Main.java" });
  assert.deepEqual(compileCommand(java)?.argv.slice(-3), ["-d", "/build", "/box/Main.java"]);
  assert.deepEqual(runCommand(java, "Main").argv, [
    "/usr/bin/java",
    "-XX:+UseSerialGC",
    "-Xss64m",
    "-Xmx160m",
    "-cp",
    "/build",
    "Main",
  ]);

  const kotlin = context({ language: "kotlin", sourcePath: "/box/a.kt" });
  assert.equal(compileCommand(kotlin)?.argv[0], "/opt/kotlinc/bin/kotlinc");
  assert.deepEqual(runCommand(kotlin, "").argv.slice(-2), ["-jar", "/build/program.jar"]);
});

test("the languages added for Codeforces run with absolute tools in the jail", () => {
  const interpreted: Array<[LanguageContext["language"], string, string[]]> = [
    ["javascript", "/box/a.js", [process.execPath, "--import", JS_PRELUDE_URL, "/box/a.js"]],
    ["perl", "/box/a.pl", ["/usr/bin/perl", "/box/a.pl"]],
    ["ruby", "/box/a.rb", ["/usr/bin/ruby", "/box/a.rb"]],
    [
      "php",
      "/box/a.php",
      ["/usr/bin/php", "-n", "-d", "memory_limit=-1", "-d", "display_errors=stderr", "/box/a.php"],
    ],
    ["pike", "/box/a.pike", ["/usr/bin/pike", "/box/a.pike"]],
  ];

  for (const [language, sourcePath, argv] of interpreted) {
    const target = context({ language, sourcePath });

    assert.equal(compileCommand(target), null, language);
    assert.deepEqual(runCommand(target, "").argv, argv, language);
  }

  const rust = context({ language: "rust", sourcePath: "/box/A/main.rs" });
  assert.deepEqual(compileCommand(rust)?.argv, [
    "/usr/bin/rustc",
    "--edition=2021",
    "-O",
    "--out-dir",
    "/build",
    "--emit=link=/build/program,dep-info=/build/program.d",
    "/box/A/main.rs",
  ]);
  assert.deepEqual(runCommand(rust, "").argv, ["/build/program"]);

  // Without a library found on this machine, a sandboxed compile still uses the image's path.
  const go = context({ language: "go", sourcePath: "/box/A/main.go", goDir: null });
  const goCompile = compileCommand(go);
  assert.deepEqual(goCompile?.argv.slice(0, 2), ["/bin/sh", "-c"]);
  assert.deepEqual(goCompile?.argv.slice(3), [
    `${DEFAULT_GO_LIBRARY_DIR}/tool/compile`,
    `${DEFAULT_GO_LIBRARY_DIR}/importcfg`,
    "/build/main.a",
    "/box/A/main.go",
    `${DEFAULT_GO_LIBRARY_DIR}/tool/link`,
    "/build/program",
  ]);
  // Paths reach the shell as arguments, never inside its script.
  assert.doesNotMatch(goCompile?.argv[2] ?? "", /\/(box|build|usr)/);
  assert.deepEqual(runCommand(go, "").argv, ["/build/program"]);

  const pascal = context({ language: "pascal", sourcePath: "/box/A/main.pas" });
  const libDir = `/usr/lib/${process.arch === "arm64" ? "aarch64" : "x86_64"}-linux-gnu`;
  assert.deepEqual(compileCommand(pascal)?.argv, [
    "/usr/bin/fpc",
    "-n",
    `-Fu${libDir}/fpc/$fpcversion/units/$fpctarget/*`,
    `-Fl${libDir}`,
    "-O2",
    "-vew",
    "-l-",
    "-FU/build",
    "-o/build/program",
    "/box/A/main.pas",
  ]);
  assert.deepEqual(runCommand(pascal, "").argv, ["/build/program"]);

  assert.deepEqual(
    (["javascript", "perl", "ruby", "php", "pike", "pascal", "rust", "go"] as const).map((language) =>
      describeProfile(language)
    ),
    ["JavaScript", "Perl", "Ruby", "PHP", "Pike", "Free Pascal", "Rust 2021", "Go"]
  );
});

test("on a development machine the added languages use the tools on PATH", () => {
  const host = (overrides: Partial<LanguageContext>) =>
    context({ sandboxed: false, buildDir: "/tmp/b", ...overrides });

  assert.equal(compileCommand(host({ language: "rust", sourcePath: "/tmp/w/a.rs" }))?.argv[0], "rustc");
  assert.deepEqual(compileCommand(host({ language: "go", sourcePath: "/tmp/w/a.go" })), {
    argv: ["go", "build", "-o", "/tmp/b/program", "/tmp/w/a.go"],
    env: { GOTOOLCHAIN: "local" },
  });
  // A precompiled library (ICPC_GO_DIR) is used where there is one.
  assert.deepEqual(
    compileCommand(host({ language: "go", sourcePath: "/tmp/w/a.go", goDir: "/opt/go-lib" }))?.argv.slice(3, 5),
    ["/opt/go-lib/tool/compile", "/opt/go-lib/importcfg"]
  );
  assert.deepEqual(compileCommand(host({ language: "pascal", sourcePath: "/tmp/w/a.pas" }))?.argv, [
    "fpc",
    "-O2",
    "-vew",
    "-l-",
    "-FU/tmp/b",
    "-o/tmp/b/program",
    "/tmp/w/a.pas",
  ]);

  for (const [language, tool] of [
    ["perl", "perl"],
    ["ruby", "ruby"],
    ["php", "php"],
    ["pike", "pike"],
    ["javascript", process.execPath],
  ] as const) {
    assert.equal(runCommand(host({ language, sourcePath: "/tmp/w/x" }), "").argv[0], tool, language);
  }
});

test("a file's ending decides its language, as in the clients", () => {
  const cases: Array<[string, string | null]> = [
    ["A/main.cpp", "cpp"],
    ["a.c", "c"],
    ["a.py", "python"],
    ["Main.java", "java"],
    ["a.kt", "kotlin"],
    ["B/sol.js", "javascript"],
    ["a.pl", "perl"],
    ["a.rb", "ruby"],
    ["a.php", "php"],
    ["a.pike", "pike"],
    ["a.pas", "pascal"],
    ["src/main.rs", "rust"],
    ["a.go", "go"],
    [".cpp", "cpp"],
    ["a.ts", null],
    ["a.pp", null],
    ["a.JS", null],
    ["Makefile", null],
    ["dir.go/README", null],
    ["1.in", null],
  ];

  for (const [file, language] of cases) {
    assert.equal(getLanguageFromPath(file), language, file);
  }

  // Helper programs (gen.*, brute.*, interactor.*) keep the old languages first.
  assert.deepEqual(PROGRAM_EXTENSIONS.slice(0, 5), ["cpp", "c", "py", "java", "kt"]);
  assert.equal(PROGRAM_EXTENSIONS.length, 13);
});

test("Go's precompiled library is found by its importcfg", () => {
  const dir = fs.mkdtempSync(path.join(scratch, "go-lib-"));

  assert.equal(findGoLibrary({ ICPC_GO_DIR: dir }), null);
  fs.writeFileSync(path.join(dir, "importcfg"), "packagefile fmt=/x\n");
  assert.equal(findGoLibrary({ ICPC_GO_DIR: dir }), dir);
});

test("a precompiled header is offered to g++ with the compile's own flags", () => {
  const pchDir = "/usr/local/lib/icpc-pch/cpp17-release";

  assert.deepEqual(compileCommand(context({ pchDir }))?.argv, [
    "/usr/bin/g++",
    "/box/A/main.cpp",
    "-std=c++17",
    "-O2",
    "-Wall",
    "-I",
    pchDir,
    "-Winvalid-pch",
    "-o",
    "/build/program",
    "-MMD",
    "-MF",
    "/build/program.d",
  ]);
  // GCC ignores a header built with other flags, so both use one list.
  assert.deepEqual(precompileCommand(CPP_PROFILE, "/h/bits/stdc++.h", "/h/bits/stdc++.h.gch"), [
    "g++",
    ...CPP_PROFILE.flags,
    "-x",
    "c++-header",
    "/h/bits/stdc++.h",
    "-o",
    "/h/bits/stdc++.h.gch",
  ]);
  assert.deepEqual(compileCommand(context({ pchDir }))?.argv.slice(2, 5), [...CPP_PROFILE.flags]);
  // C has no precompiled header.
  assert.equal(
    compileCommand(context({ language: "c", sourcePath: "/box/a.c", pchDir }))?.argv.includes("-I"),
    false
  );
});

test("the precompiled header is looked for under ICPC_PCH_DIR, one folder per profile", () => {
  const dir = fs.mkdtempSync(path.join(scratch, "pch-lookup-"));
  const gch = path.join(dir, "cpp17-release", "bits", "stdc++.h.gch");

  assert.equal(pchRoot({}), "/usr/local/lib/icpc-pch");
  assert.equal(findPrecompiledHeader(CPP_PROFILE, { ICPC_PCH_DIR: dir }), null);

  fs.mkdirSync(path.dirname(gch), { recursive: true });
  fs.writeFileSync(gch, "");

  assert.equal(
    findPrecompiledHeader(CPP_PROFILE, { ICPC_PCH_DIR: dir }),
    path.join(dir, "cpp17-release")
  );
});

/** Run settings: the defaults, with some changed. */
function settings(changes: Partial<RunConfig> = {}): RunConfig {
  return { ...DEFAULT_RUN_CONFIG, ...changes };
}

test("each C++ standard has its own flags, profile name and precompiled header folder", () => {
  for (const cppStandard of ["17", "20", "23"] as const) {
    const config = settings({ cppStandard });

    assert.deepEqual(compileCommand(context({ config }))?.argv.slice(2, 5), [
      `-std=c++${cppStandard}`,
      "-O2",
      "-Wall",
    ]);
    assert.equal(cppProfile(config).name, `cpp${cppStandard}-release`);
    assert.equal(describeProfile("cpp", config), `C++${cppStandard}, release`);
  }

  // The default settings compile exactly as before there were settings.
  assert.deepEqual(cppProfile(), CPP_PROFILE);
  assert.deepEqual(CPP_PROFILE, { name: "cpp17-release", flags: ["-std=c++17", "-O2", "-Wall"] });
  assert.deepEqual(compileCommand(context({}))?.argv, compileCommand(context({ config: settings() }))?.argv);
  assert.deepEqual(
    allCppProfiles().map((profile) => profile.name),
    ["cpp17-release", "cpp20-release", "cpp23-release", "cpp17-debug", "cpp20-debug", "cpp23-debug"]
  );

  // The standard is a C++ setting only.
  const c = compileCommand(
    context({ language: "c", sourcePath: "/box/a.c", config: settings({ cppStandard: "20" }) })
  );

  assert.equal(c?.argv.some((arg) => arg.startsWith("-std=")), false);
  assert.equal(describeProfile("c", settings({ cppStandard: "20" })), "C, release");
  assert.equal(describeProfile("python", settings({ cppStandard: "20" })), "CPython");

  // The image precompiles a header for the default only; others compile without one.
  const dir = fs.mkdtempSync(path.join(scratch, "pch-per-standard-"));
  const header = (name: string) => path.join(dir, name, "bits", "stdc++.h.gch");
  const cpp20 = cppProfile(settings({ cppStandard: "20" }));

  fs.mkdirSync(path.dirname(header("cpp17-release")), { recursive: true });
  fs.writeFileSync(header("cpp17-release"), "");
  assert.equal(findPrecompiledHeader(cpp20, { ICPC_PCH_DIR: dir }), null);

  fs.mkdirSync(path.dirname(header("cpp20-release")), { recursive: true });
  fs.writeFileSync(header("cpp20-release"), "");
  assert.equal(findPrecompiledHeader(cpp20, { ICPC_PCH_DIR: dir }), path.join(dir, "cpp20-release"));

  // Adding one to the image is a matter of naming it to buildPch.
  assert.deepEqual(profilesNamed([]), [CPP_PROFILE]);
  assert.deepEqual(
    profilesNamed(["cpp17-release", "cpp23-release"]).map((profile) => profile.flags[0]),
    ["-std=c++17", "-std=c++23"]
  );
  assert.throws(
    () => profilesNamed(["cpp98-release"]),
    /Unknown profile "cpp98-release"\. Known profiles: cpp17-release, cpp20-release, cpp23-release, cpp17-debug, cpp20-debug, cpp23-debug/
  );
});

test("a debug build compiles with the sanitizers and runs with their settings", () => {
  const debug = settings({ cppStandard: "20", buildMode: "debug" });
  const sanitizers = ["-O1", "-g", "-fsanitize=address,undefined", "-fno-sanitize-recover=all"];

  assert.deepEqual(compileCommand(context({ config: debug }))?.argv.slice(2, 10), [
    "-std=c++20",
    ...sanitizers,
    "-D_GLIBCXX_DEBUG",
    "-Wall",
    "-o",
  ]);
  assert.deepEqual(cppProfile(debug), {
    name: "cpp20-debug",
    flags: ["-std=c++20", ...sanitizers, "-D_GLIBCXX_DEBUG", "-Wall"],
  });
  assert.equal(describeProfile("cpp", debug), "C++20, debug");

  // C gets the sanitizers too, without libstdc++'s checks.
  const c = context({ language: "c", sourcePath: "/box/a.c", config: debug });

  assert.deepEqual(compileCommand(c)?.argv.slice(2, 8), [...sanitizers, "-Wall", "-o"]);
  assert.equal(describeProfile("c", debug), "C, debug");

  // Leak checks need ptrace, which the sandbox denies.
  const expectedEnv = { ASAN_OPTIONS: "detect_leaks=0", UBSAN_OPTIONS: "print_stacktrace=1" };

  assert.deepEqual(runCommand(context({ config: debug }), ""), { argv: ["/build/program"], env: expectedEnv });
  assert.deepEqual(runCommand(c, ""), { argv: ["/build/program"], env: expectedEnv });
  assert.deepEqual(runCommand(context({}), ""), { argv: ["/build/program"] });

  // Other languages have no debug build.
  assert.equal(usesSanitizers("python", debug), false);
  assert.equal(usesSanitizers("java", debug), false);
  assert.deepEqual(
    runCommand(context({ language: "python", sourcePath: "/box/a.py", config: debug }), ""),
    { argv: ["/usr/bin/python3", "/box/a.py"] }
  );
  assert.equal(describeProfile("java", debug), "Java");
});

test("a debug run gets three times the time, up to the maximum, and its own memory", () => {
  const base = loadRunnerLimits({}, null);

  assert.equal(base.debugRunMemoryMb, 768);
  assert.equal(base.maxRunCpuMs, 10_000);
  assert.deepEqual(runStepLimits(base, false), base.run);
  assert.deepEqual(runStepLimits(base, true), {
    ...base.run,
    cpuMs: 9000,
    wallMs: 19_000,
    memoryMb: 768,
  });

  // Never past the maximum, and never less than an ordinary run.
  const slow = loadRunnerLimits({ RUN_TIME_LIMIT_MS: "5000" }, null);

  assert.equal(runStepLimits(slow, true).cpuMs, 10_000);
  assert.equal(runStepLimits(loadRunnerLimits({ RUN_TIME_LIMIT_MS: "10000" }, null), true).cpuMs, 10_000);
  assert.equal(loadRunnerLimits({ RUN_MEMORY_LIMIT_MB: "1024" }, null).debugRunMemoryMb, 1024);

  // Configurable, within bounds.
  assert.equal(loadRunnerLimits({ RUN_DEBUG_MEMORY_LIMIT_MB: "1536" }, null).debugRunMemoryMb, 1536);
  assert.equal(loadRunnerLimits({ RUN_DEBUG_MEMORY_LIMIT_MB: "99999" }, null).debugRunMemoryMb, 4096);

  // Never more than the container can give each of the runs it may hold at once.
  assert.equal(loadRunnerLimits({}, 3072).debugRunMemoryMb, 768);
  assert.equal(loadRunnerLimits({}, 1024).debugRunMemoryMb, 512);
  assert.equal(loadRunnerLimits({ RUN_MAX_CONCURRENT: "4" }, 1024).debugRunMemoryMb, 256);
  assert.equal(loadRunnerLimits({}, 256).debugRunMemoryMb, 256, "still as much as an ordinary run");
});

test("a room's time limit sets each run's, within what the server allows", () => {
  const base = loadRunnerLimits({}, null);

  // RUN_TIME_LIMIT_MAX_MS: 10 s by default, never below the default limit, at most a minute.
  assert.equal(base.maxRunCpuMs, 10_000);
  assert.equal(loadRunnerLimits({ RUN_TIME_LIMIT_MAX_MS: "20000" }, null).maxRunCpuMs, 20_000);
  assert.equal(loadRunnerLimits({ RUN_TIME_LIMIT_MAX_MS: "500" }, null).maxRunCpuMs, 3000);
  assert.equal(loadRunnerLimits({ RUN_TIME_LIMIT_MAX_MS: "999999" }, null).maxRunCpuMs, 60_000);
  assert.equal(
    loadRunnerLimits({ RUN_TIME_LIMIT_MS: "10000", RUN_TIME_LIMIT_MAX_MS: "5000" }, null).maxRunCpuMs,
    10_000
  );

  assert.equal(clampTimeLimit(base), 3000, "the server's default when the room chose none");
  assert.equal(clampTimeLimit(base, 50_000), 10_000);
  assert.equal(clampTimeLimit(base, 200), 1000);

  assert.equal(runStepLimits(base, false), base.run);
  assert.deepEqual(runStepLimits(base, false, 5000), { ...base.run, cpuMs: 5000, wallMs: 11_000 });
  assert.equal(runStepLimits(base, false, 50_000).cpuMs, 10_000);
  // A debug build triples the room's limit, still up to the maximum.
  assert.deepEqual(runStepLimits(base, true, 2000), {
    ...base.run,
    cpuMs: 6000,
    wallMs: 13_000,
    memoryMb: 768,
  });
  assert.equal(runStepLimits(base, true, 5000).cpuMs, 10_000);
});

test("the container's memory limit is read from its cgroup", () => {
  const file = path.join(scratch, "memory.max");

  fs.writeFileSync(file, "3221225472\n");
  assert.equal(readContainerMemoryMb(file), 3072);

  fs.writeFileSync(file, "max\n");
  assert.equal(readContainerMemoryMb(file), null);

  assert.equal(readContainerMemoryMb(path.join(scratch, "no-such-file")), null);
});

test("PyPy runs Python files from its fixed path in the jail, and from PATH outside it", () => {
  const pypy = settings({ pythonImpl: "pypy" });
  const source = { language: "python" as const, sourcePath: "/box/A/a.py" };

  assert.deepEqual(runCommand(context({ ...source, config: pypy }), "").argv, [SANDBOX_PYPY, "/box/A/a.py"]);
  assert.equal(SANDBOX_PYPY, "/usr/bin/pypy3");
  assert.deepEqual(
    runCommand(context({ ...source, config: pypy, sandboxed: false, sourcePath: "/ws/a.py" }), "").argv,
    ["pypy3", "/ws/a.py"]
  );
  // CPython stays the default; other languages ignore the setting.
  assert.deepEqual(runCommand(context(source), "").argv, ["/usr/bin/python3", "/box/A/a.py"]);
  assert.deepEqual(runCommand(context({ config: pypy }), "").argv, ["/build/program"]);
  assert.equal(describeProfile("python", pypy), "PyPy");
  assert.equal(describeProfile("cpp", pypy), "C++17, release");
});

test("a command is found on PATH as a shell would find it", { skip: process.platform === "win32" }, () => {
  const first = fs.mkdtempSync(path.join(scratch, "path-a-"));
  const second = fs.mkdtempSync(path.join(scratch, "path-b-"));

  fs.writeFileSync(path.join(first, "pypy3"), "not executable", { mode: 0o644 });
  fs.writeFileSync(path.join(second, "pypy3"), "#!/bin/sh\n", { mode: 0o755 });
  fs.mkdirSync(path.join(first, "tool"));

  const PATH = [first, second].join(path.delimiter);

  assert.equal(findOnPath("pypy3", { PATH }), path.join(second, "pypy3"));
  assert.equal(findOnPath("tool", { PATH }), null, "a folder is not a command");
  assert.equal(findOnPath("pypy3", { PATH: first }), null);
  assert.equal(findOnPath("pypy3", {}), null);
});

test("direct commands follow the host platform", () => {
  const windows = context({
    sandboxed: false,
    platform: "win32",
    join: path.win32.join,
    sourcePath: "C:\\run\\ws\\main.cpp",
    buildDir: "C:\\run\\build",
  });

  assert.equal(compileCommand(windows)?.argv[0], "g++");
  assert.deepEqual(runCommand(windows, "").argv, ["C:\\run\\build\\program.exe"]);
  assert.deepEqual(
    compileCommand({ ...windows, language: "kotlin" })?.argv.slice(0, 5),
    ["cmd.exe", "/d", "/s", "/c", "kotlinc.bat"]
  );
  assert.equal(runCommand({ ...windows, language: "python" }, "").argv[0], "python");

  const linuxJava = context({ sandboxed: false, language: "java" });
  assert.deepEqual(runCommand(linuxJava, "Main").argv, ["java", "-cp", "/build", "Main"]);
});

// --- nsjail arguments -------------------------------------------------------

const nsjailOptions = {
  nsjailPath: "/usr/local/bin/nsjail",
  configPath: "/app/sandbox/nsjail.cfg",
  seccompPolicyPath: "/app/sandbox/seccomp.kafel",
  cgroupRoot: "/sys/fs/cgroup/svc/runs",
};

const jobDir = "/run/icpc/icpc-run-abc";
const keptBuildDir = "/run/icpc/icpc-build-cache/7/build-xyz";
const logPath = `${jobDir}/nsjail-1-run.log`;

function request(overrides: Partial<ExecRequest>): ExecRequest {
  return {
    step: "run",
    argv: ["/build/program"],
    cwd: "/box/A",
    limits: limits.run,
    workspaceDir: `${jobDir}/ws`,
    buildDir: keptBuildDir,
    logDir: jobDir,
    ...overrides,
  };
}

function valueAfter(args: string[], flag: string): string {
  return args[args.indexOf(flag) + 1];
}

test("nsjail run step: workspace writable, build read-only, limits applied", () => {
  const args = buildNsjailArgs(
    nsjailOptions,
    request({}),
    "/sys/fs/cgroup/svc/runs/run-1",
    logPath
  );

  assert.equal(valueAfter(args, "--bindmount"), `${jobDir}/ws:/box`);
  assert.equal(valueAfter(args, "--bindmount_ro"), `${keptBuildDir}:/build`);
  assert.equal(valueAfter(args, "--cgroup_mem_max"), String(256 * 1024 * 1024));
  assert.equal(valueAfter(args, "--cgroup_mem_swap_max"), "0");
  assert.equal(valueAfter(args, "--cgroup_pids_max"), "64");
  assert.equal(valueAfter(args, "--cgroupv2_mount"), "/sys/fs/cgroup/svc/runs/run-1");
  assert.equal(valueAfter(args, "--rlimit_cpu"), "4");
  assert.equal(valueAfter(args, "--time_limit"), "8");
  assert.equal(valueAfter(args, "--rlimit_as"), "inf");
  assert.equal(valueAfter(args, "--cwd"), "/box/A");
  assert.equal(valueAfter(args, "--log"), logPath);
  assert.deepEqual(args.slice(args.indexOf("--")), ["--", "/build/program"]);
});

test("nsjail compile step: workspace read-only, build writable", () => {
  const args = buildNsjailArgs(
    nsjailOptions,
    request({
      step: "compile",
      argv: ["/usr/bin/g++", "/box/main.cpp", "-o", "/build/program"],
      cwd: "/box",
      env: { JAVA_OPTS: "-Xmx512m" },
      limits: limits.compile,
      buildDir: `${keptBuildDir}-new`,
    }),
    "/cg",
    logPath
  );

  assert.equal(valueAfter(args, "--bindmount_ro"), `${jobDir}/ws:/box`);
  assert.equal(valueAfter(args, "--bindmount"), `${keptBuildDir}-new:/build`);
  assert.equal(valueAfter(args, "--env"), "JAVA_OPTS=-Xmx512m");
});

test("nsjail arguments never mount a host path outside the run directory or the cache", () => {
  for (const step of ["compile", "run"] as const) {
    const args = buildNsjailArgs(nsjailOptions, request({ step }), "/cg", logPath);
    const mounts: string[] = [];

    for (let index = 0; index < args.length; index++) {
      if (args[index] === "--bindmount" || args[index] === "--bindmount_ro") {
        mounts.push(args[index + 1]);
      }
    }

    // Exactly the job's workspace and the build; never the job directory
    // itself, where nsjail's log is.
    assert.deepEqual(mounts.sort(), [`${keptBuildDir}:/build`, `${jobDir}/ws:/box`].sort());
  }
});

test(
  "each nsjail execution has its own log, so an earlier error is not inherited",
  { skip: process.platform === "win32" },
  async () => {
    const dir = fs.mkdtempSync(path.join(scratch, "fake-nsjail-"));
    const nsjailPath = path.join(dir, "nsjail");
    const cgroupRoot = path.join(dir, "cgroups");
    const job = path.join(dir, "job");

    // Stands in for nsjail: `fail` is a sandbox setup failure that nsjail
    // reports in its log; `exit255` is a program that exits 255 by itself.
    fs.writeFileSync(
      nsjailPath,
      [
        "#!/bin/sh",
        'log=""',
        'while [ $# -gt 0 ]; do',
        '  case "$1" in',
        '    --log) log="$2"; shift 2 ;;',
        "    --) shift; break ;;",
        "    *) shift ;;",
        "  esac",
        "done",
        'if [ "$1" = fail ]; then echo "[E] mount failed" >> "$log"; exit 255; fi',
        'if [ "$1" = exit255 ]; then exit 255; fi',
        "exit 0",
        "",
      ].join("\n"),
      { mode: 0o755 }
    );
    fs.mkdirSync(cgroupRoot);
    fs.mkdirSync(job);

    const executor = new NsjailExecutor({ ...nsjailOptions, nsjailPath, cgroupRoot });
    const step = (argv: string[]) =>
      executor.exec({
        step: "run",
        argv,
        cwd: "/box",
        limits: limits.run,
        workspaceDir: job,
        buildDir: job,
        logDir: job,
      });

    const broken = await step(["fail"]);
    const later = await step(["exit255"]);

    assert.equal(broken.verdict, "system_error");
    assert.match(broken.systemError || "", /mount failed/);
    assert.equal(later.verdict, "runtime_error", later.systemError);
    assert.deepEqual(fs.readdirSync(job), [], "logs are removed once read");
  }
);

// --- verdicts ---------------------------------------------------------------

function verdict(overrides: Partial<ClassifyInput>): string {
  return classify({
    exitCode: 0,
    signal: null,
    wallTimedOut: false,
    outputTruncated: false,
    oomKills: 0,
    cpuTimeMs: 10,
    cpuLimitMs: 3000,
    nsjailReportedError: false,
    ...overrides,
  });
}

test("verdict classification covers every outcome in priority order", () => {
  assert.equal(verdict({}), "ok");
  assert.equal(verdict({ exitCode: 1 }), "runtime_error");
  assert.equal(verdict({ exitCode: 139 }), "runtime_error");
  assert.equal(verdict({ exitCode: null, signal: "SIGKILL" }), "runtime_error");
  assert.equal(verdict({ exitCode: 137, wallTimedOut: true }), "time_limit");
  assert.equal(verdict({ exitCode: 137, cpuTimeMs: 3001 }), "time_limit");
  assert.equal(verdict({ exitCode: 137, oomKills: 1 }), "memory_limit");
  assert.equal(verdict({ exitCode: 137, outputTruncated: true }), "output_limit");
  assert.equal(verdict({ spawnError: "ENOENT" }), "system_error");
  assert.equal(verdict({ exitCode: 255, nsjailReportedError: true }), "system_error");

  // A program may exit 255 on its own; that is its error, not the sandbox's.
  assert.equal(verdict({ exitCode: 255 }), "runtime_error");
  // Memory beats time: an OOM-killed program often also ran long.
  assert.equal(verdict({ exitCode: 137, oomKills: 2, wallTimedOut: true }), "memory_limit");
  // Output beats everything the kill we sent would otherwise look like.
  assert.equal(
    verdict({ exitCode: 137, outputTruncated: true, oomKills: 1, wallTimedOut: true }),
    "output_limit"
  );
  // A step the server killed on request says nothing about the program,
  // whatever its counters show, and is not a sandbox failure either.
  assert.equal(verdict({ exitCode: null, signal: "SIGKILL", stopped: true }), "runtime_error");
  assert.equal(verdict({ exitCode: 137, stopped: true, cpuTimeMs: 3001, oomKills: 1 }), "runtime_error");
  assert.equal(verdict({ exitCode: 255, nsjailReportedError: true, stopped: true }), "runtime_error");
});

test("cgroup stat files are parsed", () => {
  assert.deepEqual(
    parseCgroupKeyValues("low 0\nhigh 0\nmax 3\noom 1\noom_kill 1\n"),
    { low: 0, high: 0, max: 3, oom: 1, oom_kill: 1 }
  );
  assert.equal(
    parseCgroupKeyValues("usage_usec 2500000\nuser_usec 2400000\n").usage_usec,
    2_500_000
  );
  assert.deepEqual(parseCgroupKeyValues(""), {});
});

// --- run queue ----------------------------------------------------------------

test("run queue caps concurrency and serves waiters in order", async () => {
  const queue = createRunQueue({ maxConcurrent: 2, queueMax: 2, queueTimeoutMs: 5000 });
  const order: string[] = [];
  const positions: number[] = [];

  const releaseA = await queue.acquire(() => assert.fail("A must not queue"));
  const releaseB = await queue.acquire();

  const waitC = queue.acquire((position) => positions.push(position)).then((release) => {
    order.push("C");
    return release;
  });
  const waitD = queue.acquire((position) => positions.push(position)).then((release) => {
    order.push("D");
    return release;
  });

  await assert.rejects(queue.acquire(), RunQueueFullError);
  assert.deepEqual(positions, [1, 2]);
  assert.equal(queue.active, 2);
  assert.equal(queue.waiting, 2);

  releaseA();
  releaseA(); // releasing twice must not free a second slot
  const releaseC = await waitC;
  assert.deepEqual(order, ["C"]);
  assert.equal(queue.waiting, 1);

  releaseB();
  const releaseD = await waitD;
  assert.deepEqual(order, ["C", "D"]);

  releaseC();
  releaseD();
  assert.equal(queue.active, 0);
});

test("a waiter gives up after the queue timeout without leaking a slot", async () => {
  const queue = createRunQueue({ maxConcurrent: 1, queueMax: 5, queueTimeoutMs: 30 });
  const release = await queue.acquire();

  await assert.rejects(queue.acquire(), RunQueueTimeoutError);
  assert.equal(queue.waiting, 0);

  release();
  assert.equal(queue.active, 0);

  const again = await queue.acquire();
  again();
});

test("a stopped waiter leaves the queue without taking a slot", async () => {
  const queue = createRunQueue({ maxConcurrent: 1, queueMax: 5, queueTimeoutMs: 5000 });
  const release = await queue.acquire();
  const stopB = new AbortController();
  const order: string[] = [];
  const waitB = queue.acquire(undefined, { signal: stopB.signal });
  const waitC = queue.acquire().then((releaseC) => {
    order.push("C");
    return releaseC;
  });

  assert.equal(queue.waiting, 2);
  stopB.abort();
  await assert.rejects(waitB, RunQueueAbortedError);
  assert.equal(queue.waiting, 1, "B is out of the line");

  // The slot goes to C, the next one still waiting.
  release();
  const releaseC = await waitC;

  assert.deepEqual(order, ["C"]);
  releaseC();
  assert.equal(queue.active, 0);

  // A signal that has already fired does not take even a free slot.
  await assert.rejects(queue.acquire(undefined, { signal: stopB.signal }), RunQueueAbortedError);
  assert.equal(queue.active, 0);

  // Once the slot is granted, a later stop is the holder's business.
  const stopD = new AbortController();
  const releaseD = await queue.acquire(undefined, { signal: stopD.signal });

  stopD.abort();
  assert.equal(queue.active, 1);
  releaseD();
  assert.equal(queue.active, 0);
});

// --- workspace sync-back --------------------------------------------------------

test("sync-back never follows symlinks and respects its caps", { skip: process.platform === "win32" }, () => {
  const ws = path.join(scratch, "scan");
  const secretDir = path.join(scratch, "secret");

  fs.mkdirSync(path.join(ws, "A"), { recursive: true });
  fs.mkdirSync(secretDir, { recursive: true });
  fs.writeFileSync(path.join(secretDir, "rooms.txt"), "other team's code");
  fs.writeFileSync(path.join(ws, "A", "out.txt"), "42\n");
  fs.writeFileSync(path.join(ws, "program.bin"), "binary");
  fs.writeFileSync(path.join(ws, "bad.txt"), Buffer.from([0xff, 0xfe, 0x00]));
  fs.writeFileSync(path.join(ws, "huge.txt"), Buffer.alloc(1024 * 1024 + 1, 97));
  fs.symlinkSync(path.join(secretDir, "rooms.txt"), path.join(ws, "leak.txt"));
  fs.symlinkSync(secretDir, path.join(ws, "linkdir"));

  let deep = ws;
  for (let level = 0; level < 12; level++) {
    deep = path.join(deep, `d${level}`);
  }
  fs.mkdirSync(deep, { recursive: true });
  fs.writeFileSync(path.join(deep, "deep.txt"), "too deep");

  const scan = scanWorkspace(ws);

  assert.deepEqual(scan.files, [{ path: "A/out.txt", content: "42\n" }]);
  assert.equal(scan.skipped, true);
  assert.equal(JSON.stringify(scan.files).includes("other team"), false);
});

test("sync-back merges only what the run changed", () => {
  const room = roomWith(
    [
      { path: "main.py", content: "edited while running" },
      { path: "data.txt", content: "old" },
    ],
    "main.py"
  );
  const before = [
    { path: "main.py", content: "original" },
    { path: "data.txt", content: "old" },
  ];

  const rejected = mergeSyncedFilesIntoRoom(
    room,
    [
      { path: "main.py", content: "original" },
      { path: "data.txt", content: "new" },
      { path: "out/result.txt", content: "7\n" },
    ],
    before
  );

  assert.equal(rejected, 0);
  assert.equal(room.files.find((f) => f.path === "main.py")?.content, "edited while running");
  assert.equal(room.files.find((f) => f.path === "data.txt")?.content, "new");
  assert.equal(room.files.find((f) => f.path === "out/result.txt")?.content, "7\n");
  assert.deepEqual(room.folders, ["out"]);
});

// --- runner with a fake executor --------------------------------------------------

type FakeOptions = {
  /** Behave like the direct executor: the program sees host paths. */
  unsandboxed?: boolean;
  /** Written instead of the dependency file a C or C++ compile would write. */
  dependencyFile?: string;
};

/**
 * The source and every workspace file it includes with quotes, as paths the
 * compiler sees: what GCC lists with -MMD.
 */
function filesRead(view: string, host: string, viewPath: string, seen = new Set<string>()): string[] {
  const hostPath = path.join(host, path.posix.relative(view, viewPath));

  // Not in the workspace: a quoted include that falls back to a system header.
  if (seen.has(viewPath) || !fs.existsSync(hostPath)) return [];

  seen.add(viewPath);

  const read = [viewPath];

  for (const [, name] of fs.readFileSync(hostPath, "utf8").matchAll(/#include\s+"([^"]+)"/g)) {
    read.push(...filesRead(view, host, path.posix.join(path.posix.dirname(viewPath), name), seen));
  }

  return read;
}

/** Leave in the build directory what a real compiler would. */
function writeFakeBuild(executor: Executor, req: ExecRequest, options: FakeOptions): void {
  const view = executor.paths(req);
  const source = req.argv.find((arg) => arg.startsWith(`${view.ws}/`)) || "";
  const baseName = path.posix.basename(source).replace(/\.[^.]+$/, "");

  if (source.endsWith(".java")) {
    fs.writeFileSync(path.join(req.buildDir, `${baseName}.class`), "fake class");
    return;
  }

  fs.writeFileSync(path.join(req.buildDir, "program"), "fake binary");

  if (/\.(c|cpp)$/.test(source)) {
    fs.writeFileSync(
      path.join(req.buildDir, "program.d"),
      options.dependencyFile ??
        `${view.build}/program: ${filesRead(view.ws, req.workspaceDir, source).join(" \\\n ")}\n`
    );
  }

  if (source.endsWith(".rs")) {
    // What rustc lists: the source and the module files its `mod x;` lines load.
    const hostSource = path.join(req.workspaceDir, path.posix.relative(view.ws, source));
    const modules = [...fs.readFileSync(hostSource, "utf8").matchAll(/^mod (\w+);/gm)].map(
      ([, name]) => path.posix.join(path.posix.dirname(source), `${name}.rs`)
    );
    const read = [source, ...modules].join(" ");

    fs.writeFileSync(
      path.join(req.buildDir, "program.d"),
      `${view.build}/program.d: ${read}\n\n${view.build}/program: ${read}\n\n` +
        [source, ...modules].map((file) => `${file}:\n`).join("")
    );
  }
}

function fakeExecutor(
  results: Partial<Record<"compile" | "run", Partial<ExecResult>>>,
  seen: ExecRequest[] = [],
  options: FakeOptions = {}
): Executor {
  const executor: Executor = {
    mode: options.unsandboxed ? "direct" : "nsjail",
    sandboxed: !options.unsandboxed,
    paths: (dirs: ExecDirs) =>
      options.unsandboxed
        ? { ws: dirs.workspaceDir, build: dirs.buildDir }
        : { ws: "/box", build: "/build" },
    exec: async (req) => {
      seen.push(req);

      const result: ExecResult = {
        stdout: "",
        stderr: "",
        exitCode: 0,
        signal: null,
        verdict: "ok",
        wallTimeMs: 12,
        cpuTimeMs: 8,
        memoryKb: 2048,
        outputTruncated: false,
        ...results[req.step],
      };

      if (req.step === "compile" && result.verdict === "ok") {
        writeFakeBuild(executor, req, options);
      }

      return result;
    },
  };

  return executor;
}

const testCache = createBuildCache({ root: path.join(scratch, "build-cache") });

function deps(
  executor: Executor,
  runnerLimits: RunnerLimits = limits,
  buildCache: BuildCache = testCache
) {
  return {
    executor,
    limits: runnerLimits,
    queue: createRunQueue(runnerLimits),
    workDir: scratch,
    buildCache,
  };
}

async function run(
  room: Room,
  executor: Executor,
  buildCache: BuildCache = testCache
): Promise<{
  result: RunResultMessage;
  progress: RunResultMessage[];
}> {
  const progress: RunResultMessage[] = [];
  const result = await runCodeInRoom(
    room,
    "Alice",
    (m) => progress.push(m),
    deps(executor, limits, buildCache)
  );

  return { result, progress };
}

function steps(seen: ExecRequest[]): string[] {
  return seen.map((req) => req.step);
}

function edit(room: Room, filePath: string, content: string): void {
  const file = room.files.find((f) => f.path === filePath);

  if (file) {
    file.content = content;
  } else {
    room.files.push({ path: filePath, content });
  }
}

const cppRoom = () => roomWith([{ path: "A/main.cpp", content: "int main(){}" }], "A/main.cpp");

test("each sandbox verdict is reported with its own header and status", async () => {
  const cases: Array<[Partial<ExecResult>, string, RegExp]> = [
    [{ verdict: "ok", stdout: "7\n" }, "ok", /\[Finished by Alice\]\nExit code: 0/],
    [{ verdict: "runtime_error", exitCode: 139 }, "runtime_error", /Exit code: 139/],
    [{ verdict: "time_limit", exitCode: 137 }, "time_limit", /\[Time limit exceeded by Alice\]/],
    [{ verdict: "memory_limit", exitCode: 137 }, "memory_limit", /\[Memory limit exceeded by Alice\]/],
    [
      { verdict: "output_limit", exitCode: 137, outputTruncated: true },
      "output_limit",
      /\[Output limit exceeded by Alice\]/,
    ],
  ];

  for (const [runResult, status, header] of cases) {
    const room = cppRoom();
    const { result, progress } = await run(room, fakeExecutor({ run: runResult }));

    assert.equal(result.status, status);
    assert.match(result.output, header);
    assert.equal(result.timedOut, status === "time_limit");
    assert.equal(result.cpuTimeMs, 8);
    assert.equal(result.memoryKb, 2048);
    assert.deepEqual(progress.map((message) => message.status), ["running"]);
    assert.equal(room.runHistory.length, 1);
    assert.equal(room.runHistory[0].status, status);
  }
});

test("compile failure and sandbox failure are told apart", async () => {
  const compileFailed = cppRoom();
  const failed = await run(
    compileFailed,
    fakeExecutor({ compile: { verdict: "runtime_error", exitCode: 1, stderr: "main.cpp:1: error" } })
  );

  assert.equal(failed.result.status, "compile_error");
  assert.match(failed.result.output, /\[Compile failed\]\n\nmain\.cpp:1: error/);

  const sandboxBroken = cppRoom();
  const broken = await run(
    sandboxBroken,
    fakeExecutor({ compile: { verdict: "system_error", exitCode: 255, systemError: "no cgroup" } })
  );

  assert.equal(broken.result.status, "system_error");
  assert.match(broken.result.output, /\[Run system error\]\nno cgroup/);
});

test("the runner hands the sandbox jail paths, the right cwd and stdin", async () => {
  const seen: ExecRequest[] = [];
  const room = roomWith(
    [
      { path: "A/main.cpp", content: "int main(){}" },
      { path: "A/input.in", content: "5\n" },
    ],
    "A/main.cpp",
    { stdinMode: "file" }
  );

  await run(room, fakeExecutor({}, seen));

  assert.deepEqual(steps(seen), ["compile", "run"]);
  assert.equal(seen[0].argv.includes("/box/A/main.cpp"), true);
  assert.equal(seen[0].cwd, "/box");
  assert.equal(seen[1].cwd, "/box/A");
  assert.equal(seen[1].stdin, "5\n");
  assert.deepEqual(seen[1].argv, ["/build/program"]);

  // One workspace for the job; the build is compiled straight into the cache
  // and run from there.
  const [compile, execution] = seen;

  assert.equal(execution.workspaceDir, compile.workspaceDir);
  assert.equal(execution.buildDir, compile.buildDir);
  assert.equal(execution.workspaceDir.startsWith(scratch), true);
  assert.equal(path.dirname(execution.buildDir), testCache.root);
  assert.equal(execution.logDir, path.dirname(execution.workspaceDir));
  assert.equal(fs.existsSync(execution.logDir), false, "run directory is removed afterwards");
  assert.equal(fs.existsSync(execution.buildDir), true, "the build is kept");
});

test("a full queue rejects the run without touching history", async () => {
  const room = cppRoom();
  const busy = { ...limits, maxConcurrent: 1, queueMax: 0 };
  const queue = createRunQueue(busy);
  const release = await queue.acquire();

  const result = await runCodeInRoom(room, "Alice", () => {}, {
    executor: fakeExecutor({}),
    limits: busy,
    queue,
    workDir: scratch,
    buildCache: testCache,
  });

  release();
  assert.equal(result.status, "rejected");
  assert.match(result.output, /\[Run rejected\]/);
  assert.equal(room.runHistory.length, 0);
});

test("a queued run announces its position, then runs", async () => {
  const room = cppRoom();
  const one = { ...limits, maxConcurrent: 1, queueMax: 4 };
  const queue = createRunQueue(one);
  const release = await queue.acquire();
  const progress: RunResultMessage[] = [];

  const pending = runCodeInRoom(room, "Alice", (m) => progress.push(m), {
    executor: fakeExecutor({ run: { stdout: "ok\n" } }),
    limits: one,
    queue,
    workDir: scratch,
    buildCache: testCache,
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(progress.map((message) => message.status), ["queued"]);

  release();
  const result = await pending;

  assert.equal(result.status, "ok");
  assert.deepEqual(progress.map((message) => message.status), ["queued", "running"]);
  assert.equal(queue.active, 0);
});

test("Kotlin is refused on a sandboxed server unless enabled", async () => {
  const room = roomWith([{ path: "a.kt", content: "fun main() {}" }], "a.kt");

  delete process.env.ENABLE_KOTLIN;
  await assert.rejects(run(room, fakeExecutor({})), /Kotlin is not enabled/);
});

test("run history keeps a shortened copy of large output", async () => {
  const room = cppRoom();
  const big = "x".repeat(60_000);
  const { result } = await run(room, fakeExecutor({ run: { stdout: big } }));

  const stored = findRunDetails("sandbox-test", room, room.runHistory[0].id);

  assert.equal(result.stdout.length, 60_000);
  assert.equal((stored?.stdout.length ?? 0) < 20_000, true);
  assert.match(stored?.stdout ?? "", /truncated for history/);
});

// --- stopping ------------------------------------------------------------------

/**
 * Like `fakeExecutor`, except that the given step runs until it is stopped
 * and then comes back as a killed program with what it printed so far.
 */
function stoppableExecutor(
  blockOn: "compile" | "run",
  seen: ExecRequest[] = [],
  onStart: () => void = () => {}
): Executor {
  const base = fakeExecutor({}, seen);

  return {
    ...base,
    exec: async (req) => {
      if (req.step !== blockOn) return base.exec(req);

      seen.push(req);
      onStart();
      await new Promise<void>((resolve) => {
        if (req.signal?.aborted) resolve();
        req.signal?.addEventListener("abort", () => resolve(), { once: true });
      });

      return {
        stdout: "partial\n",
        stderr: "",
        exitCode: null,
        signal: "SIGKILL",
        verdict: "runtime_error",
        wallTimeMs: 1500,
        outputTruncated: false,
        stopped: true,
      };
    },
  };
}

test("a stopped program says who stopped it, keeps its output so far, and is in the history", async () => {
  const room = cppRoom();
  const stop = new AbortController();
  let started: () => void = () => {};
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  const executor = stoppableExecutor("run", [], () => started());
  const pending = runCodeInRoom(room, "Alice", () => {}, deps(executor), stop.signal);

  await running;
  stop.abort({ stoppedBy: "Bob" });

  const result = await pending;

  assert.equal(result.status, "runtime_error", "the frozen list of statuses has no stopped");
  assert.equal(result.stopped, true);
  assert.equal(result.timedOut, false);
  assert.equal(result.stdout, "partial\n");
  assert.match(
    result.output,
    /^\[Stopped by Bob\]\nThe program was stopped after 1\.5 seconds\.\n\n\[Input mode: Console\]\n\[C\+\+17, release, time limit 3 s\]\n\nstdout:\npartial\n/
  );
  assert.equal(room.runHistory.length, 1);
  assert.equal(room.runHistory[0].status, "runtime_error");
  assert.equal(room.runHistory[0].stopped, true);
  // A stopped run keeps the settings it ran with.
  assert.equal(room.runHistory[0].profile, "C++17, release");
  assert.equal(room.runHistory[0].timeLimitMs, 3000);
});

test("a run stopped while it waits for a runner never starts and leaves no history", async () => {
  const room = cppRoom();
  const seen: ExecRequest[] = [];
  const one = { ...limits, maxConcurrent: 1, queueMax: 4 };
  const queue = createRunQueue(one);
  const release = await queue.acquire();
  const stop = new AbortController();
  const progress: RunResultMessage[] = [];
  const pending = runCodeInRoom(
    room,
    "Alice",
    (message) => progress.push(message),
    { executor: fakeExecutor({}, seen), limits: one, queue, workDir: scratch, buildCache: testCache },
    stop.signal
  );

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(progress.map((message) => message.status), ["queued"]);

  stop.abort({ stoppedBy: "Alice" });

  const result = await pending;

  assert.equal(result.status, "rejected");
  assert.equal(result.stopped, true);
  assert.equal(
    result.output,
    "[Stopped by Alice]\nThe run was stopped while it waited for a free runner.\n"
  );
  assert.deepEqual(seen, [], "nothing was compiled or run");
  assert.equal(room.runHistory.length, 0);
  assert.equal(queue.waiting, 0, "it left the line");

  release();
  assert.equal(queue.active, 0);
});

test("a compile that is stopped is reported as stopped and never kept", async () => {
  const room = cppRoom();
  const stop = new AbortController();
  let started: () => void = () => {};
  const compiling = new Promise<void>((resolve) => {
    started = resolve;
  });
  const buildCache = createBuildCache({ root: path.join(scratch, "stopped-compile-cache") });
  const pending = runCodeInRoom(
    room,
    "Alice",
    () => {},
    deps(stoppableExecutor("compile", [], () => started()), limits, buildCache),
    stop.signal
  );

  await compiling;
  stop.abort({ roomEmptied: true });

  const result = await pending;

  assert.equal(result.status, "runtime_error");
  assert.equal(result.stopped, true);
  assert.equal(result.stderr, "");
  assert.equal(
    result.output,
    "[Stopped because everyone left the room]\nThe run was stopped while the program was compiling.\n"
  );

  // The next run compiles from scratch.
  const seen: ExecRequest[] = [];

  await run(room, fakeExecutor({}, seen), buildCache);
  assert.deepEqual(steps(seen), ["compile", "run"]);
  buildCache.clear();
});

// --- compile cache ------------------------------------------------------------

const cachedLine = /\[Compile skipped: code unchanged since the last build\]/;

const headerRoom = (overrides: Partial<Room> = {}) =>
  roomWith(
    [
      { path: "A/main.cpp", content: '#include <bits/stdc++.h>\n#include "x.h"\nint main(){}\n' },
      { path: "A/x.h", content: "const int X = 1;\n" },
    ],
    "A/main.cpp",
    overrides
  );

test("an unchanged source is compiled once and run twice", async () => {
  const seen: ExecRequest[] = [];
  const room = cppRoom();
  const executor = fakeExecutor({ run: { stdout: "7\n" } }, seen);

  const first = await run(room, executor);
  const second = await run(room, executor);

  assert.deepEqual(steps(seen), ["compile", "run", "run"]);
  assert.equal(seen[2].buildDir, seen[1].buildDir, "the kept build is mounted as it is");
  assert.equal(first.result.compileCached, false);
  assert.doesNotMatch(first.result.output, cachedLine);
  assert.equal(second.result.compileCached, true);
  assert.equal(second.result.status, "ok");
  assert.match(second.result.output, cachedLine);
  assert.match(second.result.output, /stdout:\n7\n/);
  assert.deepEqual(
    room.runHistory.map((record) => record.compileCached),
    [false, true]
  );
});

test("editing the input does not recompile, in console or file mode", async () => {
  for (const stdinMode of ["console", "file"] as const) {
    const seen: ExecRequest[] = [];
    const room = cppRoom();
    const executor = fakeExecutor({}, seen);

    room.stdinMode = stdinMode;
    edit(room, "A/input.in", "1\n");
    room.consoleInput = "1\n";
    await run(room, executor);

    edit(room, "A/input.in", "2\n");
    room.consoleInput = "2\n";
    // A new data file is not something a compile could read.
    edit(room, "A/2.in", "3\n");
    await run(room, executor);

    assert.deepEqual(steps(seen), ["compile", "run", "run"], stdinMode);
    assert.equal(seen[2].stdin, "2\n");
  }
});

test("editing an included header, adding a header, or another source recompiles", async () => {
  const seen: ExecRequest[] = [];
  const room = headerRoom();
  const executor = fakeExecutor({}, seen);
  const compiled = async (): Promise<boolean> => {
    const before = seen.length;

    await run(room, executor);
    return seen[before].step === "compile";
  };

  assert.equal(await compiled(), true);
  assert.equal(await compiled(), false);

  edit(room, "A/x.h", "const int X = 2;\n");
  assert.equal(await compiled(), true, "an included header changed");
  assert.equal(await compiled(), false);

  // Not included now, but a new header could shadow an include.
  edit(room, "A/y.h", "\n");
  assert.equal(await compiled(), true, "a header was added");
  assert.equal(await compiled(), false);

  room.files = room.files.filter((file) => file.path !== "A/y.h");
  assert.equal(await compiled(), true, "a header was removed");

  // The same code under another path is another build, kept beside the first.
  edit(room, "B/main.cpp", room.files[0].content);
  edit(room, "B/x.h", "const int X = 2;\n");
  assert.equal(await compiled(), true, "sources were added");
  room.activeFilePath = "B/main.cpp";
  assert.equal(await compiled(), true, "another source");
  room.activeFilePath = "A/main.cpp";
  assert.equal(await compiled(), false, "back to the first source");
});

test("a different compile command recompiles; per-run directories do not", async () => {
  const seen: ExecRequest[] = [];
  const room = headerRoom();

  await run(room, fakeExecutor({}, seen));
  // Unsandboxed, g++ comes from PATH, so the command differs.
  await run(room, fakeExecutor({}, seen, { unsandboxed: true }));
  // There every job's workspace has a new host path, which is not a change.
  await run(room, fakeExecutor({}, seen, { unsandboxed: true }));

  assert.deepEqual(steps(seen), ["compile", "run", "compile", "run", "run"]);
  assert.notEqual(seen[3].workspaceDir, seen[4].workspaceDir);
  assert.equal(seen[4].argv[0], path.join(seen[3].buildDir, "program"));
});

async function withPchDir<T>(dir: string, body: () => Promise<T>): Promise<T> {
  const previous = process.env.ICPC_PCH_DIR;

  process.env.ICPC_PCH_DIR = dir;

  try {
    return await body();
  } finally {
    if (previous === undefined) {
      delete process.env.ICPC_PCH_DIR;
    } else {
      process.env.ICPC_PCH_DIR = previous;
    }
  }
}

test("a precompiled header that appears changes the flags, so the build is not reused", async () => {
  const dir = fs.mkdtempSync(path.join(scratch, "pch-appears-"));
  const seen: ExecRequest[] = [];
  const room = cppRoom();
  const executor = fakeExecutor({}, seen);

  await withPchDir(dir, async () => {
    await run(room, executor);
    fs.mkdirSync(path.join(dir, "cpp17-release", "bits"), { recursive: true });
    fs.writeFileSync(path.join(dir, "cpp17-release", "bits", "stdc++.h.gch"), "");
    await run(room, executor);
    await run(room, executor);
  });

  assert.deepEqual(steps(seen), ["compile", "run", "compile", "run", "run"]);
  assert.equal(seen[0].argv.includes("-Winvalid-pch"), false);
  assert.equal(seen[2].argv.includes("-Winvalid-pch"), true);
});

test("changing the C++ standard compiles again, and each standard's build is kept", async () => {
  const dir = fs.mkdtempSync(path.join(scratch, "pch-standards-"));
  const seen: ExecRequest[] = [];
  const room = cppRoom();
  const executor = fakeExecutor({}, seen);

  // As in the image, only the default settings have a precompiled header.
  fs.mkdirSync(path.join(dir, "cpp17-release", "bits"), { recursive: true });
  fs.writeFileSync(path.join(dir, "cpp17-release", "bits", "stdc++.h.gch"), "");

  const results = await withPchDir(dir, async () => {
    const first = await run(room, executor);

    room.runConfig.cppStandard = "20";
    const changed = await run(room, executor);
    const again = await run(room, executor);

    room.runConfig.cppStandard = "17";
    const back = await run(room, executor);

    return { first, changed, again, back };
  });

  assert.deepEqual(steps(seen), ["compile", "run", "compile", "run", "run", "run"]);
  assert.equal(seen[0].argv.includes("-std=c++17"), true);
  assert.equal(seen[0].argv.includes(path.join(dir, "cpp17-release")), true);
  assert.equal(seen[2].argv.includes("-std=c++20"), true);
  assert.equal(seen[2].argv.includes("-Winvalid-pch"), false, "C++20 compiles without a precompiled header");
  assert.equal(results.again.result.compileCached, true);
  assert.equal(results.back.result.compileCached, true, "the C++17 build was kept");

  // The output and the history say what each run was built as.
  assert.equal(results.changed.result.profile, "C++20, release");
  assert.match(results.changed.result.output, /\[Input mode: Console\]\n\[C\+\+20, release, time limit 3 s\]\n\n/);
  assert.deepEqual(
    room.runHistory.map((record) => record.profile),
    ["C++17, release", "C++20, release", "C++20, release", "C++17, release"]
  );
});

test("a run keeps the settings it was started with, even if they change while it waits", async () => {
  const seen: ExecRequest[] = [];
  const room = cppRoom();
  const one = { ...limits, maxConcurrent: 1, queueMax: 4 };
  const queue = createRunQueue(one);
  const release = await queue.acquire();

  const pending = runCodeInRoom(room, "Alice", () => {}, {
    executor: fakeExecutor({}, seen),
    limits: one,
    queue,
    workDir: scratch,
    buildCache: null,
  });

  room.runConfig.cppStandard = "23";
  release();

  const result = await pending;

  assert.equal(seen[0].argv.includes("-std=c++17"), true);
  assert.equal(result.profile, "C++17, release");
});

test("a run gets the room's time limit, records it, and names it", async () => {
  const seen: ExecRequest[] = [];
  const room = cppRoom();

  room.runConfig.timeLimitMs = 5000;

  const { result } = await run(room, fakeExecutor({ run: { verdict: "time_limit", exitCode: 137 } }, seen));

  assert.deepEqual([seen[1].limits.cpuMs, seen[1].limits.wallMs], [5000, 11_000]);
  assert.match(result.output, /Program timed out after 5 seconds\./);
  assert.match(result.output, /\[Input mode: Console\]\n\[C\+\+17, release, time limit 5 s\]\n\n/);
  assert.equal(result.timeLimitMs, 5000);
  assert.equal(room.runHistory[0].timeLimitMs, 5000);

  // A limit saved on a server that allowed more is clamped to this one's.
  room.runConfig.timeLimitMs = 50_000;

  const clamped = await run(room, fakeExecutor({}, seen));

  assert.equal(seen[seen.length - 1].limits.cpuMs, 10_000);
  assert.equal(clamped.result.timeLimitMs, 10_000);

  // A program that never ran had no time limit.
  const broken = await run(cppRoom(), fakeExecutor({ compile: { verdict: "runtime_error", exitCode: 1 } }));

  assert.equal(broken.result.timeLimitMs, undefined);
});

test("a compile error names the settings it was compiled with", async () => {
  const room = cppRoom();

  room.runConfig.cppStandard = "23";

  const { result } = await run(
    room,
    fakeExecutor({ compile: { verdict: "runtime_error", exitCode: 1, stderr: "main.cpp:1: error: x" } })
  );

  assert.equal(result.status, "compile_error");
  assert.equal(result.output, "[Compile failed]\n\nmain.cpp:1: error: x\n\n[C++23, release]\n");
  assert.equal(result.profile, "C++23, release");
});

/** Run as the fake runner does, on a server that has the sanitizers (or not). */
async function runWithSanitizers(
  room: Room,
  executor: Executor,
  debugBuild = true
): Promise<RunResultMessage> {
  return runCodeInRoom(room, "Alice", () => {}, { ...deps(executor), features: { debugBuild } });
}

test("a debug build is a build of its own, run with the sanitizers' settings and limits", async () => {
  const seen: ExecRequest[] = [];
  const room = cppRoom();
  const executor = fakeExecutor({}, seen);

  await runWithSanitizers(room, executor);
  room.runConfig.buildMode = "debug";

  const debug = await runWithSanitizers(room, executor);

  room.runConfig.buildMode = "release";

  const back = await runWithSanitizers(room, executor);

  assert.deepEqual(steps(seen), ["compile", "run", "compile", "run", "run"]);
  assert.equal(seen[2].argv.includes("-fsanitize=address,undefined"), true);
  assert.equal(seen[0].argv.includes("-fsanitize=address,undefined"), false);
  assert.equal(back.compileCached, true, "the release build was kept");

  const [release, sanitized] = [seen[1], seen[3]];

  assert.deepEqual(sanitized.env, { ASAN_OPTIONS: "detect_leaks=0", UBSAN_OPTIONS: "print_stacktrace=1" });
  assert.equal(release.env, undefined);
  assert.deepEqual(
    [sanitized.limits.cpuMs, sanitized.limits.wallMs, sanitized.limits.memoryMb],
    [9000, 19_000, 768]
  );
  assert.deepEqual(release.limits, limits.run);
  assert.equal(debug.profile, "C++17, debug");
  assert.match(debug.output, /\[Input mode: Console\]\n\[C\+\+17, debug, time limit 9 s\]\n\n/);

  // In the jail: ASan reserves a huge address space, so there is no
  // address-space limit; memory is the cgroup's, at the debug limit.
  const args = buildNsjailArgs(nsjailOptions, sanitized, "/cg", logPath);

  assert.equal(valueAfter(args, "--rlimit_as"), "inf");
  assert.equal(valueAfter(args, "--cgroup_mem_max"), String(768 * 1024 * 1024));
  assert.equal(valueAfter(args, "--rlimit_cpu"), "10");
  assert.deepEqual(
    args.filter((_, index) => args[index - 1] === "--env"),
    ["ASAN_OPTIONS=detect_leaks=0", "UBSAN_OPTIONS=print_stacktrace=1"]
  );
});

test("a debug run's verdicts are told with its own limits", async () => {
  const room = cppRoom();

  room.runConfig.buildMode = "debug";

  const slow = await runWithSanitizers(room, fakeExecutor({ run: { verdict: "time_limit", exitCode: 137 } }));
  const big = await runWithSanitizers(room, fakeExecutor({ run: { verdict: "memory_limit", exitCode: 137 } }));
  const caught = await runWithSanitizers(
    room,
    fakeExecutor({
      run: {
        verdict: "runtime_error",
        exitCode: 1,
        stderr: "==1==ERROR: AddressSanitizer: heap-buffer-overflow\n",
      },
    })
  );

  assert.match(slow.output, /Program timed out after 9 seconds\./);
  assert.match(big.output, /Program used more than 768 MB\./);
  assert.equal(caught.status, "runtime_error");
  assert.match(caught.output, /stderr:\n==1==ERROR: AddressSanitizer: heap-buffer-overflow/);
});

test("a room set to debug on a server without the sanitizers is asked to choose release", async () => {
  const seen: ExecRequest[] = [];
  const room = cppRoom();

  room.runConfig.buildMode = "debug";

  await assert.rejects(
    runWithSanitizers(room, fakeExecutor({}, seen), false),
    /Debug builds are not available on this server: the sanitizer runtime is not installed\. Choose Release in the run settings\./
  );
  assert.deepEqual(seen, [], "nothing ran");

  // Python has no debug build, so the setting does not stand in its way.
  const python = roomWith([{ path: "a.py", content: "print(1)" }], "a.py");

  python.runConfig.buildMode = "debug";
  assert.equal((await runWithSanitizers(python, fakeExecutor({}), false)).status, "ok");
});

test("a room set to PyPy runs Python with it where it is installed, and is told otherwise", async () => {
  const seen: ExecRequest[] = [];
  const room = roomWith([{ path: "A/a.py", content: "print(1)" }], "A/a.py");
  const withPypy = (pypy: boolean) => ({ ...deps(fakeExecutor({}, seen)), features: { pypy } });

  room.runConfig.pythonImpl = "pypy";

  const result = await runCodeInRoom(room, "Alice", () => {}, withPypy(true));

  assert.deepEqual(seen.map((req) => [req.step, req.argv]), [["run", [SANDBOX_PYPY, "/box/A/a.py"]]]);
  assert.equal(result.profile, "PyPy");
  assert.match(result.output, /\[Input mode: Console\]\n\[PyPy, time limit 3 s\]\n\n/);

  await assert.rejects(
    runCodeInRoom(room, "Alice", () => {}, withPypy(false)),
    /PyPy is not installed on this server\. Choose CPython in the run settings\./
  );
  assert.equal(seen.length, 1, "nothing more ran");
});

test("a build that read the copy of bits/stdc++.h beside the precompiled one is kept", async () => {
  const dir = fs.mkdtempSync(path.join(scratch, "pch-fallback-"));
  const seen: ExecRequest[] = [];
  const room = cppRoom();
  // What GCC lists when it cannot use the precompiled header.
  const executor = fakeExecutor({}, seen, {
    dependencyFile: `/build/program: /box/A/main.cpp ${dir}/cpp17-release/bits/stdc++.h\n`,
  });

  await withPchDir(dir, async () => {
    await run(room, executor);
    await run(room, executor);
  });

  assert.deepEqual(steps(seen), ["compile", "run", "run"]);
});

test("a failed compile is not kept", async () => {
  const seen: ExecRequest[] = [];
  const cache = createBuildCache({ root: path.join(scratch, "failed-cache") });
  const room = cppRoom();
  const executor = fakeExecutor({ compile: { verdict: "runtime_error", exitCode: 1 } }, seen);

  const first = await run(room, executor, cache);
  await run(room, executor, cache);

  assert.equal(first.result.status, "compile_error");
  assert.equal(first.result.compileCached, false);
  assert.deepEqual(steps(seen), ["compile", "compile"]);
  assert.equal(cache.entryCount, 0);
  assert.deepEqual(fs.readdirSync(cache.root), [], "the failed build directories are deleted");
});

test("a dependency file that cannot be parsed, or a file outside the workspace, disables the cache", async () => {
  const cases: Array<[string, boolean]> = [
    ["not a make rule\n", false],
    ["/build/program: /box/A/main.cpp\n/box/A/main.cpp:\n", false],
    ["/build/program: /box/A/main.cpp /etc/hostname\n", false],
    ["/build/program: /box/A/missing.h\n", false],
    // System headers cannot change while the server runs.
    ["/build/program: /box/A/main.cpp \\\n /usr/include/stdio.h\n", true],
  ];

  for (const [dependencyFile, kept] of cases) {
    const seen: ExecRequest[] = [];
    const room = cppRoom();
    const executor = fakeExecutor({}, seen, { dependencyFile });

    await run(room, executor);
    await run(room, executor);

    assert.deepEqual(
      steps(seen),
      kept ? ["compile", "run", "run"] : ["compile", "run", "compile", "run"],
      dependencyFile
    );

    if (!kept) {
      assert.equal(fs.existsSync(seen[1].buildDir), false, "an unkept build is deleted");
    }
  }
});

test("Java builds are reused until any Java source changes", async () => {
  const seen: ExecRequest[] = [];
  const room = roomWith(
    [
      { path: "Main.java", content: "class Main {}" },
      { path: "Helper.java", content: "class Helper {}" },
    ],
    "Main.java"
  );
  const executor = fakeExecutor({}, seen);

  await run(room, executor);
  edit(room, "notes.txt", "not code");
  const cached = await run(room, executor);
  edit(room, "Helper.java", "class Helper { int x; }");
  await run(room, executor);

  assert.deepEqual(steps(seen), ["compile", "run", "run", "compile", "run"]);
  assert.equal(cached.result.compileCached, true);
  assert.deepEqual(seen[2].argv.slice(-3), ["-cp", "/build", "Main"]);
});

test("Python has no compile step to cache", async () => {
  const seen: ExecRequest[] = [];
  const room = roomWith([{ path: "a.py", content: "print(1)" }], "a.py");
  const executor = fakeExecutor({}, seen);

  const { result } = await run(room, executor);
  await run(room, executor);

  assert.deepEqual(steps(seen), ["run", "run"]);
  assert.equal(result.compileCached, undefined);
  assert.doesNotMatch(result.output, cachedLine);
});

test("Rust builds are reused until a file rustc read, or the set of .rs files, changes", async () => {
  const seen: ExecRequest[] = [];
  const room = roomWith(
    [
      { path: "A/main.rs", content: "mod helper;\nfn main() { helper::go(); }\n" },
      { path: "A/helper.rs", content: "pub fn go() {}\n" },
      { path: "A/1.in", content: "1\n" },
    ],
    "A/main.rs"
  );
  const executor = fakeExecutor({}, seen);

  await run(room, executor);
  edit(room, "A/1.in", "2\n");
  const cached = await run(room, executor);
  edit(room, "A/helper.rs", "pub fn go() { println!(); }\n");
  await run(room, executor);
  edit(room, "A/other.rs", "pub fn x() {}\n");
  await run(room, executor);

  assert.deepEqual(steps(seen), ["compile", "run", "run", "compile", "run", "compile", "run"]);
  assert.equal(cached.result.compileCached, true);
});

test("a Go build depends only on its own file", async () => {
  const seen: ExecRequest[] = [];
  const room = roomWith(
    [
      { path: "A/sol.go", content: "package main\nfunc main() {}\n" },
      { path: "A/gen.go", content: "package main\nfunc main() {}\n" },
    ],
    "A/sol.go"
  );
  const executor = fakeExecutor({}, seen);

  await run(room, executor);
  edit(room, "A/gen.go", "package main\nfunc main() { println() }\n");
  const cached = await run(room, executor);
  edit(room, "A/sol.go", "package main\nfunc main() { println() }\n");
  await run(room, executor);

  assert.deepEqual(steps(seen), ["compile", "run", "run", "compile", "run"]);
  assert.equal(cached.result.compileCached, true);
});

test("Free Pascal builds are reused until a Pascal source or include file changes", async () => {
  const seen: ExecRequest[] = [];
  const room = roomWith(
    [
      { path: "A/main.pas", content: "program a; uses util; begin end." },
      { path: "A/util.pas", content: "unit util; interface implementation end." },
      { path: "A/1.in", content: "1\n" },
    ],
    "A/main.pas"
  );
  const executor = fakeExecutor({}, seen);

  await run(room, executor);
  edit(room, "A/1.in", "2\n");
  const cached = await run(room, executor);
  edit(room, "A/util.pas", "unit util; interface implementation begin end.");
  await run(room, executor);
  edit(room, "A/defs.inc", "{ new include file }");
  await run(room, executor);

  assert.deepEqual(steps(seen), ["compile", "run", "run", "compile", "run", "compile", "run"]);
  assert.equal(cached.result.compileCached, true);
});

test("dropping a room deletes its kept builds", async () => {
  const seen: ExecRequest[] = [];
  const room = cppRoom();
  const executor = fakeExecutor({}, seen);

  await run(room, executor);
  assert.equal(fs.existsSync(seen[1].buildDir), true);

  testCache.dropRoom(room);
  assert.equal(fs.existsSync(seen[1].buildDir), false);

  await run(room, executor);
  assert.deepEqual(steps(seen), ["compile", "run", "compile", "run"]);
});

test("builds are never shared between rooms", async () => {
  const seen: ExecRequest[] = [];
  const executor = fakeExecutor({}, seen);

  await run(cppRoom(), executor);
  await run(cppRoom(), executor);

  assert.deepEqual(steps(seen), ["compile", "run", "compile", "run"]);
});

test("buildProgram hands back a program to run as often as needed", async () => {
  const workspaceDir = fs.mkdtempSync(path.join(scratch, "ws-"));
  const job = fs.mkdtempSync(path.join(scratch, "job-"));
  const files = [{ path: "main.cpp", content: "int main(){}" }];
  const cache = createBuildCache({ root: path.join(scratch, "program-cache") });
  const room = {};

  fs.writeFileSync(path.join(workspaceDir, "main.cpp"), files[0].content);

  const request = {
    executor: fakeExecutor({}),
    limits,
    language: "cpp" as const,
    sourcePath: "main.cpp",
    files,
    workspaceDir,
    jobDir: job,
    cache: { store: cache, room },
  };
  const first = await buildProgram(request);
  const second = await buildProgram(request);

  assert.equal(first.ok && first.program.compile, "compiled");
  assert.equal(second.ok && second.program.compile, "cached");
  assert.ok(first.ok && second.ok);
  assert.deepEqual(second.program.run.argv, ["/build/program"]);

  // While a program is in use, dropping the room keeps its directory.
  cache.dropRoom(room);
  assert.equal(fs.existsSync(second.program.buildDir), true);
  first.program.release();
  second.program.release();
  second.program.release();
  assert.equal(fs.existsSync(second.program.buildDir), false);
});

test("dependency files are parsed as GCC writes them", () => {
  assert.deepEqual(
    parseDependencyFile(
      "/build/program: /box/A/main.cpp \\\n /box/A/x.h \\\n /box/A/sub\\ dir/y\\#1$$z.h \\\n /box/A/../inc/z.h\n"
    ),
    ["/box/A/main.cpp", "/box/A/x.h", "/box/A/sub dir/y#1$z.h", "/box/A/../inc/z.h"]
  );
  assert.deepEqual(parseDependencyFile("/build/program: /box/a.c\r\n\r\n"), ["/box/a.c"]);

  for (const unreadable of [
    "",
    "/build/program:\n",
    "/build/program /box/a.c\n",
    "/build/program: /box/a$b.h\n",
    "/build/program: /box/a\\b.h\n",
    "/build/program: /box/a.c # comment\n",
    "/build/program: /box/a.c\n/box/a.c:\n",
  ]) {
    assert.equal(parseDependencyFile(unreadable), null, JSON.stringify(unreadable));
  }
});

test("rustc's dependency list is read: both rules, the empty rules and its comments", () => {
  const written = [
    "/build/program.d: /box/A/main.rs /box/A/helper.rs /box/A/data\\ file.txt",
    "",
    "/build/program: /box/A/main.rs /box/A/helper.rs /box/A/data\\ file.txt",
    "",
    "/box/A/main.rs:",
    "/box/A/helper.rs:",
    "/box/A/data\\ file.txt:",
    "",
    "# env-dep:HOME=/tmp",
    "",
  ].join("\n");

  assert.deepEqual(parseRustDependencyFile(written), [
    "/box/A/main.rs",
    "/box/A/helper.rs",
    "/box/A/data file.txt",
  ]);

  for (const unreadable of ["", "not a make rule\n", "/box/a.rs:\n", "/build/p: /box/a#b.rs\n", "#env-dep:X\n"]) {
    assert.equal(parseRustDependencyFile(unreadable), null, JSON.stringify(unreadable));
  }
});

test("only names a compile could pick up count as C and C++ files", () => {
  for (const name of ["A/x.h", "A/X.HPP", "main.cpp", "a.c", "lib/t.tcc", "A/vector"]) {
    assert.equal(isCFamilyPath(name), true, name);
  }

  for (const name of ["A/2.in", "A/1.ans", "notes.txt", "Main.java", "a.py"]) {
    assert.equal(isCFamilyPath(name), false, name);
  }
});

function keptBuild(files: FileItem[]): KeptBuild {
  return {
    inputs: {
      hashes: new Map(files.map((file) => [file.path, hashContent(file.content)])),
      watches: isCFamilyPath,
      watchedPaths: watchedPaths(files, isCFamilyPath),
    },
    javaClassName: "",
  };
}

function buildDirOf(cache: BuildCache, bytes: number): string {
  const dir = cache.createDir();

  fs.writeFileSync(path.join(dir, "program"), Buffer.alloc(bytes));
  return dir;
}

test("the cache keeps a few builds per room and a bounded total size", () => {
  const cache = createBuildCache({
    root: path.join(scratch, "capped-cache"),
    maxEntriesPerRoom: 2,
    maxBytes: 1000,
  });
  const files = [{ path: "a.cpp", content: "int main(){}" }];
  const roomA = {};
  const roomB = {};
  const keep = (room: object, key: string, bytes: number) => {
    const lease = cache.store(room, key, buildDirOf(cache, bytes), keptBuild(files));

    lease?.release();
    return lease;
  };

  const a1 = keep(roomA, "a1", 100);
  keep(roomA, "a2", 100);
  keep(roomA, "a3", 100);

  assert.equal(cache.lookup(roomA, "a1", files), null, "the room's oldest build made way");
  assert.equal(fs.existsSync(a1?.dir || ""), false);
  assert.equal(cache.lookup(roomB, "a2", files), null, "another room sees nothing");

  const a2 = cache.lookup(roomA, "a2", files);

  assert.ok(a2, "still kept");
  // a2 is older than a3 now, but in use: the size cap must remove a3 instead.
  keep(roomB, "b1", 850);
  assert.equal(cache.lookup(roomA, "a3", files), null);
  assert.equal(fs.existsSync(a2.dir), true);
  a2.release();
  assert.equal(cache.totalBytes, 950);

  assert.equal(keep(roomB, "huge", 1001), null, "larger than the whole cache");
  assert.equal(cache.totalBytes, 950, "and nothing was removed for it");
});

test("a kept build is checked against the current files", () => {
  const cache = createBuildCache({ root: path.join(scratch, "checked-cache") });
  const room = {};
  const files = [
    { path: "main.cpp", content: "#include \"x.h\"" },
    { path: "x.h", content: "int x;" },
  ];

  cache.store(room, "k", buildDirOf(cache, 10), keptBuild(files))?.release();

  const hit = cache.lookup(room, "k", [...files, { path: "1.in", content: "5" }]);

  assert.ok(hit);
  hit.release();
  assert.equal(cache.lookup(room, "k", [files[0], { path: "x.h", content: "int y;" }]), null);
  assert.equal(cache.entryCount, 0, "a stale build is removed when found");
  assert.equal(fs.existsSync(hit.dir), false);
});

test("startup removes builds of servers that are gone, not of running ones", () => {
  const base = fs.mkdtempSync(path.join(scratch, "cache-base-"));
  const exited = spawnSync(process.execPath, ["-e", ""]).pid;
  const live = String(process.ppid);

  for (const name of [String(process.pid), String(exited), live, "junk"]) {
    fs.mkdirSync(path.join(base, name, "build-1"), { recursive: true });
  }

  sweepBuildCacheBase(base);

  assert.deepEqual(fs.readdirSync(base), [live]);
});

// --- direct executor with real processes ------------------------------------------

const direct = new DirectExecutor();

function directRequest(code: string, overrides: Partial<ExecRequest> = {}): ExecRequest {
  const runDir = fs.mkdtempSync(path.join(scratch, "direct-"));
  const file = path.join(runDir, "prog.py");

  fs.writeFileSync(file, code);

  return {
    step: "run",
    argv: [python, file],
    cwd: runDir,
    limits: { ...limits.run, cpuMs: 1000, wallMs: 1000 },
    workspaceDir: runDir,
    buildDir: runDir,
    logDir: runDir,
    ...overrides,
  };
}

test("direct executor cuts off runaway output", { skip: !hasPython }, async () => {
  const result = await direct.exec(
    directRequest("import sys\nwhile True:\n    sys.stdout.write('y' * 4096)\n", {
      limits: { ...limits.run, outputBytes: 10_000 },
    })
  );

  assert.equal(result.verdict, "output_limit");
  assert.equal(result.outputTruncated, true);
  assert.equal(result.stdout.length, 10_000);
});

test("direct executor stops a program that runs too long", { skip: !hasPython }, async () => {
  const result = await direct.exec(directRequest("import time\ntime.sleep(30)\n"));

  assert.equal(result.verdict, "time_limit");
  assert.equal(result.wallTimeMs < 5000, true);
});

test("a program that ignores a large stdin does not crash the server", { skip: !hasPython }, async () => {
  const result = await direct.exec(
    directRequest("print('done')\n", { stdin: "z".repeat(4 * 1024 * 1024) })
  );

  assert.equal(result.verdict, "ok");
  assert.match(result.stdout, /done/);
});

test("direct executor stops a sleeping program and its children within a second", { skip: !hasPython }, async () => {
  const request = directRequest(
    [
      "import subprocess, sys, time",
      // A child that would keep the output pipe open if it outlived the stop.
      "subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'])",
      "print('started', flush=True)",
      "open('ready', 'w').close()",
      "time.sleep(30)",
    ].join("\n"),
    { limits: { ...limits.run, cpuMs: 30_000, wallMs: 30_000 } }
  );
  const stop = new AbortController();
  const pending = direct.exec({ ...request, signal: stop.signal });
  const ready = path.join(request.cwd, "ready");

  for (let waited = 0; !fs.existsSync(ready); waited += 20) {
    assert.ok(waited < 15_000, "the program started");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  const stoppedAt = Date.now();

  stop.abort();

  const result = await pending;

  assert.ok(Date.now() - stoppedAt < 1000, `stopped after ${Date.now() - stoppedAt} ms`);
  assert.equal(result.stopped, true);
  assert.equal(result.verdict, "runtime_error");
  assert.equal(result.stdout, "started\n", "what it printed before the stop is kept");
});

test("direct executor starts nothing for a request that is already stopped", { skip: !hasPython }, async () => {
  const request = directRequest("open('ran', 'w').close()\n");
  const stop = new AbortController();

  stop.abort();

  const result = await direct.exec({ ...request, signal: stop.signal });

  assert.equal(result.stopped, true);
  assert.equal(result.wallTimeMs, 0);
  assert.equal(fs.existsSync(path.join(request.cwd, "ran")), false);
});

test("direct executor passes on what a program prints while it runs", { skip: !hasPython }, async () => {
  const chunks: Array<{ stream: string; text: string; at: number }> = [];
  const startedAt = Date.now();
  const result = await direct.exec(
    directRequest(
      [
        "import sys, time",
        "for step in range(3):",
        "    print('step', step, flush=True)",
        "    time.sleep(0.3)",
        "print('to stderr', file=sys.stderr, flush=True)",
        // A character whose bytes arrive in two reads.
        "sys.stdout.buffer.write(b'\\xc3'); sys.stdout.flush(); time.sleep(0.2)",
        "sys.stdout.buffer.write(b'\\xa9 done\\n'); sys.stdout.flush()",
      ].join("\n"),
      {
        limits: { ...limits.run, cpuMs: 10_000, wallMs: 10_000 },
        onOutput: (stream, text) => chunks.push({ stream, text, at: Date.now() - startedAt }),
      }
    )
  );

  assert.equal(result.verdict, "ok", result.stderr);
  assert.equal(result.stdout, "step 0\nstep 1\nstep 2\né done\n");

  const stdout = chunks.filter((chunk) => chunk.stream === "stdout");

  assert.equal(stdout.map((chunk) => chunk.text).join(""), result.stdout, "nothing is lost or doubled");
  assert.equal(
    chunks.filter((chunk) => chunk.stream === "stderr").map((chunk) => chunk.text).join(""),
    "to stderr\n"
  );
  assert.equal(chunks.some((chunk) => chunk.text.includes("�")), false, "no character was cut in half");
  assert.ok(stdout.length >= 3, `the steps arrived separately: ${JSON.stringify(stdout)}`);
  assert.equal(stdout[0].text, "step 0\n");
  assert.ok(
    result.wallTimeMs - stdout[0].at >= 600,
    `the first step arrived ${stdout[0].at} ms in, long before the end at ${result.wallTimeMs} ms`
  );
});

test("direct executor reports a missing command as a system error", async () => {
  const result = await direct.exec({
    step: "compile",
    argv: ["definitely-not-a-real-compiler-xyz"],
    cwd: scratch,
    limits: limits.compile,
    workspaceDir: scratch,
    buildDir: scratch,
    logDir: scratch,
  });

  assert.equal(result.verdict, "system_error");
  assert.match(result.systemError || "", /Failed to start/);
});

test("a real run writes output files back but never the compiled binary", { skip: !hasCommand("g++") }, async () => {
  const room = roomWith(
    [
      {
        path: "A/main.cpp",
        content:
          '#include <cstdio>\nint main(){ FILE* f = fopen("answer.out", "w"); fputs("99\\n", f); fclose(f); puts("ok"); }\n',
      },
    ],
    "A/main.cpp"
  );
  const { result } = await run(room, direct);

  assert.equal(result.status, "ok", result.output);
  assert.equal(room.files.find((f) => f.path === "A/answer.out")?.content, "99\n");
  assert.deepEqual(room.files.map((f) => f.path).sort(), ["A/answer.out", "A/main.cpp"]);
});

test(
  "a precompiled bits/stdc++.h is built with the compile's flags, and compiles use it",
  { skip: !hasCommand("g++") || process.platform === "win32", timeout: 180_000 },
  async () => {
    const dir = fs.mkdtempSync(path.join(scratch, "real-pch-"));
    const source =
      "#include <bits/stdc++.h>\nint main() { long long a, b; std::cin >> a >> b; std::cout << a + b << '\\n'; }\n";

    try {
      const gch = buildPrecompiledHeader(dir);

      assert.equal(gch, path.join(dir, "cpp17-release", "bits", "stdc++.h.gch"));

      await withPchDir(dir, async () => {
        const ws = fs.mkdtempSync(path.join(scratch, "pch-ws-"));
        const command = compileCommand({
          ...context({ sandboxed: false, join: path.join }),
          sourcePath: path.join(ws, "main.cpp"),
          buildDir: ws,
          pchDir: findPrecompiledHeader(CPP_PROFILE),
        });
        const [compiler, ...args] = command?.argv || [];

        fs.writeFileSync(path.join(ws, "main.cpp"), source);

        // -H lists the headers a compile reads; "!" marks a precompiled one it used.
        const compiled = spawnSync(compiler, [...args, "-H"], { encoding: "utf8" });

        assert.equal(compiled.status, 0, compiled.stderr);
        assert.equal(
          compiled.stderr.split("\n").includes(`! ${gch}`),
          true,
          compiled.stderr.slice(0, 2000)
        );

        // Through the runner, and the build is still kept.
        const room = roomWith([{ path: "main.cpp", content: source }], "main.cpp", {
          consoleInput: "2 5\n",
        });
        const first = await run(room, direct);
        const second = await run(room, direct);

        assert.equal(first.result.stdout.trim(), "7", first.result.output);
        assert.equal(second.result.compileCached, true, second.result.output);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
);
