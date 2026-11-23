// The room's run settings (capability "run_config"): reading them from the
// server's messages, the status bar text, and the choices of the Run
// Settings picker. No `vscode` import, so this is tested with plain Node.
import type { BuildMode, CppStandard, RunConfig, RunOptions } from "./protocol";

/** A room's run settings until someone changes them, and what servers without them do. */
export const DEFAULT_RUN_CONFIG: RunConfig = { cppStandard: "17", buildMode: "release" };

const CPP_STANDARDS: readonly CppStandard[] = ["17", "20", "23"];
const BUILD_MODES: readonly BuildMode[] = ["release", "debug"];

function isCppStandard(value: unknown): value is CppStandard {
  return CPP_STANDARDS.includes(value as CppStandard);
}

function isBuildMode(value: unknown): value is BuildMode {
  return BUILD_MODES.includes(value as BuildMode);
}

/** The room's settings from a room update, with the default for anything left out. */
export function readRunConfig(value: Partial<RunConfig> | undefined): RunConfig {
  return {
    cppStandard: isCppStandard(value?.cppStandard) ? value.cppStandard : DEFAULT_RUN_CONFIG.cppStandard,
    buildMode: isBuildMode(value?.buildMode) ? value.buildMode : DEFAULT_RUN_CONFIG.buildMode,
  };
}

/**
 * What the server lets a room choose, from its session message, keeping
 * only values this extension knows. Null when the server sent nothing usable.
 */
export function readRunOptions(value: unknown): RunOptions | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;

  const raw = value as Record<string, unknown>;

  return {
    cppStandards: Array.isArray(raw.cppStandards) ? raw.cppStandards.filter(isCppStandard) : [],
    debugBuild: raw.debugBuild === true,
  };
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

  return Object.keys(change).length > 0 ? change : null;
}

/** Whether the room's settings include every value of `change`. */
export function hasRunConfig(config: Partial<RunConfig> | undefined, change: Partial<RunConfig>): boolean {
  const current = readRunConfig(config);

  return Object.entries(change).every(
    ([key, value]) => current[key as keyof RunConfig] === value
  );
}

/** The status bar's text for the settings, such as "C++20 · debug". */
export function runSettingsSummary(config: RunConfig): string {
  return `C++${config.cppStandard} · ${config.buildMode}`;
}

export type RunSettingChoice = {
  /** Which setting this is a value of, such as "C++ standard". */
  group: string;
  label: string;
  /** Says what the value does, when that is not obvious. */
  detail?: string;
  /** The room's current value. */
  current: boolean;
  change: Partial<RunConfig>;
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

  return choices;
}
