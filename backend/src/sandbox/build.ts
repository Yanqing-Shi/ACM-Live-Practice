import fs from "fs";
import path from "path";
import type { FileItem, RunConfig } from "../protocol";
import { readRegularFile } from "../workspace";
import {
  hashContent,
  watchedPaths,
  type BuildCache,
  type BuildInputs,
} from "./buildCache";
import type { ExecResult, Executor, ExecutorPaths } from "./executor";
import {
  compileCommand,
  cppProfile,
  DEPENDENCY_FILE,
  findGoLibrary,
  findPrecompiledHeader,
  pchRoot,
  runCommand,
  usesSanitizers,
  type Command,
  type LanguageContext,
  type SupportedLanguage,
} from "./languages";
import { runStepLimits, type RunnerLimits, type StepLimits } from "./limits";

export type BuildRequest = {
  executor: Executor;
  limits: RunnerLimits;
  language: SupportedLanguage;
  /** Workspace path of the file to build, such as `A/main.cpp`. */
  sourcePath: string;
  /** The files written to `workspaceDir`; they decide whether a kept build is still valid. */
  files: readonly FileItem[];
  /** Host directory with the room's files. */
  workspaceDir: string;
  /** Host directory of the job, never shown to programs: logs, and builds that are not kept. */
  jobDir: string;
  /** Keep the build for this room and reuse it while nothing it depends on changes. */
  cache?: { store: BuildCache; room: object };
  /** Stops the compile; it then fails with a result that has `stopped`. */
  signal?: AbortSignal;
  /** The room's run settings; the defaults when omitted. */
  config?: RunConfig;
};

export type BuiltProgram = {
  /** Host directory with the program. Runs mount it read-only. */
  buildDir: string;
  /** How to run the program, with paths as it sees them in this job's workspace. */
  run: Command;
  /** What each run of it may use: a debug build gets more (see `runStepLimits`). */
  limits: StepLimits;
  /** "cached" when a kept build was reused; "none" when the language has no compile step. */
  compile: "compiled" | "cached" | "none";
  /** Call once the program is no longer run: its directory is deleted unless the cache keeps it. */
  release(): void;
};

export type BuildOutcome =
  | { ok: true; program: BuiltProgram }
  /** The compile step's result: its verdict is not "ok", or it has `stopped`. */
  | { ok: false; compile: ExecResult };

/**
 * Directories whose files cannot change while the server runs: the system,
 * and the precompiled headers, which GCC lists when it falls back to the copy
 * of `bits/stdc++.h` kept next to them.
 */
function fixedDirs(): string[] {
  return ["/usr", pchRoot()];
}

/**
 * Names a C or C++ compile might pick up by name. Their mere presence can
 * change a build: a new `x.h` can shadow a header an include found elsewhere
 * before. Names without an extension count too, because of `#include "vector"`.
 */
const C_FAMILY_EXTENSIONS = new Set([
  ".c",
  ".cc",
  ".cpp",
  ".cxx",
  ".c++",
  ".h",
  ".hh",
  ".hpp",
  ".hxx",
  ".h++",
  ".inc",
  ".inl",
  ".ipp",
  ".tcc",
  ".tpp",
]);

const MAX_DEPENDENCY_FILE_BYTES = 1024 * 1024;

export function isCFamilyPath(workspacePath: string): boolean {
  const name = path.posix.basename(workspacePath);
  const dot = name.lastIndexOf(".");

  return dot <= 0 || C_FAMILY_EXTENSIONS.has(name.slice(dot).toLowerCase());
}

/**
 * The prerequisites of the single rule GCC writes with `-MMD`, or null when
 * the text is anything else. GCC escapes a space or tab in a name with a
 * backslash, `#` as `\#` and `$` as `$$`, and continues long lines with a
 * backslash before the newline. A backslash in a name itself is written in a
 * way this does not decode, so such a file is reported as unreadable.
 */
export function parseDependencyFile(text: string): string[] | null {
  const words: string[] = [];
  let word = "";
  let ruleEnded = false;

  const endWord = (): void => {
    if (word) {
      words.push(word);
      word = "";
    }
  };

  for (let index = 0; index < text.length; index++) {
    const char = text[index];

    if (char === " " || char === "\t") {
      endWord();
      continue;
    }

    if (char === "\n" || char === "\r") {
      endWord();
      ruleEnded = words.length > 0;
      continue;
    }

    // Only blank lines may follow the rule.
    if (ruleEnded) return null;

    if (char === "\\") {
      const next = text[index + 1];

      if (next === "\n" || (next === "\r" && text[index + 2] === "\n")) {
        endWord();
        index += next === "\n" ? 1 : 2;
        continue;
      }

      if (next !== " " && next !== "\t" && next !== "#") return null;

      word += next;
      index += 1;
      continue;
    }

    if (char === "$") {
      if (text[index + 1] !== "$") return null;

      word += "$";
      index += 1;
      continue;
    }

    // An unescaped `#` starts a comment, which GCC never writes.
    if (char === "#") return null;

    word += char;
  }

  endWord();

  const [target, ...prerequisites] = words;

  if (!target || target.length < 2 || !target.endsWith(":") || prerequisites.length === 0) {
    return null;
  }

  return prerequisites;
}

