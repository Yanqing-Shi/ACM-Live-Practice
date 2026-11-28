import fs from "fs";
import path from "path";
import type { BuildMode, CppStandard, PythonImpl, RunConfig } from "../protocol";
import { JS_PRELUDE_URL } from "./jsPrelude";

export type SupportedLanguage =
  | "cpp"
  | "c"
  | "python"
  | "java"
  | "kotlin"
  | "javascript"
  | "perl"
  | "ruby"
  | "php"
  | "pike"
  | "pascal"
  | "rust"
  | "go";

/**
 * The file endings that can be run, and their languages. The order is the
 * order a helper program such as `gen.*` is looked for: the first one that
 * exists wins.
 */
export const LANGUAGE_EXTENSIONS: ReadonlyArray<readonly [string, SupportedLanguage]> = [
  ["cpp", "cpp"],
  ["c", "c"],
  ["py", "python"],
  ["java", "java"],
  ["kt", "kotlin"],
  ["js", "javascript"],
  ["pl", "perl"],
  ["rb", "ruby"],
  ["php", "php"],
  ["pike", "pike"],
  ["pas", "pascal"],
  ["rs", "rust"],
  ["go", "go"],
];

/** The endings of `LANGUAGE_EXTENSIONS`, without the dot, in the same order. */
export const PROGRAM_EXTENSIONS: readonly string[] = LANGUAGE_EXTENSIONS.map(([extension]) => extension);

/**
 * The Rust edition programs are compiled as. Codeforces offers 2021 and
 * 2024. Code written for 2024 almost always compiles as 2021, while 2021
 * code that indexes a `static mut` array, common in contest code, is an
 * error under 2024.
 */
export const RUST_EDITION = "2021";

/** The C++ standards a room can choose, oldest first. GCC 11 and newer know them all. */
export const CPP_STANDARDS: readonly CppStandard[] = ["17", "20", "23"];

export const BUILD_MODES: readonly BuildMode[] = ["release", "debug"];

export const PYTHON_IMPLS: readonly PythonImpl[] = ["cpython", "pypy"];

/** What a room's run settings are until someone changes them: how runs worked before there were any. */
export const DEFAULT_RUN_CONFIG: Readonly<RunConfig> = Object.freeze({
  cppStandard: "17",
  buildMode: "release",
  pythonImpl: "cpython",
});

/**
 * What a debug build compiles with instead of `-O2`: line numbers, light
 * optimisation that keeps them accurate, and the sanitizers. The first
 * error ends the program (`-fno-sanitize-recover`), so it is a runtime error
 * with the report on stderr instead of a run that carries on.
 */
const SANITIZER_FLAGS = ["-O1", "-g", "-fsanitize=address,undefined", "-fno-sanitize-recover=all"];

/**
 * How a debug build's sanitizers behave. LeakSanitizer is off: it needs
 * ptrace, which the sandbox's seccomp policy denies, and a contest program
 * may end without freeing its memory. UBSan also prints where it stopped.
 */
const SANITIZER_ENV: Readonly<Record<string, string>> = {
  ASAN_OPTIONS: "detect_leaks=0",
  UBSAN_OPTIONS: "print_stacktrace=1",
};

function buildModeFlags(mode: BuildMode, language: "c" | "cpp"): string[] {
  if (mode === "release") return ["-O2"];

  // libstdc++'s checked mode reports a bad index or iterator by name.
  return language === "cpp" ? [...SANITIZER_FLAGS, "-D_GLIBCXX_DEBUG"] : SANITIZER_FLAGS;
}

/** Whether programs in this language are built with the sanitizers under these settings. */
export function usesSanitizers(
  language: SupportedLanguage,
  config: RunConfig = DEFAULT_RUN_CONFIG
): boolean {
  return (language === "c" || language === "cpp") && config.buildMode === "debug";
}

export function getLanguageFromPath(
  filePath: string
): SupportedLanguage | null {
  const extension = filePath.slice(filePath.lastIndexOf(".") + 1);

  if (!filePath.includes(".")) return null;

  return LANGUAGE_EXTENSIONS.find(([known]) => known === extension)?.[1] ?? null;
}

export type Command = {
  argv: string[];
  env?: Record<string, string>;
};

