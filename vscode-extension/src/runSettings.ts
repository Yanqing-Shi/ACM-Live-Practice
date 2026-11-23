// The room's run settings (capability "run_config"): reading them from the
// server's messages, the status bar text, and the choices of the Run
// Settings picker. No `vscode` import, so this is tested with plain Node.
import type { BuildMode, CppStandard, PythonImpl, RunConfig, RunOptions } from "./protocol";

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

export type TimeLimitRange = NonNullable<RunOptions["timeLimit"]>;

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
 * only values this extension knows. Null when the server sent nothing usable.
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

/** Seconds as typed, as the milliseconds the server accepts, or why not. */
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
 * A change passed to the Run Settings command by a caller (a keybinding or a
 * test) instead of picking it, such as `{ cppStandard: "20" }`. Null when it
 * names nothing this extension knows.
 */
export function readRunConfigChange(value: unknown): Partial<RunConfig> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;

  const raw = value as Record<string, unknown>;
  const change: Partial<RunConfig> = {};

  if (isCppStandard(raw.cppStandard)) change.cppStandard = raw.cppStandard;
  if (isBuildMode(raw.buildMode)) change.buildMode = raw.buildMode;
  if (isPythonImpl(raw.pythonImpl)) change.pythonImpl = raw.pythonImpl;
  if (typeof raw.timeLimitMs === "number" && Number.isInteger(raw.timeLimitMs) && raw.timeLimitMs > 0) {
    change.timeLimitMs = raw.timeLimitMs;
  }

  return Object.keys(change).length > 0 ? change : null;
}

/**
 * Whether the room's settings include every value of `change`. A time limit
 * equal to the server's default is not stored, so it matches an absent one.
 */
export function hasRunConfig(
  config: Partial<RunConfig> | undefined,
  change: Partial<RunConfig>,
  options: RunOptions | null = null
): boolean {
  const current = readRunConfig(config);

  return Object.entries(change).every(([key, value]) =>
    key === "timeLimitMs"
      ? (current.timeLimitMs ?? options?.timeLimit?.defaultMs) === value
      : current[key as keyof RunConfig] === value
  );
}

/**
 * The status bar's text for the settings, such as "C++20 · debug · 3 s".
 * PyPy is named when chosen; CPython, the usual Python, is not. The time
 * limit is the room's, before a debug build's tripling.
 */
export function runSettingsSummary(config: RunConfig, options: RunOptions | null = null): string {
  const parts = [`C++${config.cppStandard}`, config.buildMode];
  const timeLimitMs = effectiveTimeLimitMs(config, options);

  if (config.pythonImpl === "pypy") parts.push("PyPy");
  if (timeLimitMs !== null) parts.push(`${formatSeconds(timeLimitMs)} s`);

  return parts.join(" · ");
}

export type RunSettingChoice = {
  /** Which setting this is a value of, such as "C++ standard". */
  group: string;
  label: string;
  /** Says what the value does, when that is not obvious. */
  detail?: string;
  /** The room's current value. */
  current: boolean;
  /** What choosing it changes; absent when a value has to be typed first. */
  change?: Partial<RunConfig>;
  /** Choosing it asks for the time limit. */
  asksTimeLimit?: boolean;
};

/** Every value the picker offers, setting by setting, in the server's order. */
export function runSettingChoices(config: RunConfig, options: RunOptions): RunSettingChoice[] {
  const choices: RunSettingChoice[] = options.cppStandards.map((cppStandard) => ({
    group: "C++ standard",
    label: `C++${cppStandard}`,
    current: config.cppStandard === cppStandard,
    change: { cppStandard },
  }));

  // Without the sanitizers, Release is still offered to a room set to Debug
  // elsewhere, so it can go back.
  if (options.debugBuild || config.buildMode === "debug") {
    choices.push({
      group: "C and C++ build",
      label: "Release",
      detail: "-O2",
      current: config.buildMode === "release",
      change: { buildMode: "release" },
    });
  }

  if (options.debugBuild) {
    choices.push({
      group: "C and C++ build",
      label: "Debug",
      detail: "Sanitizers report out-of-bounds accesses and overflows; three times the time, more memory",
      current: config.buildMode === "debug",
      change: { buildMode: "debug" },
    });
  }

  // As with the build: without PyPy, CPython is offered only to go back.
  if (options.pypy || config.pythonImpl === "pypy") {
    choices.push({
      group: "Python",
      label: "CPython",
      current: config.pythonImpl === "cpython",
      change: { pythonImpl: "cpython" },
    });
  }

  if (options.pypy) {
    choices.push({
      group: "Python",
      label: "PyPy",
      detail: "Often many times faster on loops",
      current: config.pythonImpl === "pypy",
      change: { pythonImpl: "pypy" },
    });
  }

  const timeLimitMs = effectiveTimeLimitMs(config, options);

  if (options.timeLimit && timeLimitMs !== null) {
    choices.push({
      group: "Time limit",
      label: `${formatSeconds(timeLimitMs)} s`,
      detail: `Change it: from ${formatSeconds(options.timeLimit.minMs)} to ${formatSeconds(options.timeLimit.maxMs)} s of CPU time per run; debug builds get three times as much`,
      current: true,
      asksTimeLimit: true,
    });
  }

  return choices;
}
