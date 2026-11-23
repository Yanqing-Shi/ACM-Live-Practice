import type { BuildMode, CppStandard, PythonImpl, RunConfig, RunOptions } from "../protocol";

/** A room's run settings until someone changes them, and what servers without them do. */
export const DEFAULT_RUN_CONFIG: RunConfig = {
  cppStandard: "17",
  buildMode: "release",
  pythonImpl: "cpython",
};

const CPP_STANDARDS: readonly CppStandard[] = ["17", "20", "23"];
const BUILD_MODES: readonly BuildMode[] = ["release", "debug"];
const PYTHON_IMPLS: readonly PythonImpl[] = ["cpython", "pypy"];

function isCppStandard(value: unknown): value is CppStandard {
  return CPP_STANDARDS.includes(value as CppStandard);
}

function isBuildMode(value: unknown): value is BuildMode {
  return BUILD_MODES.includes(value as BuildMode);
}

function isPythonImpl(value: unknown): value is PythonImpl {
  return PYTHON_IMPLS.includes(value as PythonImpl);
}

/** The room's settings from a room update, with the default for anything left out. */
export function readRunConfig(value: Partial<RunConfig> | undefined): RunConfig {
  return {
    cppStandard: isCppStandard(value?.cppStandard) ? value.cppStandard : DEFAULT_RUN_CONFIG.cppStandard,
    buildMode: isBuildMode(value?.buildMode) ? value.buildMode : DEFAULT_RUN_CONFIG.buildMode,
    pythonImpl: isPythonImpl(value?.pythonImpl) ? value.pythonImpl : DEFAULT_RUN_CONFIG.pythonImpl,
    ...(isPositive(value?.timeLimitMs) ? { timeLimitMs: value.timeLimitMs } : {}),
  };
}

function isPositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

type TimeLimitRange = NonNullable<RunOptions["timeLimit"]>;

function readTimeLimitRange(value: unknown): TimeLimitRange | undefined {
  if (typeof value !== "object" || value === null) return undefined;

  const { defaultMs, minMs, maxMs } = value as Record<string, unknown>;

  return isPositive(defaultMs) &&
    isPositive(minMs) &&
    isPositive(maxMs) &&
    minMs <= defaultMs &&
    defaultMs <= maxMs
    ? { defaultMs, minMs, maxMs }
    : undefined;
}

/**
 * What the server lets a room choose, from its session message, keeping
 * only values this app knows. Null when the server sent nothing usable.
 */
export function readRunOptions(value: unknown): RunOptions | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;

  const raw = value as Record<string, unknown>;
  const timeLimit = readTimeLimitRange(raw.timeLimit);

  return {
    cppStandards: Array.isArray(raw.cppStandards) ? raw.cppStandards.filter(isCppStandard) : [],
    debugBuild: raw.debugBuild === true,
    pypy: raw.pypy === true,
    ...(timeLimit ? { timeLimit } : {}),
  };
}

/** "3", "2.5": milliseconds as seconds, for people. */
export function formatSeconds(ms: number): string {
  return String(Math.round(ms / 100) / 10);
}

/**
 * The time limit a run gets, in ms, as the server clamps the room's choice;
 * null when the server does not say (it has no time limit setting).
 */
export function effectiveTimeLimitMs(config: RunConfig, options: RunOptions | null): number | null {
  const range = options?.timeLimit;

  if (!range) return null;

  return Math.min(range.maxMs, Math.max(range.minMs, config.timeLimitMs ?? range.defaultMs));
}

/** Seconds as typed by the controller, as the milliseconds the server accepts, or why not. */
export function parseTimeLimitSeconds(
  text: string,
  range: TimeLimitRange
): { ok: true; ms: number } | { ok: false; error: string } {
  const typed = text.trim().replace(",", ".");
  const ms = Math.round(Number(typed) * 1000);

  if (!typed || !Number.isFinite(ms)) {
    return { ok: false, error: "Enter the time limit in seconds, for example 2 or 2.5." };
  }

  if (ms < range.minMs || ms > range.maxMs) {
    return {
      ok: false,
      error: `The time limit can be from ${formatSeconds(range.minMs)} to ${formatSeconds(range.maxMs)} seconds.`,
    };
  }

  return { ok: true, ms };
}

/**
 * The short form on the button beside Run, such as "C++20 · debug · 3 s".
 * PyPy is named when chosen; CPython, the usual Python, is not. The time
 * limit is the room's, before a debug build's tripling.
 */
export function describeRunConfig(config: RunConfig, options: RunOptions | null = null): string {
  const parts = [`C++${config.cppStandard}`, config.buildMode];
  const timeLimitMs = effectiveTimeLimitMs(config, options);

  if (config.pythonImpl === "pypy") parts.push("PyPy");
  if (timeLimitMs !== null) parts.push(`${formatSeconds(timeLimitMs)} s`);

  return parts.join(" · ");
}