export type LanguageContext = {
  language: SupportedLanguage;
  /** Source file as the program sees it. */
  sourcePath: string;
  /** Build directory as the program sees it. */
  buildDir: string;
  /** Path separator of the program's view ("/" inside the sandbox). */
  join: (...parts: string[]) => string;
  sandboxed: boolean;
  platform: NodeJS.Platform;
  /** Memory limit of the run step, used to size the JVM heap. */
  runMemoryMb: number;
  /**
   * Include directory with a precompiled `bits/stdc++.h` for the C++ flags,
   * as the compiler sees it (see `findPrecompiledHeader`). Null when none.
   */
  pchDir?: string | null;
  /**
   * Go's precompiled standard library (see `findGoLibrary`), as the compiler
   * sees it. Null when none was built; a sandboxed compile then still uses
   * the image's path.
   */
  goDir?: string | null;
  /** The room's run settings; the defaults when omitted. */
  config?: RunConfig;
};

/**
 * A named set of C++ compiler flags. GCC uses a precompiled header only if it
 * was built with exactly the flags of the compile, and silently ignores it
 * otherwise, so compiles and the precompiled header both take them from here.
 */
export type CppProfile = {
  /** Names the precompiled header's directory. */
  name: string;
  flags: readonly string[];
};

/**
 * The C++ flags for a room's run settings. Each combination has a name of
 * its own, so precompiled headers of different settings live side by side.
 */
export function cppProfile(config: RunConfig = DEFAULT_RUN_CONFIG): CppProfile {
  return {
    name: `cpp${config.cppStandard}-${config.buildMode}`,
    flags: [`-std=c++${config.cppStandard}`, ...buildModeFlags(config.buildMode, "cpp"), "-Wall"],
  };
}

/** The profile of the default settings, which the Docker image precompiles a header for. */
export const CPP_PROFILE: CppProfile = cppProfile();

/** Every C++ profile a room can choose, the default first. */
export function allCppProfiles(): CppProfile[] {
  return BUILD_MODES.flatMap((buildMode) =>
    CPP_STANDARDS.map((cppStandard) => cppProfile({ ...DEFAULT_RUN_CONFIG, cppStandard, buildMode }))
  );
}

const LANGUAGE_NAMES: Record<SupportedLanguage, string> = {
  cpp: "C++",
  c: "C",
  python: "Python",
  java: "Java",
  kotlin: "Kotlin",
  javascript: "JavaScript",
  perl: "Perl",
  ruby: "Ruby",
  php: "PHP",
  pike: "Pike",
  pascal: "Free Pascal",
  rust: "Rust",
  go: "Go",
};

/**
 * How the output names what a program ran as: the language and the run
 * settings that apply to it, such as "C++20, debug".
 */
export function describeProfile(
  language: SupportedLanguage,
  config: RunConfig = DEFAULT_RUN_CONFIG
): string {
  if (language === "cpp") return `C++${config.cppStandard}, ${config.buildMode}`;
  if (language === "c") return `C, ${config.buildMode}`;
  if (language === "python") return config.pythonImpl === "pypy" ? "PyPy" : "CPython";
  if (language === "rust") return `Rust ${RUST_EDITION}`;

  return LANGUAGE_NAMES[language];
}

/** Where the image keeps precompiled headers: under /usr, which the jail mounts. */
export const DEFAULT_PCH_DIR = "/usr/local/lib/icpc-pch";

type Env = Record<string, string | undefined>;

/** Holds `<profile>/bits/stdc++.h.gch` for each profile that has one. */
export function pchRoot(env: Env = process.env): string {
  return env.ICPC_PCH_DIR ? path.resolve(env.ICPC_PCH_DIR) : DEFAULT_PCH_DIR;
}

/**
 * The include directory with a precompiled `bits/stdc++.h` for the profile,
 * or null when none was built (on a development machine, for example).
 */
export function findPrecompiledHeader(
  profile: CppProfile,
  env: Env = process.env
): string | null {
  const dir = path.join(pchRoot(env), profile.name);

  return fs.existsSync(path.join(dir, "bits", "stdc++.h.gch")) ? dir : null;
}

/** How `buildPch.ts` precompiles `header` into `output` for the profile. */
export function precompileCommand(
  profile: CppProfile,
  header: string,
  output: string
): string[] {
  return ["g++", ...profile.flags, "-x", "c++-header", header, "-o", output];
}

