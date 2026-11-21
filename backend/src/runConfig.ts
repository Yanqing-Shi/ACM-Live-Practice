// Run settings per room (capability "run_config"). Every run and test run of
// a room is built and run with them, whichever client started it, so an
// older client that knows nothing about them still runs with what the team
// chose. The controller changes them with `update_run_config`.
import type { ActionResult } from "./roomActions";
import { CPP_STANDARDS, DEFAULT_RUN_CONFIG } from "./sandbox/languages";
import type { CppStandard, Room, RunConfig, RunOptions } from "./types";
import { isObject } from "./validation";

export function defaultRunConfig(): RunConfig {
  return { ...DEFAULT_RUN_CONFIG };
}

/** The run settings this server lets a room choose, as `session.runOptions` tells clients. */
export function runOptionsFor(): RunOptions {
  return { cppStandards: [...CPP_STANDARDS] };
}

function isCppStandard(value: unknown): value is CppStandard {
  return CPP_STANDARDS.includes(value as CppStandard);
}

/**
 * The run settings of a saved room or an imported snapshot. Each value that
 * is well formed is kept; anything else, including a setting the file
 * predates, takes its default, which is how such a room ran before.
 */
export function sanitizeRunConfig(value: unknown): RunConfig {
  const saved = isObject(value) ? value : {};

  return {
    cppStandard: isCppStandard(saved.cppStandard)
      ? saved.cppStandard
      : DEFAULT_RUN_CONFIG.cppStandard,
  };
}

/** "C++17, C++20 or C++23". */
function standardsText(standards: readonly CppStandard[]): string {
  const names = standards.map((standard) => `C++${standard}`);

  return names.length > 1
    ? `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`
    : names.join("");
}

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

  room.runConfig = next;
  return { ok: true };
}
