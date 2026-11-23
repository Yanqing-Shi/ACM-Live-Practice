import type { RoomStateMessage, RunDetails, RunRecord, RunStatus, RunSummary } from "../protocol";

/** A run's verdict; runs recorded before verdicts existed have none. */
export function recordStatus(record: RunRecord): RunStatus {
  if (record.status) return record.status;
  if (record.timedOut) return "time_limit";
  if (record.output.startsWith("[Compile failed]")) return "compile_error";
  return record.exitCode === 0 ? "ok" : "runtime_error";
}

/**
 * The room's runs, oldest first. Servers that know the "runs" feature send
 * summaries; older servers send full records, which are listed the same way.
 */
export function listRuns(room: RoomStateMessage): RunSummary[] {
  return room.runs ?? room.runHistory.map((record) => ({ ...record, status: recordStatus(record) }));
}

/** A run's full record when the server sent it with the room (older servers). */
export function inlineRunRecord(room: RoomStateMessage, runId: string): RunRecord | undefined {
  return room.runHistory.find((record) => record.id === runId);
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** What is known about one run's full record. */
export type RunDetailsState =
  | { state: "loading" }
  | { state: "ready"; record: RunDetails }
  | { state: "failed"; error: string };

/**
 * Full run records, fetched when a run is shown and kept by run id, since a
 * finished run never changes. At most `limit` runs are kept; the one used
 * longest ago goes first. Listeners hear about every change, so React can
 * re-render through `useSyncExternalStore` with `version` as the snapshot.
 */
export class RunDetailsCache {
  private readonly entries = new Map<string, RunDetailsState>();
  private readonly requests = new Map<string, Promise<RunDetails>>();
  private readonly listeners = new Set<() => void>();
  private readonly fetchRecord: (runId: string) => Promise<RunDetails>;
  private readonly limit: number;
  private changes = 0;

  constructor(fetchRecord: (runId: string) => Promise<RunDetails>, limit = 50) {
    this.fetchRecord = fetchRecord;
    this.limit = limit;
  }

  get version(): number {
    return this.changes;
  }

  get(runId: string): RunDetailsState | undefined {
    return this.entries.get(runId);
  }

  /** The run's full record, fetched once. A failed fetch is tried again. */
  load(runId: string): Promise<RunDetails> {
    const entry = this.entries.get(runId);

    if (entry?.state === "ready") {
      this.entries.delete(runId);
      this.entries.set(runId, entry);
      return Promise.resolve(entry.record);
    }

    const pending = this.requests.get(runId);

    if (pending) return pending;

    const request = Promise.resolve()
      .then(() => this.fetchRecord(runId))
      .then(
        (record) => {
          this.requests.delete(runId);
          this.set(runId, { state: "ready", record });
          return record;
        },
        (error: unknown) => {
          this.requests.delete(runId);
          this.set(runId, { state: "failed", error: errorText(error) });
          throw error;
        }
      );

    this.requests.set(runId, request);
    this.set(runId, { state: "loading" });
    return request;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private set(runId: string, entry: RunDetailsState): void {
    // Inserting again moves the run to the end, as the most recently used.
    this.entries.delete(runId);
    this.entries.set(runId, entry);

    for (const oldest of this.entries.keys()) {
      if (this.entries.size <= this.limit) break;
      this.entries.delete(oldest);
    }

    this.changes += 1;
    for (const listener of this.listeners) listener();
  }
}
