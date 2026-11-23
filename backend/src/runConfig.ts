// Run settings per room (capability "run_config"). Every run, test run and
// stress test of a room is built and run with them, whichever client started
// it, so an older client that knows nothing about them still runs with what
// the team chose. The controller changes them with `update_run_config`.
import type { ActionResult } from "./roomActions";
import { getDefaultLimits, type RunnerDeps } from "./runJob";
import { getDefaultExecutor } from "./sandbox";
import {
  BUILD_MODES,
  CPP_STANDARDS,
  DEFAULT_RUN_CONFIG,
  PYTHON_IMPLS,
  usesSanitizers,
  type SupportedLanguage,
} from "./sandbox/languages";
import { MIN_RUN_TIME_LIMIT_MS } from "./sandbox/limits";
import { pypyAvailable, sanitizersAvailable } from "./sandbox/toolchain";
import type { BuildMode, CppStandard, PythonImpl, Room, RunConfig, RunOptions } from "./types";
import { isObject } from "./validation";

export function defaultRunConfig(): RunConfig {
  return { ...DEFAULT_RUN_CONFIG };
}

/** Whether code runs in the jail, which decides where PyPy is looked for. */
function isSandboxed(deps: RunnerDeps): boolean | null {
  try {
    return (deps.executor ?? getDefaultExecutor()).sandboxed;
  } catch {
    // A misconfigured runner: nothing runs, so nothing is on offer.
    return null;
  }
}

/** The run settings this server lets a room choose, as `session.runOptions` tells clients. */
export function runOptionsFor(deps: RunnerDeps = {}): RunOptions {
  const sandboxed = deps.features?.pypy === undefined ? isSandboxed(deps) : null;
  const limits = deps.limits ?? getDefaultLimits();

  return {
    cppStandards: [...CPP_STANDARDS],
    debugBuild: deps.features?.debugBuild ?? sanitizersAvailable(),
    pypy: deps.features?.pypy ?? (sandboxed !== null && pypyAvailable(sandboxed)),
    timeLimit: {
      defaultMs: limits.run.cpuMs,
      minMs: MIN_RUN_TIME_LIMIT_MS,
      maxMs: limits.maxRunCpuMs,
    },
  };
}

function isCppStandard(value: unknown): value is CppStandard {
  return CPP_STANDARDS.includes(value as CppStandard);
}

function isBuildMode(value: unknown): value is BuildMode {
  return BUILD_MODES.includes(value as BuildMode);
}

function isPythonImpl(value: unknown): value is PythonImpl {
  return PYTHON_IMPLS.includes(value as PythonImpl);
}

/**
 * The run settings of a saved room or an imported snapshot. Each value that
 * is well formed is kept; anything else, including a setting the file
 * predates, takes its default, which is how such a room ran before.
 */
export function sanitizeRunConfig(value: unknown): RunConfig {
  const saved = isObject(value) ? value : {};
  const { timeLimitMs } = saved;

  return {
    cppStandard: isCppStandard(saved.cppStandard)
      ? saved.cppStandard
      : DEFAULT_RUN_CONFIG.cppStandard,
    buildMode: isBuildMode(saved.buildMode) ? saved.buildMode : DEFAULT_RUN_CONFIG.buildMode,
    pythonImpl: isPythonImpl(saved.pythonImpl) ? saved.pythonImpl : DEFAULT_RUN_CONFIG.pythonImpl,
    // Kept as saved; each run clamps it to what this server allows.
    ...(typeof timeLimitMs === "number" && Number.isInteger(timeLimitMs) && timeLimitMs > 0
      ? { timeLimitMs }
      : {}),
  };
}

/** "C++17, C++20 or C++23". */
function standardsText(standards: readonly CppStandard[]): string {
  const names = standards.map((standard) => `C++${standard}`);

  return names.length > 1
    ? `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`
    : names.join("");
}

const NO_DEBUG_BUILD =
  "Debug builds are not available on this server: the sanitizer runtime is not installed.";
const NO_PYPY = "PyPy is not installed on this server.";

/**
 * Apply the changes of an `update_run_config`. Every value must be one this
 * server offers, or nothing changes. Settings that are not named keep their
 * value, and names this server does not know are ignored: a newer client may
 * send them.
 */
export function updateRunConfig(
  room: Room,
  changes: Record<string, unknown>,
  options: RunOptions = runOptionsFor()
): ActionResult {
  const next: RunConfig = { ...room.runConfig };

  if (changes.cppStandard !== undefined) {
    if (!isCppStandard(changes.cppStandard) || !options.cppStandards.includes(changes.cppStandard)) {
      return {
        ok: false,
        error: `The C++ standard can be ${standardsText(options.cppStandards)}.`,
      };
    }

    next.cppStandard = changes.cppStandard;
  }

  if (changes.buildMode !== undefined) {
    if (!isBuildMode(changes.buildMode)) {
      return { ok: false, error: "The build can be release or debug." };
    }

    if (changes.buildMode === "debug" && !options.debugBuild) {
      return { ok: false, error: NO_DEBUG_BUILD };
    }

    next.buildMode = changes.buildMode;
  }

  if (changes.pythonImpl !== undefined) {
    if (!isPythonImpl(changes.pythonImpl)) {
      return { ok: false, error: "Python can run as CPython or PyPy." };
    }

    if (changes.pythonImpl === "pypy" && !options.pypy) {
      return { ok: false, error: NO_PYPY };
    }

    next.pythonImpl = changes.pythonImpl;
  }

  if (changes.timeLimitMs !== undefined) {
    const range = options.timeLimit;
    const value = changes.timeLimitMs;

    if (
      !range ||
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < range.minMs ||
      value > range.maxMs
    ) {
      return {
        ok: false,
        error: range
          ? `The time limit can be from ${range.minMs / 1000} to ${range.maxMs / 1000} seconds.`
          : "This server has no time limit to choose.",
      };
    }

    // The server's default is not stored, so the room follows it if it changes.
    if (value === range.defaultMs) {
      delete next.timeLimitMs;
    } else {
      next.timeLimitMs = value;
    }
  }

  room.runConfig = next;
  return { ok: true };
}

/**
 * Refuse, as with a language this server cannot run, settings it cannot
 * honour for this language. A room gets them only when it was saved or
 * exported on a server that could.
 */
export function checkRunConfig(
  language: SupportedLanguage,
  config: RunConfig,
  options: RunOptions
): void {
  if (usesSanitizers(language, config) && !options.debugBuild) {
    throw new Error(`${NO_DEBUG_BUILD} Choose Release in the run settings.`);
  }

  if (language === "python" && config.pythonImpl === "pypy" && !options.pypy) {
    throw new Error(`${NO_PYPY} Choose CPython in the run settings.`);
  }
}
