// Run records as the room keeps them: summaries, and the details that came
// with a run read from an older room file or a snapshot.
import { ROOM_LIMITS } from "./limits";
import type {
  RunRecord,
  RunSource,
  RunStatus,
  RunSummary,
  StoredRunDetails,
} from "./types";
import { isValidWorkspacePath } from "./workspace";

const RUN_STATUSES: readonly RunStatus[] = [
  "queued",
  "running",
  "ok",
  "compile_error",
  "runtime_error",
  "time_limit",
  "memory_limit",
  "output_limit",
  "rejected",
  "system_error",
];

/**
 * A finished run's verdict. Records saved before verdicts existed have no
 * status, so it is worked out from what they do have, as clients used to.
 */
export function runStatus(
  record: Pick<RunRecord, "status" | "timedOut" | "exitCode"> & { output?: string }
): RunStatus {
  if (record.status) return record.status;
  if (record.timedOut) return "time_limit";
  if (record.output?.startsWith("[Compile failed]")) return "compile_error";
  return record.exitCode === 0 ? "ok" : "runtime_error";
}

/**
 * A record without the program's output and input, which are most of its
 * size. Every other field is kept, including ones added to RunRecord later.
 */
export function summarizeRun(record: RunRecord): RunSummary {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { output, stdout, stderr, stdinContent, ...summary } = record;

  return { ...summary, status: runStatus(record) };
}

const MAX_RUN_SUMMARY_LENGTH = 200;
const MAX_RUN_PROFILE_LENGTH = 100;

/** Copy the optional verdict fields of a run record when they are well-formed. */
export function sanitizeRunExtras(
  item: Partial<RunRecord>
): Pick<
  RunRecord,
  | "status"
  | "cpuTimeMs"
  | "wallTimeMs"
  | "memoryKb"
  | "outputTruncated"
  | "compileCached"
  | "kind"
  | "summary"
  | "stopped"
  | "profile"
  | "timeLimitMs"
> {
  const extras: ReturnType<typeof sanitizeRunExtras> = {};

  if (item.kind === "tests" || item.kind === "stress") {
    extras.kind = item.kind;
  }

  if (typeof item.summary === "string") {
    extras.summary = item.summary.slice(0, MAX_RUN_SUMMARY_LENGTH);
  }

  if (typeof item.profile === "string") {
    extras.profile = item.profile.slice(0, MAX_RUN_PROFILE_LENGTH);
  }

  if (RUN_STATUSES.includes(item.status as RunStatus)) {
    extras.status = item.status;
  }

  for (const key of ["cpuTimeMs", "wallTimeMs", "memoryKb", "timeLimitMs"] as const) {
    const value = item[key];

    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      extras[key] = value;
    }
  }

  for (const key of ["outputTruncated", "compileCached", "stopped"] as const) {
    const value = item[key];

    if (typeof value === "boolean") {
      extras[key] = value;
    }
  }

  return extras;
}

/**
 * Gives every record an id that no other record in the list has, so each
 * one can be fetched by its id. Runs recorded by this server always have
 * one; hand-edited snapshots and saves may not. The first record with an
 * id keeps it. The ids made up here depend only on the list, so loading the
 * same file twice gives the same ids.
 */
export function withUniqueRunIds<T extends { id: string }>(records: T[]): T[] {
  const used = new Set(records.map((record) => record.id));
  const kept = new Set<string>();

  return records.map((record, index) => {
    if (record.id && !kept.has(record.id)) {
      kept.add(record.id);
      return record;
    }

    let id = `run_saved_${index}`;

    while (used.has(id)) id = `${id}_`;
    used.add(id);

    return { ...record, id };
  });
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function readSource(value: unknown): RunSource | undefined {
  if (typeof value !== "object" || value === null) return undefined;

  const source = value as Partial<RunSource>;

  return typeof source.path === "string" &&
    isValidWorkspacePath(source.path) &&
    typeof source.content === "string" &&
    source.content.length <= ROOM_LIMITS.maxFileSize
    ? { path: source.path, content: source.content }
    : undefined;
}

/** A run read from a room file or a snapshot. */
export type ReadRun = {
  summary: RunSummary;
  /** When the run came with its output and input. */
  details?: Omit<StoredRunDetails, "id">;
};

/**
 * Runs read from a room file or a snapshot, oldest first, each with an id
 * no other has. A run that came with its output (as in files from servers
 * before details were kept apart, and in snapshots) brings its details.
 */
export function readRuns(value: unknown): ReadRun[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const items = value.filter(
    (item): item is Partial<RunRecord> & { source?: unknown } =>
      typeof item === "object" && item !== null && !Array.isArray(item)
  );
  const ids = withUniqueRunIds(items.map((item) => ({ id: text(item.id) })));

  return items.map((item, index) => {
    const extras = sanitizeRunExtras(item);
    const exitCode = typeof item.exitCode === "number" ? item.exitCode : null;
    const timedOut = item.timedOut === true;
    const output = typeof item.output === "string" ? item.output : undefined;
    const source = readSource(item.source);
    const read: ReadRun = {
      summary: {
        id: ids[index].id,
        runner: text(item.runner),
        filePath: text(item.filePath),
        language: text(item.language),
        startedAt: text(item.startedAt),
        finishedAt: text(item.finishedAt),
        exitCode,
        timedOut,
        stdinMode: item.stdinMode === "file" ? "file" : "console",
        ...extras,
        status: runStatus({ status: extras.status, timedOut, exitCode, output }),
      },
    };

    if (output !== undefined) {
      read.details = {
        output,
        stdout: text(item.stdout),
        stderr: text(item.stderr),
        stdinContent: text(item.stdinContent),
        ...(source ? { source } : {}),
      };
    }

    return read;
  });
}
