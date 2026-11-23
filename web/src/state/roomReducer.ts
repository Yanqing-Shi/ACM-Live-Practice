import { readCountdown, type ControlCountdown } from "../lib/countdown";
import { pointerLifetime, pointerPhase } from "../lib/presence";
import type { RunDetailsState } from "../lib/runs";
import { applyStressProgress, mergeStressRun } from "../lib/stressTests";
import type {
  CursorSelection,
  RoomStateMessage,
  RunKind,
  RunOutputMessage,
  RunResultMessage,
  RunStatus,
  RunSummary,
  ServerMessage,
  TestCaseResultMessage,
  TestRun,
} from "../protocol";

export type RunOutput = {
  text: string;
  status: RunStatus;
  runner: string;
  /** Local time the message arrived, used to key animations and focus. */
  receivedAt: number;
  /**
   * Set for a run from the history whose output is fetched on demand. The
   * text then comes from its full record (see `displayedOutput`).
   */
  runId?: string;
  /** "tests" or "stress" for the results of those runs, which have tabs of their own. */
  kind?: RunKind;
  /** The run was stopped before it ended by itself. */
  stopped?: boolean;
  /**
   * The id of a run in progress or just ended (capability "live_output"),
   * which its live output carries too. Not `runId`: the output of a run
   * with that set is fetched from the history.
   */
  liveRunId?: string;
  /**
   * What the program has printed so far, while it runs. The final result's
   * `text` replaces it.
   */
  live?: { stdout: string; stderr: string };
};

/** The controller's cursor, as the other members see it. */
export type RemoteCursor = {
  userName: string;
  path: string;
  selections: CursorSelection[];
};

/** Lines someone is pointing at, until `expiresAt` (local clock). */
export type Pointer = {
  /** Increases with every pointer, so a new one can be told from the ones before. */
  id: number;
  userName: string;
  path: string;
  /** Zero-based and inclusive. */
  startLine: number;
  endLine: number;
  expiresAt: number;
  /**
   * "local": pointed from here, or shown again on request. Only pointers
   * from others raise a hint when they are in another file.
   */
  source: "remote" | "local";
};

export const NO_SAVED_OUTPUT = "(No saved output)";

export type RoomClientState = {
  room: RoomStateMessage | null;
  /** Server clock minus local clock, in ms. Add to Date.now() for server time. */
  serverTimeOffsetMs: number;
  output: RunOutput | null;
  /**
   * Per file: how many times its content was replaced by the server rather
   * than typed here. The editor rewrites its text only when this changes, so
   * local typing is never fed back into the editor.
   */
  remoteRevs: Readonly<Record<string, number>>;
  /** When control passes from an idle controller to the teammate who asked. */
  countdown: ControlCountdown | null;
  cursor: RemoteCursor | null;
  /** At most one per member; expired ones are dropped as new ones arrive. */
  pointers: readonly Pointer[];
  nextPointerId: number;
};

export const initialRoomClientState: RoomClientState = {
  room: null,
  serverTimeOffsetMs: 0,
  output: null,
  remoteRevs: {},
  countdown: null,
  cursor: null,
  pointers: [],
  nextPointerId: 1,
};

/** What the reducer needs to know about edits this client has made itself. */
export type LocalEditContext = {
  userName: string;
  /**
   * Files with edits made here that the incoming state does not include yet:
   * not sent, or sent with a sequence number above the state's `ackSeq`.
   */
  unackedPaths: ReadonlySet<string>;
  consoleUnacked: boolean;
};

function bumped(
  revs: Readonly<Record<string, number>>,
  paths: Iterable<string>
): Readonly<Record<string, number>> {
  let next: Record<string, number> | null = null;

  for (const path of paths) {
    next = next || { ...revs };
    next[path] = (next[path] || 0) + 1;
  }

  return next || revs;
}

function statusOf(message: RunResultMessage): RunStatus {
  if (message.status) return message.status;

  // Servers and messages from before verdicts existed.
  if (message.timedOut) return "time_limit";
  if (message.exitCode === null) {
    return message.output.startsWith("[Running") ? "running" : "system_error";
  }
  if (message.output.startsWith("[Compile failed]")) return "compile_error";
  return message.exitCode === 0 ? "ok" : "runtime_error";
}

function countPassed(run: TestRun): number {
  return run.cases.filter((testCase) => testCase.verdict === "accepted").length;
}

