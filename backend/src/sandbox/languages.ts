import fs from "fs";
import path from "path";

export type SupportedLanguage = "cpp" | "c" | "python" | "java" | "kotlin";

export function getLanguageFromPath(
  filePath: string
): SupportedLanguage | null {
  if (filePath.endsWith(".cpp")) return "cpp";
  if (filePath.endsWith(".c")) return "c";
  if (filePath.endsWith(".py")) return "python";
  if (filePath.endsWith(".java")) return "java";
  if (filePath.endsWith(".kt")) return "kotlin";

  return null;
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

export const CPP_PROFILE: CppProfile = {
  name: "cpp17-release",
  flags: ["-std=c++17", "-O2", "-Wall"],
};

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
        ...CPP_PROFILE.flags,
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
        "-O2",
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

  return null;
}

export function runCommand(
  context: LanguageContext,
  javaClassName: string
): Command {
  const { language, sourcePath, buildDir } = context;

  if (language === "python") {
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

  return { argv: [programPath(context)] };
}