/**
 * Where the image keeps Go's standard library, compiled once when the image
 * is built (see the Dockerfile): `importcfg` lists each package's compiled
 * file, and `tool` links to the directory of Go's compiler and linker.
 * `go build` cannot run in the jail: it needs a writable build cache, and a
 * fresh one would compile the runtime and `fmt` again for every program.
 */
export const DEFAULT_GO_LIBRARY_DIR = "/usr/local/lib/icpc-go";

export function goLibraryRoot(env: Env = process.env): string {
  return env.ICPC_GO_DIR ? path.resolve(env.ICPC_GO_DIR) : DEFAULT_GO_LIBRARY_DIR;
}

/** The directory of Go's precompiled standard library, or null when there is none. */
export function findGoLibrary(env: Env = process.env): string | null {
  const dir = goLibraryRoot(env);

  return fs.existsSync(path.join(dir, "importcfg")) ? dir : null;
}

/**
 * Compiles, then links, a single-file Go program against the precompiled
 * standard library. One shell runs both, since a build step is one process;
 * the paths are passed as arguments, so none is ever parsed as shell code.
 */
const GO_COMPILE_AND_LINK =
  '"$0" -p main -importcfg "$1" -pack -o "$2" "$3" && "$4" -importcfg "$1" -buildmode=exe -o "$5" "$2"';

/**
 * Free Pascal's units in the image (Debian's packaging), given explicitly
 * because the jail does not see the compiler's configuration under /etc.
 * The compiler fills in `$fpcversion` and `$fpctarget` itself; Debian's
 * library directory is named after the machine (`x86_64-linux-gnu`).
 */
function fpcSandboxArgs(): string[] {
  const libDir = `/usr/lib/${process.arch === "arm64" ? "aarch64" : "x86_64"}-linux-gnu`;

  return ["-n", `-Fu${libDir}/fpc/$fpcversion/units/$fpctarget/*`, `-Fl${libDir}`];
}

function tool(context: LanguageContext, name: string): string {
  // Inside the sandbox there is no PATH lookup we want to rely on.
  return context.sandboxed ? `/usr/bin/${name}` : name;
}

function programPath(context: LanguageContext): string {
  const name =
    !context.sandboxed && context.platform === "win32" ? "program.exe" : "program";

  return context.join(context.buildDir, name);
}

/**
 * Written by C and C++ compiles next to the program: the files the compiler
 * read, in make's syntax. It decides whether a cached build is still valid.
 */
export const DEPENDENCY_FILE = "program.d";

function dependencyFileArgs(context: LanguageContext): string[] {
  // -MMD leaves out system headers, which cannot change while the server runs.
  return ["-MMD", "-MF", context.join(context.buildDir, DEPENDENCY_FILE)];
}

function precompiledHeaderArgs(context: LanguageContext): string[] {
  // With -Winvalid-pch a header GCC cannot use is reported, not just skipped.
  return context.pchDir ? ["-I", context.pchDir, "-Winvalid-pch"] : [];
}

function jvmFlags(context: LanguageContext): string[] {
  if (!context.sandboxed) {
    return [];
  }

  // Leave headroom under the cgroup limit for metaspace, code cache and
  // thread stacks, or the kernel kills the JVM before it can report anything.
  const heapMb = Math.max(32, context.runMemoryMb - 96);

  return ["-XX:+UseSerialGC", "-Xss64m", `-Xmx${heapMb}m`];
}