/**
 * The room's test run from a room update, keeping the tests this client got
 * live: those carry the whole output, the room update a shortened copy.
 */
export function mergeTestRun(
  local: TestRun | undefined,
  incoming: TestRun | undefined
): TestRun | undefined {
  if (!incoming || !local || local.id !== incoming.id) return incoming;

  const cases = incoming.cases.slice();

  local.cases.forEach((testCase, index) => {
    if (index <= cases.length) cases[index] = testCase;
  });

  const merged = { ...incoming, cases };

  return { ...merged, passed: countPassed(merged) };
}

/** One finished test of the room's current run, in order. */
function applyTestCase(state: RoomClientState, message: TestCaseResultMessage): RoomClientState {
  const run = state.room?.testRun;

  // A test of a run this client does not know, or out of order, waits for
  // the next room update instead of leaving a gap.
  if (!state.room || !run || run.id !== message.runId || message.index > run.cases.length) {
    return state;
  }

  const cases = run.cases.slice();

  cases[message.index] = message.case;

  const next = { ...run, cases };

  return {
    ...state,
    room: { ...state.room, testRun: { ...next, passed: countPassed(next) } },
  };
}

/**
 * Output a running program printed. It belongs to the run being shown; a
 * run this client has not seen start (it joined late) starts showing here.
 */
function applyRunOutput(
  state: RoomClientState,
  message: RunOutputMessage,
  receivedAt: number
): RoomClientState {
  const current = state.output;

  // The run is over: its final result is already shown, and it is complete.
  if (current?.liveRunId === message.runId && !current.live) return state;

  const output: RunOutput =
    current?.liveRunId === message.runId
      ? current
      : { text: "", status: "running", runner: "", receivedAt, liveRunId: message.runId };
  const live = output.live ?? { stdout: "", stderr: "" };
  const text = message.reset ? message.data : live[message.stream] + message.data;

  return { ...state, output: { ...output, live: { ...live, [message.stream]: text } } };
}

function applyRoomState(
  state: RoomClientState,
  message: RoomStateMessage,
  receivedAt: number,
  context: LocalEditContext
): RoomClientState {
  const previous = state.room;
  const serverMs = Date.parse(message.serverTime);
  const keepsLocalEdits =
    previous !== null &&
    previous.currentController === context.userName &&
    message.currentController === context.userName;
  const localByPath = new Map(
    (previous?.files || []).map((file) => [file.path, file.content])
  );
  const replaced: string[] = [];

  // The person typing is ahead of the server: a state that does not yet
  // include their latest edits must not replace their text. Everything the
  // server has acknowledged, or that came from elsewhere, is taken as is.
  const files = message.files.map((file) => {
    const local = localByPath.get(file.path);

    if (
      keepsLocalEdits &&
      local !== undefined &&
      local !== file.content &&
      context.unackedPaths.has(file.path)
    ) {
      return { ...file, content: local };
    }

    if (local !== file.content) replaced.push(file.path);

    return file;
  });
  const consoleInput =
    keepsLocalEdits && previous && context.consoleUnacked
      ? previous.consoleInput
      : message.consoleInput;
  const testRun = mergeTestRun(previous?.testRun, message.testRun);
  const stressRun = mergeStressRun(previous?.stressRun, message.stressRun);
  const room: RoomStateMessage = {
    ...message,
    files,
    consoleInput,
    ...(testRun ? { testRun } : {}),
    ...(stressRun ? { stressRun } : {}),
  };

  return {
    ...state,
    room,
    remoteRevs: bumped(state.remoteRevs, replaced),
    serverTimeOffsetMs: Number.isNaN(serverMs)
      ? state.serverTimeOffsetMs
      : serverMs - receivedAt,
    // A cursor belongs to whoever holds control. The server also says when
    // it is gone; this covers the moment between the two messages.
    cursor:
      state.cursor && state.cursor.userName === message.currentController ? state.cursor : null,
  };
}

/** Someone points at lines. Their earlier pointer, and expired ones, are dropped. */
export function addPointer(
  state: RoomClientState,
  pointer: Omit<Pointer, "id">,
  now: number
): RoomClientState {
  const kept = state.pointers.filter(
    (existing) => existing.userName !== pointer.userName && pointerPhase(existing, now) !== "gone"
  );

  return {
    ...state,
    pointers: [...kept, { ...pointer, id: state.nextPointerId }],
    nextPointerId: state.nextPointerId + 1,
  };
}

