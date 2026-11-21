// The room's run history as clients see it: summaries in room updates, and
// full records one at a time over HTTP.
import type { Room, RunRecord, RunStatus, RunSummary } from "./types";

/**
 * A finished run's verdict. Records saved before verdicts existed have no
 * status, so it is worked out from what they do have, as clients used to.
 */
export function runStatus(record: RunRecord): RunStatus {
  if (record.status) return record.status;
  if (record.timedOut) return "time_limit";
  if (record.output.startsWith("[Compile failed]")) return "compile_error";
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

export function summarizeRuns(records: readonly RunRecord[]): RunSummary[] {
  return records.map(summarizeRun);
}

/** The full record of a run that is still in the room's history. */
export function findRunDetails(room: Room, runId: string): RunRecord | null {
  const record = room.runHistory.find((item) => item.id === runId);

  return record ? { ...record, status: runStatus(record) } : null;
}

/**
 * Gives every record an id that no other record in the list has, so each
 * one can be fetched by its id. Runs recorded by this server always have
 * one; hand-edited snapshots and saves may not. The first record with an
 * id keeps it. The ids made up here depend only on the list, so loading the
 * same file twice gives the same ids.
 */
export function withUniqueRunIds(records: RunRecord[]): RunRecord[] {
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
