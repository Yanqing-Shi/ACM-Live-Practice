import fs from "fs";

export type StepLimits = {
  /** CPU time the program may use. */
  cpuMs: number;
  /** Real time the step may take, including waiting on input or sleeping. */
  wallMs: number;
  memoryMb: number;
  /** Bytes kept per output stream; the step is stopped when one exceeds it. */
  outputBytes: number;
  pids: number;
  fileSizeMb: number;
};

export type RunnerLimits = {
  run: StepLimits;
  /** Memory of a run built in debug mode (see `runStepLimits`). */
  debugRunMemoryMb: number;
  /**
   * The most CPU time a run may get, whatever the room chose and a debug
   * build's included (RUN_TIME_LIMIT_MAX_MS).
   */
  maxRunCpuMs: number;
  compile: StepLimits;
  kotlinCompile: StepLimits;
  maxConcurrent: number;
  queueMax: number;
  queueTimeoutMs: number;
  /** The longest time budget a stress test may ask for. */
  stressMaxBudgetMs: number;
};

type Env = Record<string, string | undefined>;

export function envInt(
  env: Env,
  name: string,
  fallback: number,
  min: number,
  max: number
): number {
  const raw = env[name];

  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }

  const parsed = Number(raw);

  if (!Number.isFinite(parsed)) {
    return fallback;
  }

  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

export function envFlag(env: Env, name: string): boolean {
  return /^(1|true|yes|on)$/i.test(env[name] || "");
}

/**
 * The memory limit of the container the server runs in, in MB, from its
 * cgroup (v2), or null when there is none or it cannot be read.
 */
export function readContainerMemoryMb(file = "/sys/fs/cgroup/memory.max"): number | null {
  let raw: string;

  try {
    raw = fs.readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }

  const bytes = Number(raw);

  return raw !== "max" && Number.isFinite(bytes) && bytes > 0
    ? Math.floor(bytes / (1024 * 1024))
    : null;
}

/** Sanitizers slow a program down two to three times. */
export const DEBUG_TIME_FACTOR = 3;

/** The shortest time limit a room may choose, as for RUN_TIME_LIMIT_MS. */
export const MIN_RUN_TIME_LIMIT_MS = 1000;

/** A room's time limit within what the server allows; the server's default when it chose none. */
export function clampTimeLimit(limits: RunnerLimits, timeLimitMs?: number): number {
  if (timeLimitMs === undefined || !Number.isFinite(timeLimitMs)) return limits.run.cpuMs;

  return Math.min(limits.maxRunCpuMs, Math.max(MIN_RUN_TIME_LIMIT_MS, Math.round(timeLimitMs)));
}

/** The real time a run may take for its CPU time: waiting on input or sleeping counts. */
function wallTimeFor(cpuMs: number): number {
  return cpuMs * 2 + 1000;
}

/**
 * The limits each execution of a program gets: the room's time limit
 * (clamped to what the server allows) or the server's default. A debug
 * build runs with the sanitizers, which multiply both its time and its
 * memory, so it gets three times the time, up to the maximum, and the debug
 * memory limit.
 */
export function runStepLimits(
  limits: RunnerLimits,
  debug: boolean,
  timeLimitMs?: number
): StepLimits {
  const baseMs = clampTimeLimit(limits, timeLimitMs);
  const cpuMs = debug
    ? Math.max(baseMs, Math.min(baseMs * DEBUG_TIME_FACTOR, limits.maxRunCpuMs))
    : baseMs;
  const run =
    cpuMs === limits.run.cpuMs ? limits.run : { ...limits.run, cpuMs, wallMs: wallTimeFor(cpuMs) };

  return debug ? { ...run, memoryMb: limits.debugRunMemoryMb } : run;
}

/**
 * @param containerMemoryMb the container's own limit: debug runs, as many
 *   at once as may run, must fit in it
 */
export function loadRunnerLimits(
  env: Env = process.env,
  containerMemoryMb: number | null = readContainerMemoryMb()
): RunnerLimits {
  const cpuMs = envInt(env, "RUN_TIME_LIMIT_MS", 3000, MIN_RUN_TIME_LIMIT_MS, 10_000);
  // What a room may choose, at most; never below the default.
  const maxRunCpuMs = Math.max(cpuMs, envInt(env, "RUN_TIME_LIMIT_MAX_MS", 10_000, cpuMs, 60_000));
  const memoryMb = envInt(env, "RUN_MEMORY_LIMIT_MB", 256, 64, 1024);
  const maxConcurrent = envInt(env, "RUN_MAX_CONCURRENT", 2, 1, 64);
  // (The default is not clamped by envInt, hence the max.)
  const debugMemoryMb = Math.max(
    memoryMb,
    envInt(env, "RUN_DEBUG_MEMORY_LIMIT_MB", 768, memoryMb, 4096)
  );
  // A debug run never gets less than an ordinary one, nor so much that the
  // runs that may happen at once could exhaust the container.
  const debugRunMemoryMb =
    containerMemoryMb === null
      ? debugMemoryMb
      : Math.max(memoryMb, Math.min(debugMemoryMb, Math.floor(containerMemoryMb / maxConcurrent)));
  const outputBytes = envInt(env, "RUN_OUTPUT_LIMIT_BYTES", 64 * 1024, 1024, 4 * 1024 * 1024);
  const pids = envInt(env, "RUN_PIDS_LIMIT", 64, 8, 1024);
  const fileSizeMb = envInt(env, "RUN_FILE_SIZE_LIMIT_MB", 16, 1, 256);
  const compileMs = envInt(env, "COMPILE_TIME_LIMIT_MS", 15_000, 2000, 120_000);
  const compileMemoryMb = envInt(env, "COMPILE_MEMORY_LIMIT_MB", 1024, 128, 4096);
  const compile: StepLimits = {
    cpuMs: compileMs,
    wallMs: compileMs,
    memoryMb: compileMemoryMb,
    outputBytes: Math.max(outputBytes, 64 * 1024),
    pids: Math.max(pids, 128),
    fileSizeMb: 64,
  };

  return {
    run: {
      cpuMs,
      wallMs: wallTimeFor(cpuMs),
      memoryMb,
      outputBytes,
      pids,
      fileSizeMb,
    },
    debugRunMemoryMb,
    maxRunCpuMs,
    compile,
    kotlinCompile: {
      ...compile,
      cpuMs: Math.max(compileMs, 40_000),
      wallMs: Math.max(compileMs, 40_000),
    },
    maxConcurrent,
    queueMax: envInt(env, "RUN_QUEUE_MAX", 16, 0, 1000),
    queueTimeoutMs: envInt(env, "RUN_QUEUE_TIMEOUT_MS", 60_000, 1000, 600_000),
    stressMaxBudgetMs: envInt(env, "STRESS_MAX_BUDGET_MS", 30_000, 1000, 600_000),
  };
}
