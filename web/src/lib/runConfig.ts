import type { BuildMode, CppStandard, RunConfig, RunOptions } from "../protocol";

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
 * only values this app knows. Null when the server sent nothing usable.
 */
export function readRunOptions(value: unknown): RunOptions | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;

  const raw = value as Record<string, unknown>;

  return {
    cppStandards: Array.isArray(raw.cppStandards) ? raw.cppStandards.filter(isCppStandard) : [],
    debugBuild: raw.debugBuild === true,
  };
}

/** The short form on the button beside Run, such as "C++20 · debug". */
export function describeRunConfig(config: RunConfig): string {
  return `C++${config.cppStandard} · ${config.buildMode}`;
}