export function applyServerMessage(
  state: RoomClientState,
  message: ServerMessage,
  receivedAt: number,
  context: LocalEditContext
): RoomClientState {
  switch (message.type) {
    case "room_state":
      return applyRoomState(state, message, receivedAt, context);

    case "file_updated": {
      if (!state.room) return state;

      return {
        ...state,
        remoteRevs: bumped(state.remoteRevs, [message.path]),
        room: {
          ...state.room,
          files: state.room.files.map((file) =>
            file.path === message.path ? { ...file, content: message.content } : file
          ),
        },
      };
    }

    case "console_input_updated":
      return state.room
        ? { ...state, room: { ...state.room, consoleInput: message.consoleInput } }
        : state;

    case "run_result": {
      const status = statusOf(message);
      const inProgress = status === "queued" || status === "running";
      const previous = state.output;
      // Output that already arrived for this run stays while it runs.
      const live =
        inProgress && message.runId !== undefined
          ? previous?.liveRunId === message.runId && previous.live
            ? previous.live
            : { stdout: "", stderr: "" }
          : undefined;

      return {
        ...state,
        output: {
          text: message.output,
          status,
          runner: message.runner,
          receivedAt,
          ...(message.kind === "tests" || message.kind === "stress" ? { kind: message.kind } : {}),
          ...(message.stopped ? { stopped: true } : {}),
          ...(message.runId !== undefined ? { liveRunId: message.runId } : {}),
          ...(live ? { live } : {}),
        },
      };
    }

    case "run_output":
      return applyRunOutput(state, message, receivedAt);

    case "control_countdown":
      return { ...state, countdown: readCountdown(message) };

    case "session":
      // A new connection: the server says again if a countdown is running.
      return { ...state, countdown: null };

    case "cursor_updated": {
      if (message.userName === context.userName) return state;

      if (message.selections.length === 0) {
        return state.cursor?.userName === message.userName ? { ...state, cursor: null } : state;
      }

      return {
        ...state,
        cursor: { userName: message.userName, path: message.path, selections: message.selections },
      };
    }

    case "pointed":
      return addPointer(
        state,
        {
          userName: message.userName,
          path: message.path,
          startLine: message.startLine,
          endLine: message.endLine,
          expiresAt: receivedAt + pointerLifetime(message.ttlMs),
          source: "remote",
        },
        receivedAt
      );

    case "test_case_result":
      return applyTestCase(state, message);

    case "stress_progress": {
      const stressRun = applyStressProgress(state.room?.stressRun, message);

      return state.room && stressRun !== state.room.stressRun
        ? { ...state, room: { ...state.room, stressRun } }
        : state;
    }

    default:
      return state;
  }
}

/** The controller typed in the editor. */
export function applyLocalFileEdit(
  state: RoomClientState,
  path: string,
  content: string
): RoomClientState {
  if (!state.room) return state;

  return {
    ...state,
    room: {
      ...state.room,
      files: state.room.files.map((file) =>
        file.path === path ? { ...file, content } : file
      ),
    },
  };
}

export function applyLocalConsoleInput(
  state: RoomClientState,
  consoleInput: string
): RoomClientState {
  return state.room ? { ...state, room: { ...state.room, consoleInput } } : state;
}

export function showOutput(
  state: RoomClientState,
  output: RunOutput | null
): RoomClientState {
  return { ...state, output };
}

/**
 * What the Output tab shows: the live result or a run picked from the
 * history, else the room's most recent run, so someone who joins after a run
 * still sees its result. A run's text comes from its full record, which
 * `details` looks up and which may still be loading.
 */
export function displayedOutput(
  output: RunOutput | null,
  lastRun: RunSummary | undefined,
  details: (runId: string) => RunDetailsState | undefined
): RunOutput | null {
  const shown: RunOutput | null =
    output ??
    (lastRun
      ? {
          text: "",
          status: lastRun.status,
          runner: lastRun.runner,
          receivedAt: 0,
          runId: lastRun.id,
          ...(lastRun.stopped ? { stopped: true } : {}),
        }
      : null);

  if (shown?.runId === undefined) return shown;

  const entry = details(shown.runId);
  const text =
    entry?.state === "ready"
      ? entry.record.output || NO_SAVED_OUTPUT
      : entry?.state === "failed"
        ? `Could not load this run's output: ${entry.error}`
        : "Loading this run's output…";

  return { ...shown, text };
}
