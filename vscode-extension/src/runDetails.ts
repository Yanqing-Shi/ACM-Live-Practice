// Run History: the room's runs, and each run's output and input, fetched
// from the server when the run is opened. No `vscode` import, so this is
// tested with plain Node.
import type { RoomStateMessage, RunDetails, RunRecord, RunStatus, RunSummary } from "./protocol";

/** A run's verdict; runs recorded before verdicts existed have none. */
export function recordStatus(record: RunRecord): RunStatus {
  if (record.status) return record.status;
  if (record.timedOut) return "time_limit";
  if (record.output.startsWith("[Compile failed]")) return "compile_error";
  return record.exitCode === 0 ? "ok" : "runtime_error";
}

/**
 * The room's runs, oldest first. Servers that know the "runs" feature send
 * summaries; older servers send full records, which are listed the same way
 * and keep their output.
 */
export function listRuns(state: RoomStateMessage | null): RunSummary[] {
  if (!state) return [];

  return state.runs ?? state.runHistory.map((record) => ({ ...record, status: recordStatus(record) }));
}

/** The full record when the run came with its output (older servers). */
export function inlineRecord(run: RunSummary | RunRecord): RunRecord | undefined {
  return typeof (run as Partial<RunRecord>).output === "string" ? (run as RunRecord) : undefined;
}

/** The part of `fetch` used here, so tests can stand in for the server. */
export type HttpGet = (
  input: string,
  init: { headers: Record<string, string> }
) => Promise<{
  ok: boolean;
  status: number;
  statusText: string;
  text: () => Promise<string>;
}>;

/** An HTTP address on the room's server, for a path such as "/rooms/X/review". */
export function roomHttpUrl(serverUrl: string, pathname: string): string {
  let url: URL;

  try {
    url = new URL(pathname, serverUrl);
  } catch {
    throw new Error("Invalid ICPC Live server URL");
  }

  // The server's address may have been entered as a WebSocket address.
  if (url.protocol === "ws:") url.protocol = "http:";
  if (url.protocol === "wss:") url.protocol = "https:";

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Invalid ICPC Live server URL");
  }

  return url.toString();
}

export function runDetailsUrl(serverUrl: string, roomId: string, runId: string): string {
  return roomHttpUrl(
    serverUrl,
    `/rooms/${encodeURIComponent(roomId)}/runs/${encodeURIComponent(runId)}`
  );
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function isRunRecord(value: unknown): value is RunDetails {
  const record = value as Partial<RunRecord> | null;

  return (
    typeof record === "object" &&
    record !== null &&
    typeof record.id === "string" &&
    typeof record.output === "string"
  );
}

/** GET a JSON answer from the room's server with this seat's token. */
export async function getRoomJson(
  url: string,
  token: string,
  fetchImpl: HttpGet = globalThis.fetch
): Promise<unknown> {
  let response: Awaited<ReturnType<HttpGet>>;

  try {
    response = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` } });
  } catch (error) {
    throw new Error(
      `Could not reach the ICPC Live server: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }

  const body = tryParseJson(await response.text());

  if (!response.ok) {
    const message = (body as { message?: unknown } | null)?.message;

    throw new Error(
      typeof message === "string"
        ? message
        : `HTTP ${response.status} ${response.statusText}`.trim()
    );
  }

  return body;
}

/** One run with its output, input and source, read with this seat's token. */
export async function fetchRunDetails(
  serverUrl: string,
  roomId: string,
  runId: string,
  token: string,
  fetchImpl: HttpGet = globalThis.fetch
): Promise<RunDetails> {
  const body = await getRoomJson(runDetailsUrl(serverUrl, roomId, runId), token, fetchImpl);

  if (!isRunRecord(body)) {
    throw new Error("The ICPC Live server sent a run that could not be read");
  }

  return body;
}

/**
 * Full run records by run id, each fetched once, since a finished run never
 * changes. A failed fetch is forgotten, so opening the run again retries it.
 * At most `limit` runs are kept; the one opened longest ago goes first.
 */
export class RunDetailsCache {
  private readonly records = new Map<string, Promise<RunDetails>>();

  constructor(
    private readonly fetchRecord: (runId: string) => Promise<RunDetails>,
    private readonly limit = 50
  ) {}

  load(runId: string): Promise<RunDetails> {
    let record = this.records.get(runId);

    if (record) {
      this.records.delete(runId);
    } else {
      const request = Promise.resolve().then(() => this.fetchRecord(runId));

      request.catch(() => {
        if (this.records.get(runId) === request) this.records.delete(runId);
      });
      record = request;
    }

    // Inserting again moves the run to the end, as the most recently used.
    this.records.set(runId, record);

    for (const oldest of this.records.keys()) {
      if (this.records.size <= this.limit) break;
      this.records.delete(oldest);
    }

    return record;
  }
}