export function compileCommand(context: LanguageContext): Command | null {
  const { language, sourcePath, buildDir } = context;

  if (language === "cpp") {
    return {
      argv: [
        tool(context, "g++"),
        sourcePath,
        ...cppProfile(context.config).flags,
        ...precompiledHeaderArgs(context),
        "-o",
        programPath(context),
        ...dependencyFileArgs(context),
      ],
    };
  }

  if (language === "c") {
    return {
      argv: [
        tool(context, "gcc"),
        sourcePath,
        ...buildModeFlags((context.config ?? DEFAULT_RUN_CONFIG).buildMode, "c"),
        "-Wall",
        "-o",
        programPath(context),
        ...dependencyFileArgs(context),
      ],
    };
  }

  if (language === "java") {
    return {
      argv: [
        tool(context, "javac"),
        ...(context.sandboxed ? ["-J-Xmx384m", "-J-XX:+UseSerialGC", "-proc:none"] : []),
        "-d",
        buildDir,
        sourcePath,
      ],
    };
  }

  if (language === "kotlin") {
    const jar = context.join(buildDir, "program.jar");
    const args = [sourcePath, "-include-runtime", "-d", jar];

    if (context.sandboxed) {
      return {
        argv: ["/opt/kotlinc/bin/kotlinc", ...args],
        env: { JAVA_OPTS: "-Xmx512m -XX:+UseSerialGC" },
      };
    }

    if (context.platform === "win32") {
      return { argv: ["cmd.exe", "/d", "/s", "/c", "kotlinc.bat", ...args] };
    }

    return { argv: ["kotlinc", ...args] };
  }

  if (language === "rust") {
    // The dependency list names every file the compiler read, modules and
    // include_str! files too, so a kept build is checked like a C++ one.
    // --out-dir keeps rustc's temporary files out of the current directory,
    // the workspace, which is read-only while compiling.
    return {
      argv: [
        tool(context, "rustc"),
        `--edition=${RUST_EDITION}`,
        "-O",
        "--out-dir",
        buildDir,
        `--emit=link=${programPath(context)},dep-info=${context.join(buildDir, DEPENDENCY_FILE)}`,
        sourcePath,
      ],
    };
  }

  if (language === "go") {
    const goDir = context.goDir ?? (context.sandboxed ? DEFAULT_GO_LIBRARY_DIR : null);

    if (goDir) {
      return {
        argv: [
          "/bin/sh",
          "-c",
          GO_COMPILE_AND_LINK,
          context.join(goDir, "tool", "compile"),
          context.join(goDir, "importcfg"),
          context.join(buildDir, "main.a"),
          sourcePath,
          context.join(goDir, "tool", "link"),
          programPath(context),
        ],
      };
    }

    // On a development machine without the precompiled library: go build,
    // with the machine's own build cache. Never fetch another toolchain.
    return { argv: ["go", "build", "-o", programPath(context), sourcePath], env: { GOTOOLCHAIN: "local" } };
  }

  if (language === "pascal") {
    return {
      argv: [
        tool(context, "fpc"),
        ...(context.sandboxed ? fpcSandboxArgs() : []),
        "-O2",
        // Errors and warnings only, without the banner and progress lines.
        "-vew",
        "-l-",
        // Object files go next to the program: the workspace is read-only
        // while compiling.
        `-FU${buildDir}`,
        `-o${programPath(context)}`,
        sourcePath,
      ],
    };
  }

  return null;
}

export function runCommand(
  context: LanguageContext,
  javaClassName: string
): Command {
  const { language, sourcePath, buildDir } = context;

  if (language === "python") {
    // /usr/bin/pypy3 in the jail; whatever PATH finds on a development machine.
    if ((context.config ?? DEFAULT_RUN_CONFIG).pythonImpl === "pypy") {
      return { argv: [tool(context, "pypy3"), sourcePath] };
    }

    const python =
      !context.sandboxed && context.platform === "win32" ? "python" : "python3";

    return { argv: [tool(context, python), sourcePath] };
  }

  if (language === "java") {
    return {
      argv: [tool(context, "java"), ...jvmFlags(context), "-cp", buildDir, javaClassName],
    };
  }

  if (language === "kotlin") {
    return {
      argv: [
        tool(context, "java"),
        ...jvmFlags(context),
        "-jar",
        context.join(buildDir, "program.jar"),
      ],
    };
  }

  if (language === "javascript") {
    // The server's own Node, which the jail sees through its /usr mount
    // (the image's is /usr/local/bin/node). The prelude adds Codeforces'
    // V8 functions, readline(), print() and write().
    return { argv: [process.execPath, "--import", JS_PRELUDE_URL, sourcePath] };
  }

  if (language === "perl") return { argv: [tool(context, "perl"), sourcePath] };

  if (language === "ruby") return { argv: [tool(context, "ruby"), sourcePath] };

  if (language === "php") {
    // No php.ini, here or in the jail, so both behave the same. PHP's own
    // memory limit (128 MB by default) is lifted: the run's limit applies.
    // Errors go to stderr, not into the output that is compared.
    return {
      argv: [
        tool(context, "php"),
        "-n",
        "-d",
        "memory_limit=-1",
        "-d",
        "display_errors=stderr",
        sourcePath,
      ],
    };
  }

  if (language === "pike") return { argv: [tool(context, "pike"), sourcePath] };

  return usesSanitizers(language, context.config)
    ? { argv: [programPath(context)], env: { ...SANITIZER_ENV } }
    : { argv: [programPath(context)] };
}