/**
 * The files rustc read, from the dependency list it writes with
 * `--emit=dep-info`: one rule for the list itself and one for the program,
 * both naming every source and include_str! file, then an empty rule per
 * file, and comment lines (`# env-dep:`) for environment variables read.
 * Null when the text is anything else. Each line is read like GCC's single
 * rule (see `parseDependencyFile`), so the same escapes apply.
 */
export function parseRustDependencyFile(text: string): string[] | null {
  const files = new Set<string>();

  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "" || line.startsWith("# ")) continue;

    const rule = parseDependencyFile(line);

    if (rule) {
      for (const file of rule) files.add(file);
      continue;
    }

    // An empty rule, such as "/box/main.rs:": a name and a colon, no prerequisites.
    if (!/^(?:[^\s\\]|\\[ #])+:$/.test(line)) return null;
  }

  return files.size > 0 ? [...files] : null;
}

/**
 * The workspace paths that can change a Rust build by merely existing: a new
 * `x.rs` can be the file `mod x;` loads, or make it ambiguous.
 */
function isRustPath(workspacePath: string): boolean {
  return workspacePath.endsWith(".rs");
}

/** The sources a Free Pascal compile can read: units and include files by name. */
function isPascalPath(workspacePath: string): boolean {
  return /\.(pas|pp|inc|lpr|dpr)$/i.test(workspacePath);
}

/** The workspace path of a file the compiler read, or null when it is outside the workspace. */
function toWorkspacePath(dependency: string, viewWorkspace: string): string | null {
  if (!dependency.startsWith("/")) return null;

  const normalized = path.posix.normalize(dependency);
  const prefix = viewWorkspace.endsWith("/") ? viewWorkspace : `${viewWorkspace}/`;

  return normalized.startsWith(prefix) ? normalized.slice(prefix.length) : null;
}

function isInFixedDir(dependency: string): boolean {
  const normalized = path.posix.normalize(dependency);

  return fixedDirs().some((dir) => normalized.startsWith(`${dir}/`));
}

/**
 * What a successful build depends on, or null when that cannot be known and
 * the build must not be kept.
 */
function describeInputs(
  language: SupportedLanguage,
  sourcePath: string,
  files: readonly FileItem[],
  buildDir: string,
  view: ExecutorPaths
): BuildInputs | null {
  if (language === "c" || language === "cpp" || language === "rust") {
    const raw = readRegularFile(
      path.join(buildDir, DEPENDENCY_FILE),
      MAX_DEPENDENCY_FILE_BYTES
    );
    const text = raw ? raw.toString("utf8") : null;
    const dependencies =
      text === null
        ? null
        : language === "rust"
          ? parseRustDependencyFile(text)
          : parseDependencyFile(text);

    if (!dependencies) return null;

    const contents = new Map(files.map((file) => [file.path, file.content]));
    const hashes = new Map<string, string>();

    for (const dependency of dependencies) {
      const workspacePath = toWorkspacePath(dependency, view.ws);

      if (workspacePath === null) {
        if (isInFixedDir(dependency)) continue;

        // Something outside the workspace that could change behind our back.
        return null;
      }

      const content = contents.get(workspacePath);

      if (content === undefined) return null;

      hashes.set(workspacePath, hashContent(content));
    }

    const watches = language === "rust" ? isRustPath : isCFamilyPath;

    return { hashes, watches, watchedPaths: watchedPaths(files, watches) };
  }

  if (language === "go") {
    // The compiler is given this one file and reads nothing else from the
    // workspace: the standard library comes from outside it.
    const source = files.find((file) => file.path === sourcePath);

    if (!source) return null;

    return {
      hashes: new Map([[sourcePath, hashContent(source.content)]]),
      watches: () => false,
      watchedPaths: [],
    };
  }

  // Without a dependency list, every source the compiler might read counts:
  // javac compiles other classes it finds next to the one it was given, and
  // Free Pascal finds units and include files by name.
  const extension = language === "java" ? ".java" : ".kt";
  const watches =
    language === "pascal"
      ? isPascalPath
      : (workspacePath: string): boolean => workspacePath.endsWith(extension);

  return {
    hashes: new Map(
      files
        .filter((file) => watches(file.path))
        .map((file) => [file.path, hashContent(file.content)])
    ),
    watches,
    watchedPaths: watchedPaths(files, watches),
  };
}

/** `javac` names classes after their declarations, not after the file. */
function findJavaClass(buildDir: string, sourcePath: string): string {
  const fallback = path.posix.basename(sourcePath).replace(/\.[^.]+$/, "");

  if (fs.existsSync(path.join(buildDir, `${fallback}.class`))) return fallback;
  if (fs.existsSync(path.join(buildDir, "Main.class"))) return "Main";

  return fallback;
}

function languageContext(
  request: BuildRequest,
  view: ExecutorPaths
): LanguageContext {
  const { executor } = request;
  // Inside the sandbox paths are always POSIX; on the host they follow the OS.
  const join = executor.sandboxed ? path.posix.join : path.join;

  return {
    language: request.language,
    sourcePath: join(view.ws, ...request.sourcePath.split("/")),
    buildDir: view.build,
    join,
    sandboxed: executor.sandboxed,
    platform: process.platform,
    runMemoryMb: request.limits.run.memoryMb,
    // The same path inside the jail, which sees it through its /usr mount.
    pchDir:
      request.language === "cpp" ? findPrecompiledHeader(cppProfile(request.config)) : null,
    // Likewise under /usr in the image.
    goDir: request.language === "go" ? findGoLibrary() : null,
    config: request.config,
  };
}

/**
 * Identifies a build apart from where it happens: the language, the source
 * file and the exact compiler command, with the job's directories replaced by
 * placeholders. Null when the language has no compile step. The command
 * holds the flags of the run settings, so other settings are another build.
 */
function buildKey(request: BuildRequest): string | null {
  const placeholder = languageContext(request, { ws: "<workspace>", build: "<build>" });
  const command = compileCommand({
    ...placeholder,
    sourcePath: path.posix.join("<workspace>", request.sourcePath),
    join: path.posix.join,
  });

  return command
    ? JSON.stringify([request.language, request.sourcePath, command.argv, command.env ?? {}])
    : null;
}

/**
 * Compile the source, or reuse the room's kept build of it when nothing it
 * depends on has changed. The program can then be run any number of times in
 * this job's workspace before it is released.
 */
export async function buildProgram(request: BuildRequest): Promise<BuildOutcome> {
  const { executor, language, cache } = request;
  const dirs = (buildDir: string) => ({ workspaceDir: request.workspaceDir, buildDir });
  const key = buildKey(request);
  const limits = runStepLimits(
    request.limits,
    usesSanitizers(language, request.config),
    request.config?.timeLimitMs
  );

  if (key === null) {
    // Nothing to compile, but a run still mounts a (here empty) build directory.
    const buildDir = path.join(request.jobDir, "build");

    fs.mkdirSync(buildDir, { recursive: true });

    return {
      ok: true,
      program: {
        buildDir,
        run: runCommand(languageContext(request, executor.paths(dirs(buildDir))), ""),
        limits,
        compile: "none",
        release: () => {},
      },
    };
  }

  const kept = cache?.store.lookup(cache.room, key, request.files);

  if (kept) {
    const context = languageContext(request, executor.paths(dirs(kept.dir)));

    return {
      ok: true,
      program: {
        buildDir: kept.dir,
        run: runCommand(context, kept.build.javaClassName),
        limits,
        compile: "cached",
        release: kept.release,
      },
    };
  }

  // A build that may be kept is compiled straight into the cache. Otherwise
  // each build gets its own directory in the job's, since a job may build
  // several programs (a stress test builds three).
  const buildDir = cache
    ? cache.store.createDir()
    : fs.mkdtempSync(path.join(request.jobDir, "build-"));
  const discard = (): void => {
    if (cache) fs.rmSync(buildDir, { recursive: true, force: true });
  };
  const view = executor.paths(dirs(buildDir));
  const context = languageContext(request, view);
  const compile = compileCommand(context);

  fs.mkdirSync(buildDir, { recursive: true });

  let result: ExecResult;

  try {
    if (!compile) throw new Error(`No compile command for ${language}`);

    result = await executor.exec({
      step: "compile",
      argv: compile.argv,
      env: compile.env,
      cwd: view.ws,
      limits:
        language === "kotlin" ? request.limits.kotlinCompile : request.limits.compile,
      ...dirs(buildDir),
      logDir: request.jobDir,
      signal: request.signal,
    });
  } catch (error) {
    discard();
    throw error;
  }

  // Failed compiles are never kept: the next run should show the errors
  // again. Nor are stopped ones, whatever they managed to write.
  if (result.verdict !== "ok" || result.stopped) {
    discard();
    return { ok: false, compile: result };
  }

  const javaClassName = language === "java" ? findJavaClass(buildDir, request.sourcePath) : "";
  const program: BuiltProgram = {
    buildDir,
    run: runCommand(context, javaClassName),
    limits,
    compile: "compiled",
    release: discard,
  };

  if (cache) {
    const inputs = describeInputs(language, request.sourcePath, request.files, buildDir, view);
    const lease = inputs && cache.store.store(cache.room, key, buildDir, { inputs, javaClassName });

    if (lease) program.release = lease.release;
  }

  return { ok: true, program };
}
