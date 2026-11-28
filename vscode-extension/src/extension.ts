import * as vscode from "vscode";
import {
  checkFolderName,
  folderChoices,
  planSampleFiles,
  type CompanionProblem,
  type FolderChoice,
  type SampleFile,
} from "./companion";
import {
  COMPANION_DEFAULT_PORT,
  startCompanionListener,
  type CompanionListener,
} from "./companionListener";
import {
  clockAlertDecision,
  clockAlertThresholds,
  describeClockAlert,
  formatClock,
  formatDuration,
  getContestClock,
  parseLengthInput,
  type ClockAlertMemory,
} from "./contestClock";
import { idleLossMessage } from "./controlCountdown";
import { controlRequestNotificationDecision } from "./controlRequestNotifications";
import { createRoom as createRoomOnServer } from "./createRoom";
import {
  describeLines,
  linesOfSelection,
  POINT_LIMIT,
  toWireSelections,
  type Pointer,
  type PresenceSnapshot,
  type RemoteCursor,
} from "./presence";
import { PresenceDecorations } from "./presenceDecorations";
import type {
  Capability,
  ClientDescription,
  ClientMessage,
  CursorSelection,
  MemberRole,
  RoomStateMessage,
  RunConfig,
  RunDetails,
  RunOptions,
  RunRecord,
  RunSource,
  RunSummary,
  StressRun,
} from "./protocol";
import { fetchReview, formatReviewReport, localTime, runSourcePath } from "./review";
import { JoinError, RoomClient } from "./roomClient";
import { RunOutputLog, type ChannelUpdate } from "./runOutput";
import {
  inputUri,
  InputFileSystemProvider,
  RoomFileSystemProvider,
  roomUri,
} from "./roomFileSystemProvider";
import { roomMenuItems, teammatesWhoCanTakeControl } from "./roomMenu";
import { findFile } from "./roomModel";
import { fetchServerCapabilities } from "./serverFeatures";
import {
  formatSeconds,
  hasRunConfig,
  parseTimeLimitSeconds,
  readRunConfig,
  readRunConfigChange,
  runSettingChoices,
  runSettingsSummary,
} from "./runSettings";
import { isRunnablePath, RUNNABLE_LANGUAGES } from "./languages";
import {
  formatRoomCode,
  INPUT_SCHEME,
  parseRoomUri,
  ROOM_SCHEME,
  roomKey,
  roomRootUriString,
  seatFolderName,
} from "./roomUris";
import { fetchRunDetails, inlineRecord, RunDetailsCache } from "./runDetails";
import {
  createSessionRegistry,
  type RoomIdentity,
  type SessionRegistry,
} from "./sessionRegistry";
import {
  findStressProgram,
  runnableFiles,
  STRESS_HINT,
  stressCaseFiles,
  stressFoundCase,
  stressOutcomeMessage,
  stressProgressText,
} from "./stressResults";
import { testConversationUri, TestOutputProvider, testOutputUri } from "./testOutputProvider";
import {
  describeTest,
  findInteractor,
  hasSampleTests,
  INTERACTIVE_HINT,
  programFailed,
  TEST_NAMING_HINT,
  TEST_OUTPUT_SCHEME,
  testResultText,
  testViewItems,
  type TestViewItem,
} from "./testResults";
import {
  ControlViewProvider,
  createStatusBar,
  MembersViewProvider,
  RoomViewProvider,
  RunHistoryViewProvider,
  TestsViewProvider,
  type MemberNode,
} from "./views";

const TYPING_SYNC_DELAY_MS = 80;
/** How long before control passes from this idle window it saves what was typed. */
const SAVE_BEFORE_HANDOVER_MS = 2000;
/** Optional protocol features this extension understands (see `Capability`). */
const CAPABILITIES: Capability[] = [
  "handoff",
  "lock",
  "idle",
  "roles",
  "presence",
  "runs",
  "restore",
  "review",
  "tests",
  "stop",
  "stress",
  "run_config",
  "live_output",
  "interactive",
];
/** Read-only documents that commands open: a run's file, a review. */
const VIEW_SCHEME = "icpc-live-view";
const RESTORE = "Restore";
const RESTORE_AS_COPY = "Restore as Copy";

let client: RoomClient;
let registry: SessionRegistry;
let presenceDecorations: PresenceDecorations;
/** How this extension introduces itself to the server. */
let clientDescription: ClientDescription | undefined;
let output: vscode.OutputChannel;
/** The history run the output panel shows or is loading, if any. */
let outputRunId: string | undefined;
/** Run records fetched for Run History, for the room they belong to. */
let runDetails: { room: string; cache: RunDetailsCache } | undefined;
/** The text of each open read-only document, by URI. */
const viewDocuments = new Map<string, string>();
const viewDocumentChanged = new vscode.EventEmitter<vscode.Uri>();
/** What the output channel shows of the room's runs, with live output. */
const runLog = new RunOutputLog();
let lastControlRequestKey: string | null = null;
let restoringText = false;
const pendingSync = new Map<string, { document: vscode.TextDocument; timer: ReturnType<typeof setTimeout> }>();

// --- read-only without control --------------------------------------------------

let roomProvider: RoomFileSystemProvider;
let roomFileSystem: vscode.Disposable | undefined;
let roomFileSystemReadonly: boolean | undefined;
let accessSync: Promise<void> = Promise.resolve();

/**
 * (Re-)register the room's file system as read-only or writable.
 *
 * Declaring the whole file system read-only is what makes VS Code itself
 * refuse changes up front: New File, New Folder, Rename and Delete are greyed
 * out in the Explorer and editors are locked, so a member without control is
 * stopped when they reach for the button, not after typing a name. VS Code
 * takes this flag at registration, so it is registered again when it flips.
 */
function registerRoomFileSystem(readonly: boolean): void {
  if (roomFileSystemReadonly === readonly) return;

  const message = new vscode.MarkdownString(
    "Only the member with control can change files in this ICPC Live room. " +
      "[Request Control](command:icpcLive.requestControl)"
  );

  message.isTrusted = { enabledCommands: ["icpcLive.requestControl"] };

  roomFileSystem?.dispose();
  roomFileSystemReadonly = readonly;
  roomFileSystem = vscode.workspace.registerFileSystemProvider(ROOM_SCHEME, roomProvider, {
    isCaseSensitive: true,
    isReadonly: readonly ? message : false,
  });
}

/** Bring the file system's read-only state in line with who has control. */
function syncFileSystemAccess(): void {
  accessSync = accessSync
    .then(async () => {
      if (!client.canEdit === roomFileSystemReadonly) return;

      if (!client.canEdit) {
        // Unsaved documents are settled while saving is still possible.
        await settleDocumentsAfterLosingControl();
      }

      registerRoomFileSystem(!client.canEdit);
      await vscode.commands.executeCommand("workbench.files.action.refreshFilesExplorer");
    })
    .then(undefined, (error: unknown) => {
      console.error("[ICPC Live] could not update file access", error);
    });
}

/** The questions an import from Competitive Companion asks. */
export type CompanionPrompts = {
  /** The folder for the samples; undefined cancels the import. */
  chooseFolder: (problem: CompanionProblem, choices: FolderChoice[]) => Thenable<string | undefined>;
  /**
   * Tests with the new tests' names exist: replace them, or add the new ones
   * after them (`adding` has the names they would get). undefined cancels.
   */
  chooseExisting: (
    problem: CompanionProblem,
    folder: string,
    replacing: SampleFile[],
    adding: SampleFile[]
  ) => Thenable<"replace" | "after" | undefined>;
};

/** What integration tests reach through `extension.exports`. */
export type ExtensionApi = {
  client: RoomClient;
  flushTyping: () => void;
  /** What Join Room does once the server, code and name have been typed. */
  enterRoom: (identity: RoomIdentity) => Promise<void>;
  companion: {
    /** The port the listener is on, or null while it is not listening. */
    port: () => number | null;
    /** Tests replace these to answer instead of a person. */
    prompts: CompanionPrompts;
  };
  /**
   * The controller's cursor and the pointers this window draws right now.
   * VS Code cannot read decorations back, so tests look here.
   */
  presence: () => PresenceSnapshot;
  /** The lines of the Tests view, as it shows them now. */
  testViewItems: () => TestViewItem[];
  /** What the run settings item in the status bar shows; undefined while hidden. */
  runSettingsStatus: () => string | undefined;
  /** The output channel's text for the latest run, with its live output. */
  runOutputText: () => string;
};

export function activate(context: vscode.ExtensionContext): ExtensionApi {
  registry = createSessionRegistry(context.globalState);
  clientDescription = { app: "vscode", version: String(context.extension.packageJSON.version) };
  client = new RoomClient({
    tokens: registry,
    client: clientDescription,
    capabilities: CAPABILITIES,
  });
  output = vscode.window.createOutputChannel("ICPC Live");
  presenceDecorations = new PresenceDecorations(
    (now) => client.presence.snapshot(now),
    (uri) => roomPathOf(uri)
  );

  roomProvider = new RoomFileSystemProvider(client);
  // Nothing can be edited before the room is joined.
  registerRoomFileSystem(true);

  const roomView = new RoomViewProvider(client);
  const membersView = new MembersViewProvider(client);
  const testsView = new TestsViewProvider(client);
  const runHistoryView = new RunHistoryViewProvider(client);
  const controlProvider = new ControlViewProvider(client);
  const controlView = vscode.window.createTreeView("icpcLive.control", {
    treeDataProvider: controlProvider,
  });
  const statusBar = createStatusBar(client);

  /** Menus, buttons and welcome text in package.json depend on these. */
  function updateContext(): void {
    const state = client.state;
    const set = (key: string, value: boolean) =>
      void vscode.commands.executeCommand("setContext", `icpcLive.${key}`, value);

    set("joined", state !== null);
    set("canEdit", client.canEdit);
    set("isController", client.isController);
    // A coach watches: menus that ask for control or lock the room are hidden.
    set("isCoach", state !== null && client.isCoach);
    set("controlRequested", Boolean(state?.controlRequests.includes(client.userName)));
    set("locked", state?.locked === true);
    set("testsSupported", client.can("tests"));
    set("runConfigSupported", client.can("run_config"));
    set("running", Boolean(state?.running));
    // Run turns into Stop in the editor title while something runs.
    set("canStop", client.canEdit && Boolean(state?.running) && client.can("stop"));
    set("stressSupported", client.can("stress"));
    set("interactiveSupported", client.can("interactive"));
    set("stressCaseSaved", Boolean(client.stressRun && stressCaseFiles(client.stressRun)));

    // Which optional features this room's server has, e.g. `icpcLive.server.handoff`
    // or `icpcLive.server.presence`.
    for (const cap of CAPABILITIES) set(`server.${cap}`, client.can(cap));

    updateCountdown();
  }

  // While control is about to pass from an idle controller, the time left
  // is shown in the Control view and kept current.
  let countdownTimer: ReturnType<typeof setInterval> | undefined;

  function updateCountdown(): void {
    controlView.description = controlProvider.describe();

    const running = client.controlCountdown !== null;

    if (running) controlProvider.refresh();

    if (running && !countdownTimer) {
      countdownTimer = setInterval(updateCountdown, 1000);
    } else if (!running && countdownTimer) {
      clearInterval(countdownTimer);
      countdownTimer = undefined;
      controlProvider.refresh();
    }
  }

  context.subscriptions.push(
    output,
    { dispose: () => roomFileSystem?.dispose() },
    vscode.workspace.registerFileSystemProvider(
      INPUT_SCHEME,
      new InputFileSystemProvider(client),
      { isCaseSensitive: true }
    ),
    vscode.workspace.registerTextDocumentContentProvider(
      TEST_OUTPUT_SCHEME,
      new TestOutputProvider(client)
    ),
    vscode.window.registerTreeDataProvider("icpcLive.room", roomView),
    vscode.window.registerTreeDataProvider("icpcLive.members", membersView),
    vscode.window.registerTreeDataProvider("icpcLive.tests", testsView),
    vscode.window.registerTreeDataProvider("icpcLive.runHistory", runHistoryView),
    controlView,
    client.onDidChangeStatus(updateContext),
    client.onDidChangeStressRun(updateContext),
    client.onDidChangeStatus(syncFileSystemAccess),
    client.onDidChangeCountdown(() => {
      updateCountdown();
      scheduleSaveBeforeHandover();
    }),
    { dispose: () => clearInterval(countdownTimer) },
    { dispose: () => clearTimeout(handoverSaveTimer) },
    statusBar,
    vscode.workspace.onDidChangeTextDocument(onDocumentChanged),
    vscode.window.onDidChangeActiveTextEditor(onActiveEditorChanged),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("icpcLive.companion")) void syncCompanionListener();
    }),
    { dispose: stopCompanionListener },
    vscode.window.onDidChangeTextEditorSelection((event) => queueCursor(event.textEditor)),
    presenceDecorations,
    vscode.window.onDidChangeVisibleTextEditors(() => presenceDecorations.render()),
    // A file can change after the cursor in it arrived (VS Code reads it
    // again a moment later), so the decorations are placed again.
    vscode.workspace.onDidChangeTextDocument(({ document }) => {
      if (showsPresence(document)) presenceDecorations.render();
    }),
    client.onDidChangePresence((change) => {
      presenceDecorations.render();

      if (change.kind === "cursor") {
        followCursor(change.cursor);
      } else if (change.pointer.source === "remote") {
        offerPointer(change.pointer);
      }
    }),
    { dispose: () => client.disconnect() },
    { dispose: () => clearInterval(clockAlertTimer) },

    command("icpcLive.createRoom", createRoom),
    command("icpcLive.joinRoom", () => joinRoom()),
    command("icpcLive.leaveRoom", leaveRoom),
    command("icpcLive.copyInvite", copyInvite),
    command("icpcLive.showRoomMenu", showRoomMenu),
    command("icpcLive.requestControl", requestControl),
    command("icpcLive.requestControlButton", requestControl),
    command("icpcLive.approveControl", (node?: MemberNode) => answerControlRequest(true, node)),
    command("icpcLive.rejectControl", (node?: MemberNode) => answerControlRequest(false, node)),
    command("icpcLive.giveControl", (node?: MemberNode) => giveControl(node)),
    command("icpcLive.lockRoom", () => setRoomLock(true)),
    command("icpcLive.unlockRoom", () => setRoomLock(false)),
    command("icpcLive.runCode", runCode),
    command("icpcLive.runTests", runTests),
    command("icpcLive.runInteractive", runInteractive),
    command("icpcLive.stopRun", stopRun),
    command("icpcLive.stressTest", stressTest),
    command("icpcLive.showStressCase", showStressCase),
    command("icpcLive.runSettings", runSettings),
    command("icpcLive.showTestResult", showTestResult),
    command("icpcLive.editInput", editInput),
    command("icpcLive.setStdinMode", setStdinMode),
    command("icpcLive.clockMenu", clockMenu),
    command("icpcLive.pointHere", pointHere),
    command("icpcLive.openRunOutput", showRunOutput),
    command("icpcLive.showRunSource", showRunSource),
    command("icpcLive.restoreRunFile", restoreRunFile),
    command("icpcLive.showReview", showReview),
    viewDocumentChanged,
    vscode.workspace.registerTextDocumentContentProvider(VIEW_SCHEME, {
      onDidChange: viewDocumentChanged.event,
      provideTextDocumentContent: (uri) => viewDocuments.get(uri.toString()) ?? "",
    }),
    vscode.workspace.onDidCloseTextDocument((document) => {
      if (document.uri.scheme === VIEW_SCHEME) viewDocuments.delete(document.uri.toString());
    })
  );

  client.onDidChangeState(({ previous, current, accessChanged }) => {
    updateContext();

    if (accessChanged || current === null) syncFileSystemAccess();

    // Competitive Companion is listened for while this window is in a room.
    if ((previous === null) !== (current === null)) void syncCompanionListener();

    // Whoever just got control shares where their cursor already is.
    if (accessChanged && client.canEdit) queueCursor(vscode.window.activeTextEditor);

    // Files may have been renamed or deleted under a cursor or pointer.
    presenceDecorations.render();

    notifyControlRequest();
    watchClockAlerts();
    notifyIdleLoss(previous, current);

    if (previous?.currentController !== current?.currentController) scheduleSaveBeforeHandover();

    if (previous === null && current !== null) {
      // VS Code adds extension sections to the Explorer collapsed. Open ours
      // on joining, without taking the keyboard away from the editor, so the
      // Request Control button is in view next to the file tree.
      void vscode.commands
        .executeCommand("icpcLive.control.focus", { preserveFocus: true })
        .then(undefined, () => undefined);
    }

    if (current && current.activeFilePath !== previous?.activeFilePath) {
      void followActiveFile(current.activeFilePath, previous === null);
    }
  });

  client.onDidReceiveRunResult((result) => {
    outputRunId = undefined;
    showInOutput(runLog.result(result));

    if (result.status !== "queued" && result.status !== "running") {
      output.show(true);
    }
  });

  // What a running program prints is added as it arrives. The final result
  // then replaces it with the whole output.
  client.onDidReceiveRunOutput((message) => showInOutput(runLog.output(message)));

  // Everyone watches a test run that starts, in the Tests view.
  let shownTestRunId = "";

  client.onDidChangeTestRun((run) => {
    if (!run || run.id === shownTestRunId) return;

    const firstSeen = shownTestRunId === "" && run.state !== "running";

    shownTestRunId = run.id;

    // A run that was already over when this window joined is not news.
    if (firstSeen) return;

    void vscode.commands
      .executeCommand("icpcLive.tests.focus", { preserveFocus: true })
      .then(undefined, () => undefined);
  });

  client.onDidReceiveError(({ message }) => {
    void vscode.window.showErrorMessage(`ICPC Live: ${message}`);
  });

  client.onDidEnd(({ reason, message }) => {
    cancelPendingTyping();

    if (reason === "left") return;

    const again = reason === "replaced" ? "Use This Window" : "Join Again…";

    void vscode.window
      .showWarningMessage(`ICPC Live: ${message}.`, again)
      .then((choice) => {
        if (choice !== again) return;

        const identity = client.identity;

        if (reason === "replaced" && identity) {
          void connectHere(identity);
        } else {
          void joinRoom(identity || undefined);
        }
      });
  });

  updateContext();
  void connectToOpenRoomFolder();

  return {
    client,
    flushTyping,
    enterRoom,
    companion: {
      port: () => companionListener?.listener.port ?? null,
      prompts: companionPrompts,
    },
    presence: () => client.presence.snapshot(Date.now()),
    testViewItems: () => testViewItems(client.testRun),
    runSettingsStatus: () => statusBar.settingsText(),
    runOutputText: () => runLog.text,
  };
}

function showInOutput(update: ChannelUpdate | null): void {
  if (!update) return;

  if ("replace" in update) {
    output.clear();
    output.append(update.replace);
  } else {
    output.append(update.append);
  }

  if (update.reveal) output.show(true);
}

export function deactivate(): void {
  cancelPendingTyping();
  client?.disconnect();
}

function command<A extends unknown[]>(
  id: string,
  handler: (...args: A) => unknown
): vscode.Disposable {
  return vscode.commands.registerCommand(id, async (...args: unknown[]) => {
    try {
      // `executeCommand` resolves to what the handler returns.
      return await handler(...(args as A));
    } catch (error) {
      void vscode.window.showErrorMessage(
        `ICPC Live: ${error instanceof Error ? error.message : String(error)}`
      );
      return undefined;
    }
  });
}

// --- joining ------------------------------------------------------------------

/** The seat this window's folder stands for, if it is a room folder. */
function openSeat(): { roomKey: string; folderName: string } | null {
  const folder = vscode.workspace.workspaceFolders?.find(
    (candidate) => candidate.uri.scheme === ROOM_SCHEME
  );

  if (!folder) return null;

  const location = parseRoomUri(folder.uri.authority, folder.uri.path);

  return location.kind === "entry"
    ? { roomKey: location.roomKey, folderName: location.folderName }
    : null;
}

/** Whether this window's folder is the one for `identity`'s seat. */
function isOpenSeat(identity: { roomId: string; userName: string }): boolean {
  const open = openSeat();

  return (
    open !== null &&
    open.roomKey === roomKey(identity.roomId) &&
    open.folderName === seatFolderName(identity)
  );
}

function testIdentity(): RoomIdentity | undefined {
  // Lets the integration tests start VS Code directly inside a room.
  const raw = process.env.ICPC_LIVE_TEST_IDENTITY;

  if (!raw) return undefined;

  try {
    const value = JSON.parse(raw) as RoomIdentity;

    return typeof value.serverUrl === "string" &&
      typeof value.roomId === "string" &&
      typeof value.userName === "string"
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

/** A window opened on a room folder joins that room by itself. */
async function connectToOpenRoomFolder(): Promise<void> {
  const open = openSeat();

  if (!open) return;

  const identity = registry.getIdentity(open.roomKey, open.folderName) || testIdentity();

  if (!identity || !isOpenSeat(identity)) {
    const choice = await vscode.window.showWarningMessage(
      "ICPC Live: this window is on a room folder, but this VS Code has no saved seat for it.",
      "Join Room…"
    );

    if (choice) await joinRoom();
    return;
  }

  await connectHere(identity);
}

async function connectHere(identity: RoomIdentity): Promise<boolean> {
  try {
    await client.connect(identity);
    registry.saveIdentity(client.identity || identity);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const choice = await vscode.window.showErrorMessage(
      `ICPC Live: could not join room ${formatRoomCode(identity.roomId)}. ${message}`,
      "Join Again…"
    );

    if (choice) await joinRoom(identity);
    return false;
  }
}

async function askServerUrl(): Promise<string | undefined> {
  const config = vscode.workspace.getConfiguration("icpcLive");
  const value = await vscode.window.showInputBox({
    title: "ICPC Live server",
    prompt: "Address of the ICPC Live server your team uses",
    value: config.get<string>("serverUrl") || "http://localhost:3001",
    ignoreFocusOut: true,
    validateInput: (text) => {
      try {
        const url = new URL(text.trim());
        return /^(https?|wss?):$/.test(url.protocol) ? null : "Use an http(s) address";
      } catch {
        return "Enter an address such as https://example.com";
      }
    },
  });

  if (!value) return undefined;

  const serverUrl = value.trim().replace(/\/+$/, "");

  await config.update("serverUrl", serverUrl, vscode.ConfigurationTarget.Global);
  return serverUrl;
}

async function askUserName(suggested?: string): Promise<string | undefined> {
  const value = await vscode.window.showInputBox({
    title: "Your name",
    prompt: "Shown to your teammates in the room",
    value: suggested ?? registry.getLastName(),
    ignoreFocusOut: true,
    validateInput: (text) => {
      const name = text.trim();

      if (!name) return "Enter your name";
      return name.length > 32 ? "Names can be up to 32 characters" : null;
    },
  });

  return value?.trim() || undefined;
}

/**
 * Join a room and show it. The join is done first, from this window, so a
 * wrong code or a taken name is reported before anything is opened.
 */
async function enterRoom(identity: RoomIdentity): Promise<void> {
  // Only this window's own seat is joined in place. Joining the same room
  // under another name is another member, and gets a window of its own.
  if (isOpenSeat(identity)) {
    await connectHere(identity);
    return;
  }

  const probe = new RoomClient({
    tokens: registry,
    client: clientDescription,
    capabilities: CAPABILITIES,
  });
  let joined: RoomIdentity;

  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "ICPC Live: joining the room…" },
      () => probe.connect(identity)
    );
    joined = probe.identity || identity;
  } catch (error) {
    throw error instanceof JoinError ? new Error(error.message) : error;
  } finally {
    // The seat is kept by its token; the room window takes it from here.
    probe.disconnect();
  }

  // Asked to coach but given a team seat: never without saying so. A name
  // that already has a seat keeps its role.
  if (identity.role === "coach" && joined.role !== "coach") {
    void vscode.window.showWarningMessage(
      `ICPC Live: you joined as a member of the team, not as a coach: the name "${joined.userName}" already has a team seat in this room, and a seat keeps its role.`
    );
  }

  registry.saveIdentity(joined);
  registry.setLastName(joined.userName);

  await vscode.commands.executeCommand(
    "vscode.openFolder",
    vscode.Uri.parse(roomRootUriString(joined), true),
    // Never replace a folder the user already has open.
    { forceNewWindow: Boolean(vscode.workspace.workspaceFolders?.length) }
  );
}

async function joinRoom(previous?: RoomIdentity): Promise<void> {
  const serverUrl = await askServerUrl();
  if (!serverUrl) return;

  // Asked while the code and name are typed.
  const features = fetchServerCapabilities(serverUrl);
  const code = await vscode.window.showInputBox({
    title: "Team code",
    prompt: "The 6-character code your teammate shared, for example ABC-DEF",
    value: previous ? formatRoomCode(previous.roomId) : "",
    ignoreFocusOut: true,
    validateInput: (text) => (text.trim() ? null : "Enter the team code"),
  });
  if (!code) return;

  const userName = await askUserName(previous?.userName);
  if (!userName) return;

  const role = await askRole(await features, previous?.role);
  if (role === null) return;

  await enterRoom({ serverUrl, roomId: code.trim(), userName, ...(role ? { role } : {}) });
}

/**
 * Join as a member of the team or as a coach. Asked only when the server is
 * known to have coach seats: an older one would quietly give a team seat.
 * Undefined for the team, null when the question was dismissed.
 */
async function askRole(
  serverCaps: string[],
  previous: MemberRole | undefined
): Promise<MemberRole | undefined | null> {
  if (!serverCaps.includes("roles")) return undefined;

  const team = {
    label: "$(account) A member of the team",
    description: "edit and run code while you hold control",
    role: undefined,
  };
  const coach = {
    label: "$(eye) A coach",
    description: "watch the team, without taking one of its seats or ever holding control",
    role: "coach" as const,
  };
  const choice = await vscode.window.showQuickPick(previous === "coach" ? [coach, team] : [team, coach], {
    title: "Join as…",
    ignoreFocusOut: true,
  });

  return choice ? choice.role : null;
}

async function createRoom(): Promise<void> {
  const serverUrl = await askServerUrl();
  if (!serverUrl) return;

  const userName = await askUserName();
  if (!userName) return;

  const room = await createRoomOnServer(serverUrl, userName);

  await enterRoom({ serverUrl, roomId: room.roomId, userName });
}

async function leaveRoom(): Promise<void> {
  const state = client.state;

  if (!state) return;

  // Leaving gives the seat up, and a locked room takes no new seats. The lock
  // only clears by itself once nobody else has a seat.
  const lockedOut =
    state.locked === true &&
    state.memberStates.some((member) => member.name !== client.userName);
  const confirmed = await vscode.window.showWarningMessage(
    "Leave this ICPC Live room?",
    {
      modal: true,
      detail:
        "Your name is freed and control passes to a teammate if you hold it. The room and its files stay for the rest of the team." +
        (lockedOut
          ? " The room is locked, so you cannot join it again, under any name, until a teammate inside unlocks it."
          : ""),
    },
    "Leave Room"
  );

  if (confirmed !== "Leave Room") return;

  const identity = client.identity;

  flushTyping();
  client.leave();

  if (!identity) return;

  registry.forgetIdentity(identity);

  if (isOpenSeat(identity)) {
    await vscode.commands.executeCommand("workbench.action.closeFolder");
  }
}

function requireRoom(): NonNullable<RoomClient["state"]> {
  if (!client.state) {
    throw new Error("Join a room first (ICPC Live: Join Room).");
  }

  return client.state;
}

async function copyInvite(): Promise<void> {
  const state = requireRoom();
  const server = (client.identity?.serverUrl || "").replace(/\/+$/, "");
  const link = `${server}/r/${state.roomId}`;

  await vscode.env.clipboard.writeText(link);
  void vscode.window.showInformationMessage(
    `Copied the invite link. Team code: ${formatRoomCode(state.roomId)}`
  );
}

// --- control ------------------------------------------------------------------

function requestControl(): void {
  requireRoom();

  if (client.isController) {
    void vscode.window.showInformationMessage("ICPC Live: you already have control.");
    return;
  }

  if (client.isCoach) {
    throw new Error("Coaches watch the room; they cannot take control.");
  }

  client.send({ type: "request_control" });
}

async function answerControlRequest(approve: boolean, node?: MemberNode): Promise<void> {
  const state = requireRoom();
  const target =
    node?.name ||
    (state.controlRequests.length === 1
      ? state.controlRequests[0]
      : await vscode.window.showQuickPick(state.controlRequests, {
          title: approve ? "Give control to…" : "Decline request from…",
        }));

  if (!target) {
    if (state.controlRequests.length === 0) {
      void vscode.window.showInformationMessage("ICPC Live: nobody is asking for control.");
    }
    return;
  }

  if (!approve) {
    client.send({ type: "reject_control", targetUserName: target });
    return;
  }

  await letControlGo({ type: "approve_control", targetUserName: target });
}

/** Give control to a teammate who has not asked for it. */
async function giveControl(node?: MemberNode): Promise<void> {
  const state = requireRoom();

  if (!client.canEdit) {
    throw new Error(
      client.isController
        ? "You are offline. Control can be given away once the connection is back."
        : "Only the member with control can give it to someone."
    );
  }

  if (!client.can("handoff")) {
    throw new Error(
      "This room's server cannot give control directly. Ask your teammate to request control."
    );
  }

  const teammates = teammatesWhoCanTakeControl(state, client.userName);

  if (!node && teammates.length === 0) {
    void vscode.window.showInformationMessage("ICPC Live: no teammate is connected right now.");
    return;
  }

  const target =
    node?.name ?? (await vscode.window.showQuickPick(teammates, { title: "Give control to…" }));

  if (!target) return;

  await letControlGo({ type: "give_control", targetUserName: target });
}

/** Hand control over with `message`, which names who gets it. */
async function letControlGo(message: ClientMessage): Promise<void> {
  // Everything typed must reach the room, and be saved here, before the
  // files turn read-only for this window.
  flushTyping();
  await saveDirtyRoomDocuments();
  client.send(message);
}

function notifyControlRequest(): void {
  const decision = controlRequestNotificationDecision(
    client.state,
    client.userName,
    lastControlRequestKey
  );

  lastControlRequestKey = decision.nextNotificationKey;

  const requester = decision.requester;

  if (!requester) return;

  // Where the server hands control over by itself, say so: the countdown is
  // in the ICPC Live section next to the file tree.
  const idleNote = client.can("idle")
    ? " If you stay idle, it passes to them automatically; typing, running code or Decline keeps it with you."
    : "";

  void vscode.window
    .showInformationMessage(
      `${requester} is asking for control of the ICPC Live room.${idleNote}`,
      "Give Control",
      "Decline"
    )
    .then((choice) => {
      if (!choice || !client.state?.controlRequests.includes(requester)) return;

      return answerControlRequest(choice === "Give Control", { kind: "request", name: requester });
    })
    .then(undefined, (error: unknown) => {
      void vscode.window.showErrorMessage(
        `ICPC Live: ${error instanceof Error ? error.message : String(error)}`
      );
    });
}

let handoverSaveTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * While control is about to pass from this window because it stands idle,
 * save what was typed shortly before, as handing control over by hand does.
 * Once control has moved the files are read-only and VS Code cannot save
 * them, so they would stay marked unsaved. The text is in the room already:
 * saving sends nothing, and so does not count as activity.
 */
function scheduleSaveBeforeHandover(): void {
  clearTimeout(handoverSaveTimer);
  handoverSaveTimer = undefined;

  const countdown = client.controlCountdown;

  if (!countdown || !client.isController) return;

  const serverNow = Date.now() + client.serverTimeOffsetMs;

  handoverSaveTimer = setTimeout(
    () => {
      handoverSaveTimer = undefined;

      if (!client.canEdit || !client.controlCountdown) return;

      flushTyping();
      void saveDirtyRoomDocuments().then(undefined, (error: unknown) => {
        console.error("[ICPC Live] could not save before the hand-over", error);
      });
    },
    Math.max(0, countdown.deadline - serverNow - SAVE_BEFORE_HANDOVER_MS)
  );
}

/**
 * Control passed to a teammate while this member was away. The notification
 * stays until they are back, which a status bar change alone would not do.
 */
function notifyIdleLoss(previous: RoomStateMessage | null, current: RoomStateMessage | null): void {
  const message = idleLossMessage(previous, current, client.userName);

  if (!message) return;

  void vscode.window
    .showInformationMessage(`ICPC Live: ${message}`, "Request Control")
    .then((choice) => {
      if (choice) return vscode.commands.executeCommand("icpcLive.requestControl");
    })
    .then(undefined, () => undefined);
}

async function showRoomMenu(): Promise<void> {
  const state = requireRoom();
  const items = roomMenuItems(state, {
    userName: client.userName,
    isController: client.isController,
    isCoach: client.isCoach,
    can: (cap) => client.can(cap),
    runOptions: client.runOptions,
  });

  const choice = await vscode.window.showQuickPick(items, {
    title: `You are ${client.userName} in room ${formatRoomCode(state.roomId)}`,
  });

  if (!choice) return;

  if (choice.run.startsWith("approve:")) {
    await answerControlRequest(true, { kind: "request", name: choice.run.slice("approve:".length) });
  } else if (choice.run.startsWith("give:")) {
    await giveControl({ kind: "member", name: choice.run.slice("give:".length) });
  } else {
    await vscode.commands.executeCommand(choice.run);
  }
}

// --- room lock ------------------------------------------------------------------

/** Keep new names out of the room, or let them in again. Any member of the team may. */
function setRoomLock(locked: boolean): void {
  requireRoom();

  if (!client.can("lock")) {
    throw new Error("This room's server cannot lock rooms.");
  }

  if (client.isCoach) {
    throw new Error("Only the team can lock or unlock the room, not a coach.");
  }

  client.send({ type: "set_room_lock", locked });
}

// --- running ------------------------------------------------------------------

function roomPathOf(uri: vscode.Uri | undefined): string | null {
  if (!uri || uri.scheme !== ROOM_SCHEME) return null;

  const location = parseRoomUri(uri.authority, uri.path);
  const seat = client.identity;

  return seat &&
    location.kind === "entry" &&
    location.roomKey === roomKey(seat.roomId) &&
    location.folderName === seatFolderName(seat) &&
    location.path !== ""
    ? location.path
    : null;
}

function runCode(): void {
  const state = requireRoom();

  if (!client.canEdit) {
    throw new Error(
      client.isController
        ? "You are offline. Running resumes when the connection is back."
        : "Only the member with control can run code."
    );
  }

  const target = runTarget(state);

  if (!target || !findFile(state, target)) {
    throw new Error("Open a file to run it.");
  }

  if (!isRunnablePath(target)) {
    throw new Error(`Only ${RUNNABLE_LANGUAGES} files can be run.`);
  }

  // The server runs what it has, so what was just typed goes first.
  flushTyping();
  client.send({ type: "run_code", activeFilePath: target });
  outputRunId = undefined;
  output.clear();
  output.appendLine(`Running ${target}…`);
  output.show(true);
}

/** Run records fetched for the room this window is in, with its seat token. */
function runDetailsCache(): RunDetailsCache {
  const identity = client.identity;

  if (!identity) throw new Error("Join a room first (ICPC Live: Join Room).");

  const room = `${identity.serverUrl}|${identity.roomId}`;

  if (runDetails?.room !== room) {
    runDetails = {
      room,
      cache: new RunDetailsCache((runId) => {
        const token = registry.getToken(identity);

        if (!token) throw new Error("This window has no seat in the room. Join it again.");

        return fetchRunDetails(identity.serverUrl, identity.roomId, runId, token);
      }),
    };
  }

  return runDetails.cache;
}

/**
 * Show a run from Run History in the output panel. Newer servers list runs
 * without their output, so it is fetched the first time the run is opened.
 * Resolves to the full record.
 */
async function showRunOutput(run?: RunSummary | RunRecord): Promise<RunRecord | undefined> {
  if (!run) return undefined;

  // Live output of a run in progress stops being added to the panel.
  runLog.detach();

  let record = inlineRecord(run);

  outputRunId = run.id;

  if (!record) {
    output.clear();
    output.appendLine(`Loading the output of this run of ${run.filePath}…`);
    output.show(true);

    try {
      record = await runDetailsCache().load(run.id);
    } catch (error) {
      const message = `Could not load the output of that run. ${
        error instanceof Error ? error.message : String(error)
      }`;

      if (outputRunId === run.id) output.appendLine(message);
      throw new Error(message, { cause: error });
    }

    // Another run, or a new result, took the panel while this one loaded.
    if (outputRunId !== run.id) return record;
  }

  output.clear();
  output.append(record.output || "(No saved output)");
  output.show(true);
  return record;
}

/** Open text as a read-only document, or show it again with new text. */
async function showViewDocument(path: string, text: string): Promise<vscode.TextDocument> {
  const uri = vscode.Uri.from({ scheme: VIEW_SCHEME, path });

  viewDocuments.set(uri.toString(), text);
  viewDocumentChanged.fire(uri);

  const document = await vscode.workspace.openTextDocument(uri);

  await vscode.window.showTextDocument(document, { preview: true });
  return document;
}

/** The file a run executed, as it was when the run started. */
async function runSource(run: RunSummary | RunRecord): Promise<RunSource> {
  // Runs that came with their output are from servers that keep no files.
  const inline = inlineRecord(run);
  const details: RunDetails = inline ?? (await runDetailsCache().load(run.id));

  if (!details.source) {
    throw new Error(
      inline
        ? "This ICPC Live server does not keep the file a run used."
        : "This run is older than saved files, so its file was not kept."
    );
  }

  return details.source;
}

/** Run History's Show Source: the run's file, read-only. Resolves to the document. */
async function showRunSource(run?: RunSummary | RunRecord): Promise<vscode.TextDocument | undefined> {
  if (!run) return undefined;

  const source = await runSource(run);

  return showViewDocument(runSourcePath(run, source), source.content);
}

/**
 * Run History's Restore File: put the run's file back for the whole team,
 * or next to it as a copy. `answer` skips the question, as the integration
 * test does. Resolves to the restored file's path.
 */
async function restoreRunFile(
  run?: RunSummary | RunRecord,
  answer?: string
): Promise<string | undefined> {
  if (!run) return undefined;

  requireRoom();

  if (!client.can("restore")) {
    throw new Error("This ICPC Live server cannot restore files.");
  }

  if (!client.canEdit) {
    throw new Error(
      client.isController
        ? "You are offline. Restoring works again when the connection is back."
        : "Only the member with control can restore a file."
    );
  }

  const source = await runSource(run);
  const choice =
    answer ??
    (await vscode.window.showWarningMessage(
      `Restore ${source.path} as it was run at ${localTime(run.startedAt)}?`,
      {
        modal: true,
        detail:
          "Its current text is replaced for the whole team. Restore as Copy keeps it, and puts the run's file next to it under a new name.",
      },
      RESTORE,
      RESTORE_AS_COPY
    ));

  if (choice !== RESTORE && choice !== RESTORE_AS_COPY) return undefined;

  // What was typed reaches the room, and is saved here, first: the restored
  // text then replaces clean documents instead of conflicting with them.
  flushTyping();
  await saveDirtyRoomDocuments();
  await client.request(
    { type: "restore_run_file", runId: run.id, asCopy: choice === RESTORE_AS_COPY },
    // The restored file becomes the room's active file.
    (state) =>
      state.files.find((file) => file.path === state.activeFilePath)?.content === source.content
  );

  const path = client.state?.activeFilePath;
  const seat = client.identity;

  // Your editor does not follow the active file while you have control.
  if (path && seat) {
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(roomUri(seat, path)));
  }

  return path;
}

/** Who had the keyboard and every run, as a plain-text report. Resolves to the document. */
async function showReview(): Promise<vscode.TextDocument> {
  const state = requireRoom();
  const seat = client.identity;

  if (!client.can("review")) {
    throw new Error("This ICPC Live server does not offer a review yet.");
  }

  const token = seat ? registry.getToken(seat) : undefined;

  if (!seat || !token) throw new Error("This window has no seat in the room. Join it again.");

  const review = await fetchReview(seat.serverUrl, seat.roomId, token);
  const code = formatRoomCode(state.roomId);

  return showViewDocument(`/ICPC Live review ${code}.txt`, formatReviewReport(review, code));
}

/** The file to run or test: the open room file when it is a program, else the active file. */
function runTarget(state: NonNullable<RoomClient["state"]>): string {
  const open = roomPathOf(vscode.window.activeTextEditor?.document.uri);

  return open && isRunnablePath(open) ? open : state.activeFilePath;
}

function runTests(): void {
  const state = requireRoom();

  if (!client.can("tests")) {
    throw new Error("This ICPC Live server cannot run tests. It needs a newer server.");
  }

  if (!client.canEdit) {
    throw new Error(
      client.isController
        ? "You are offline. Running resumes when the connection is back."
        : "Only the member with control can run tests."
    );
  }

  const target = runTarget(state);

  if (!target || !findFile(state, target) || !isRunnablePath(target)) {
    throw new Error(`Open the solution to run the tests next to it. Files that run: ${RUNNABLE_LANGUAGES}.`);
  }

  // With an interactor next to the solution the tests are interactive, as
  // in the web app: feeding the interactor's input to the solution would
  // make no sense.
  if (client.can("interactive") && findInteractor(state.files, target)) {
    flushTyping();
    client.send({ type: "run_interactive", activeFilePath: target });
    return;
  }

  if (!hasSampleTests(state.files, target)) {
    void vscode.window.showInformationMessage(
      `ICPC Live: no tests next to ${target} yet. ${TEST_NAMING_HINT}`
    );
    return;
  }

  // The server runs what it has, so what was just typed goes first.
  flushTyping();
  client.send({ type: "run_tests", activeFilePath: target });
}

/**
 * Run the open solution against `interactor.*` next to it, on each test in
 * its folder (once with no input when there are none). The results are a
 * test run, in the Tests view.
 */
function runInteractive(): void {
  const state = requireRoom();

  if (!client.can("interactive")) {
    throw new Error("This ICPC Live server cannot run interactive problems. It needs a newer server.");
  }

  if (!client.canEdit) {
    throw new Error(
      client.isController
        ? "You are offline. Running resumes when the connection is back."
        : "Only the member with control can run interactive tests."
    );
  }

  const target = runTarget(state);

  if (!target || !findFile(state, target) || !isRunnablePath(target)) {
    throw new Error(`Open the solution to run it against its interactor. Files that run: ${RUNNABLE_LANGUAGES}.`);
  }

  if (!findInteractor(state.files, target)) {
    void vscode.window.showInformationMessage(`ICPC Live: no interactor next to ${target}. ${INTERACTIVE_HINT}`);
    return;
  }

  // The server runs what it has, so what was just typed goes first.
  flushTyping();
  client.send({ type: "run_interactive", activeFilePath: target });
}

/** Stop the room's run or test run, whoever started it. */
function stopRun(): void {
  const state = requireRoom();

  if (!client.can("stop")) {
    throw new Error("This ICPC Live server cannot stop a run. It needs a newer server.");
  }

  if (!client.canEdit) {
    throw new Error(
      client.isController
        ? "You are offline. Stopping works again when the connection is back."
        : "Only the member with control can stop a run."
    );
  }

  if (!state.running) {
    void vscode.window.showInformationMessage("ICPC Live: nothing is running.");
    return;
  }

  client.send({ type: "stop_run" });
  vscode.window.setStatusBarMessage("ICPC Live: stopping the run…", 5000);
}

/** Let the member choose the generator or brute force when there is none by its usual name. */
async function pickStressProgram(
  state: NonNullable<RoomClient["state"]>,
  solution: string,
  role: "generator" | "brute force"
): Promise<string | undefined> {
  const choices = runnableFiles(state.files, solution);

  if (choices.length === 0) {
    void vscode.window.showInformationMessage(`ICPC Live: no ${role} next to ${solution}. ${STRESS_HINT}`);
    return undefined;
  }

  return vscode.window.showQuickPick(choices, {
    title: `ICPC Live: choose the ${role} for ${solution}`,
    placeHolder:
      role === "generator"
        ? "It prints one random input and uses its first argument as the random seed"
        : "A simple, slow solution you trust",
  });
}

/**
 * Stress test the open solution with `gen.*` and `brute.*` next to it (or
 * programs chosen here), with the server's default budget and a random
 * first seed. A notification follows the search; cancelling it stops it.
 */
async function stressTest(): Promise<void> {
  const state = requireRoom();

  if (!client.can("stress")) {
    throw new Error("This ICPC Live server cannot run stress tests. It needs a newer server.");
  }

  if (!client.canEdit) {
    throw new Error(
      client.isController
        ? "You are offline. Running resumes when the connection is back."
        : "Only the member with control can run a stress test."
    );
  }

  if (state.running) {
    throw new Error("A run is in progress. Stop it, or wait until it ends.");
  }

  const solution = runTarget(state);

  if (!solution || !findFile(state, solution) || !isRunnablePath(solution)) {
    throw new Error(`Open the solution to stress test it. Files that run: ${RUNNABLE_LANGUAGES}.`);
  }

  const generator =
    findStressProgram(state.files, solution, "gen") ?? (await pickStressProgram(state, solution, "generator"));

  if (!generator) return;

  const brute =
    findStressProgram(state.files, solution, "brute") ?? (await pickStressProgram(state, solution, "brute force"));

  if (!brute) return;

  if (generator === brute) {
    throw new Error("The generator and the brute force must be different files.");
  }

  // The server runs what it has, so what was just typed goes first.
  flushTyping();
  client.send({ type: "stress_start", solutionPath: solution, generatorPath: generator, brutePath: brute });
  followStressTest(solution);
}

/** A notification with the search's progress until it ends; cancelling it stops the search. */
function followStressTest(solution: string): void {
  const earlier = client.stressRun?.id;

  void vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `ICPC Live: stress testing ${solution}`,
      cancellable: client.can("stop"),
    },
    (progress, token) =>
      new Promise<void>((resolve) => {
        let shown = 0;

        const done = (run?: StressRun): void => {
          subscriptions.forEach((subscription) => subscription.dispose());
          resolve();

          if (run) void showStressOutcome(run);
        };
        const update = (run: StressRun | null): void => {
          if (!run || run.id === earlier) return;

          if (run.outcome !== "running") {
            done(run);
            return;
          }

          const share = run.budgetMs > 0 ? Math.min(100, (run.elapsedMs / run.budgetMs) * 100) : 0;

          progress.report({ message: stressProgressText(run), increment: Math.max(0, share - shown) });
          shown = Math.max(shown, share);
        };
        const subscriptions = [
          client.onDidChangeStressRun(update),
          // Refused before it started: the reason is in the output panel.
          client.onDidReceiveRunResult((result) => {
            if (result.kind === "stress" && result.status === "rejected" && client.stressRun?.id === earlier) {
              done();
            }
          }),
          client.onDidChangeStatus((status) => {
            if (status === "ended" || status === "idle") done();
          }),
          token.onCancellationRequested(() => {
            try {
              client.send({ type: "stop_run" });
            } catch {
              done();
            }
          }),
        ];

        update(client.stressRun);
      })
  );
}

async function showStressOutcome(run: StressRun): Promise<void> {
  const message = `ICPC Live: ${stressOutcomeMessage(run)}`;

  if (stressFoundCase(run)) {
    const choice = await vscode.window.showWarningMessage(message, "Compare Outputs", "Open Input");
    const files = stressCaseFiles(run);
    const seat = client.identity;

    if (choice === "Compare Outputs") {
      await showStressCase();
    } else if (choice === "Open Input" && files && seat) {
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(roomUri(seat, files.input)));
    }

    return;
  }

  if (run.outcome === "no_difference" || run.outcome === "stopped") {
    void vscode.window.showInformationMessage(message);
  } else {
    void vscode.window.showWarningMessage(message);
  }
}

/** Compare the brute force's and the solution's output on the saved failing case. */
async function showStressCase(): Promise<void> {
  const run = client.stressRun;
  const files = run && stressCaseFiles(run);
  const seat = client.identity;

  if (!run || !files || !seat || !findFile(client.state, files.answer) || !findFile(client.state, files.output)) {
    void vscode.window.showInformationMessage("ICPC Live: no stress test case has been saved yet.");
    return;
  }

  await vscode.commands.executeCommand(
    "vscode.diff",
    roomUri(seat, files.answer),
    roomUri(seat, files.output),
    `Stress test, seed ${run.failingSeed}: brute force ↔ solution`,
    { preview: true }
  );

  if (run.detail) vscode.window.setStatusBarMessage(run.detail.split("\n")[0], 10_000);
}

/**
 * Change the room's run settings: pick a value, or pass the change itself,
 * as a keybinding or a test can, for example `{ cppStandard: "20" }`.
 */
async function runSettings(change?: unknown): Promise<void> {
  const state = requireRoom();
  const options = client.runOptions;

  if (!client.can("run_config") || !options) {
    throw new Error("This ICPC Live server has no run settings. It needs a newer server.");
  }

  const config = readRunConfig(state.runConfig);

  if (!client.canEdit) {
    if (client.isController) {
      throw new Error("You are offline. The run settings can be changed when the connection is back.");
    }

    void vscode.window.showInformationMessage(
      `ICPC Live: the room runs code with ${runSettingsSummary(config, options)}. Only the member with control can change the run settings.`
    );
    return;
  }

  const chosen = readRunConfigChange(change) ?? (await pickRunSetting(config, options));

  if (!chosen || hasRunConfig(state.runConfig, chosen, options)) return;

  await client.request({ type: "update_run_config", config: chosen }, (next) =>
    hasRunConfig(next.runConfig, chosen, options)
  );
}

/** The Run Settings picker: every value the server offers, setting by setting. */
async function pickRunSetting(
  config: RunConfig,
  options: RunOptions
): Promise<Partial<RunConfig> | undefined> {
  const items: Array<vscode.QuickPickItem & { change?: Partial<RunConfig>; asksTimeLimit?: boolean }> = [];
  let group = "";

  for (const choice of runSettingChoices(config, options)) {
    if (choice.group !== group) {
      group = choice.group;
      items.push({ label: group, kind: vscode.QuickPickItemKind.Separator });
    }

    items.push({
      label: choice.current ? `$(check) ${choice.label}` : choice.label,
      description: choice.current ? "current" : undefined,
      detail: choice.detail,
      change: choice.change,
      asksTimeLimit: choice.asksTimeLimit,
    });
  }

  const picked = await vscode.window.showQuickPick(items, {
    title: `Run settings: ${runSettingsSummary(config, options)}`,
    placeHolder: "Every run, test run and stress test in the room uses these",
  });
  const range = options.timeLimit;

  if (!picked?.asksTimeLimit || !range) return picked?.change;

  const typed = await vscode.window.showInputBox({
    title: "Time limit",
    prompt: `CPU time per run in seconds, from ${formatSeconds(range.minMs)} to ${formatSeconds(range.maxMs)} (server default ${formatSeconds(range.defaultMs)})`,
    value: formatSeconds(config.timeLimitMs ?? range.defaultMs),
    validateInput: (text) => {
      const parsed = parseTimeLimitSeconds(text, range);
      return parsed.ok ? null : parsed.error;
    },
  });
  const parsed = typed === undefined ? null : parseTimeLimitSeconds(typed, range);

  return parsed?.ok ? { timeLimitMs: parsed.ms } : undefined;
}

/** Compare a test's expected and actual output, or show what it printed. */
async function showTestResult(runId?: string, index?: number): Promise<void> {
  const run = client.testRun;
  const seat = client.identity;
  const testCase = run && run.id === runId && index !== undefined ? run.cases[index] : undefined;

  if (!run || !seat || !testCase || index === undefined) {
    void vscode.window.showInformationMessage("ICPC Live: that test run has been replaced by a newer one.");
    return;
  }

  if (testCase.verdict === "not_run") {
    void vscode.window.showInformationMessage(`ICPC Live: test ${testCase.name} did not run.`);
    return;
  }

  // An interactive test has a conversation, not an output to compare.
  if (testCase.transcript) {
    await vscode.window.showTextDocument(
      await vscode.workspace.openTextDocument(testConversationUri(run.id, index, testCase.name)),
      { preview: true }
    );
    vscode.window.setStatusBarMessage(`Test ${testCase.name}: ${describeTest(testCase)}`, 10_000);
    return;
  }

  const hasAnswer = Boolean(testCase.answerPath && findFile(client.state, testCase.answerPath));

  // Without an answer to compare with, or when the program crashed, the
  // test's output and error output are shown in full.
  if (!hasAnswer || programFailed(testCase.verdict) || testCase.stderr) {
    runLog.detach();
    output.clear();
    output.append(testResultText(testCase));
    output.show(true);
  }

  if (hasAnswer && testCase.answerPath) {
    await vscode.commands.executeCommand(
      "vscode.diff",
      roomUri(seat, testCase.answerPath),
      testOutputUri(run.id, index, testCase.name),
      `Test ${testCase.name}: expected ↔ output`,
      { preview: true }
    );
    vscode.window.setStatusBarMessage(`Test ${testCase.name}: ${describeTest(testCase)}`, 10_000);
  }
}

async function editInput(): Promise<void> {
  const state = requireRoom();
  const document = await vscode.workspace.openTextDocument(inputUri(state.roomId));

  await vscode.window.showTextDocument(document, {
    viewColumn: vscode.ViewColumn.Beside,
    preserveFocus: false,
    preview: false,
  });

  if (state.stdinMode !== "console") {
    void vscode.window.showInformationMessage(
      "ICPC Live: the room currently reads input from input.in next to the file being run. Use “ICPC Live: Choose Input Source” to use this text instead."
    );
  }
}

async function setStdinMode(): Promise<void> {
  const state = requireRoom();

  if (!client.canEdit) {
    throw new Error("Only the member with control can change where input comes from.");
  }

  const choice = await vscode.window.showQuickPick(
    [
      {
        label: "Typed input",
        description: "the Program Input tab",
        mode: "console" as const,
        picked: state.stdinMode === "console",
      },
      {
        label: "input.in file",
        description: "the file named input.in next to the file being run",
        mode: "file" as const,
        picked: state.stdinMode === "file",
      },
    ],
    { title: "Where should the program's input come from?" }
  );

  if (choice && choice.mode !== state.stdinMode) {
    client.send({ type: "update_stdin_mode", stdinMode: choice.mode });
  }
}

// --- contest clock ------------------------------------------------------------

async function askContestLength(currentMinutes: number): Promise<number | undefined> {
  const value = await vscode.window.showInputBox({
    title: "Contest length",
    prompt: 'Any length from 1 minute to 30 days, e.g. "5h", "2h30m", "2:30" or "150" (minutes)',
    value: formatDuration(currentMinutes).replace(/\s+/g, "").replace("min", "m"),
    validateInput: (text) => {
      const parsed = parseLengthInput(text);
      return parsed.ok ? null : parsed.error;
    },
  });

  if (value === undefined) return undefined;

  const parsed = parseLengthInput(value);

  return parsed.ok ? parsed.minutes : undefined;
}

async function clockMenu(): Promise<void> {
  const state = requireRoom();
  const clock = getContestClock(state.contest, Date.now() + client.serverTimeOffsetMs);
  const length = formatDuration(state.contest.durationMinutes);
  const items: Array<vscode.QuickPickItem & { action: "start" | "length" | "end" | "reset" }> = [];

  if (clock.phase === "not_started") {
    items.push(
      { label: `$(play) Start contest (${length})`, action: "start" },
      { label: "$(watch) Set length…", description: `now ${length}`, action: "length" }
    );
  } else if (clock.phase === "running") {
    items.push(
      { label: "$(watch) Change length…", description: `now ${length}`, action: "length" },
      { label: "$(debug-stop) End contest", action: "end" },
      { label: "$(discard) Reset clock", action: "reset" }
    );
  } else {
    items.push({ label: "$(discard) Reset clock", description: "to run another contest", action: "reset" });
  }

  const choice = await vscode.window.showQuickPick(items, {
    title:
      clock.phase === "running"
        ? `Contest clock: ${formatClock(clock.remainingMs)} left of ${length}`
        : clock.phase === "finished"
          ? `Contest clock: ${clock.timeUp ? "time is up" : "ended"}`
          : "Contest clock: not started",
  });

  if (!choice) return;

  if (choice.action === "start") {
    client.send({ type: "contest_start" });
  } else if (choice.action === "length") {
    const minutes = await askContestLength(state.contest.durationMinutes);

    if (minutes !== undefined) {
      client.send({ type: "contest_configure", durationMinutes: minutes });
    }
  } else {
    const label = choice.action === "end" ? "End Contest" : "Reset Clock";
    const confirmed = await vscode.window.showWarningMessage(
      choice.action === "end" ? "End the contest for everyone?" : "Reset the clock for everyone?",
      {
        modal: true,
        detail:
          choice.action === "end"
            ? "The clock stops for the whole room. Files are not affected."
            : "The clock goes back to not started. The length is kept and files are not affected.",
      },
      label
    );

    if (confirmed === label) {
      client.send({ type: choice.action === "end" ? "contest_end" : "contest_reset" });
    }
  }
}

// --- contest clock alerts -----------------------------------------------------

let clockAlertMemory: ClockAlertMemory = null;
let clockAlertTimer: ReturnType<typeof setInterval> | undefined;

/** Warn at the minutes listed in icpcLive.clockAlerts, and when time is up. */
function checkClockAlerts(): void {
  const decision = clockAlertDecision(
    client.state?.contest ?? null,
    Date.now() + client.serverTimeOffsetMs,
    clockAlertThresholds(vscode.workspace.getConfiguration("icpcLive").get("clockAlerts")),
    clockAlertMemory
  );

  clockAlertMemory = decision.memory;

  if (decision.alert !== null) {
    void vscode.window.showWarningMessage(`ICPC Live: ${describeClockAlert(decision.alert)}`);
  }
}

/** Check once a second while a contest runs, like the status-bar clock. */
function watchClockAlerts(): void {
  const contest = client.state?.contest;
  const running = Boolean(contest?.startedAt && !contest.endedAt);

  if (running && !clockAlertTimer) {
    clockAlertTimer = setInterval(checkClockAlerts, 1000);
  } else if (!running && clockAlertTimer) {
    clearInterval(clockAlertTimer);
    clockAlertTimer = undefined;
  }

  checkClockAlerts();
}

// --- live typing --------------------------------------------------------------

function isRoomDocument(document: vscode.TextDocument): boolean {
  return (
    (document.uri.scheme === ROOM_SCHEME || document.uri.scheme === INPUT_SCHEME) &&
    document.uri.authority.toLowerCase() === roomKey(client.roomId)
  );
}

/** What the room currently has for a document, or null if it is not a room file. */
function roomTextFor(document: vscode.TextDocument): string | null {
  const state = client.state;

  if (!state || !isRoomDocument(document)) return null;
  if (document.uri.scheme === INPUT_SCHEME) return state.consoleInput;

  const path = roomPathOf(document.uri);

  return path ? findFile(state, path)?.content ?? null : null;
}

function pushDocument(document: vscode.TextDocument): void {
  if (!client.canEdit || document.isClosed) return;

  try {
    if (document.uri.scheme === INPUT_SCHEME) {
      client.updateConsoleInput(document.getText());
      return;
    }

    const path = roomPathOf(document.uri);

    if (path && findFile(client.state, path)) {
      client.updateFile(path, document.getText());
    }
  } catch (error) {
    void vscode.window.showErrorMessage(
      `ICPC Live: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/** Teammates see text as it is typed, without waiting for a save. */
function onDocumentChanged(event: vscode.TextDocumentChangeEvent): void {
  const document = event.document;

  if (restoringText || event.contentChanges.length === 0 || !isRoomDocument(document)) return;

  if (!client.canEdit) {
    // VS Code already makes these documents read-only; this catches anything
    // that edits them anyway (another extension, a refactoring).
    void restoreRoomText(document);
    return;
  }

  const key = document.uri.toString();
  const existing = pendingSync.get(key);

  if (existing) clearTimeout(existing.timer);

  pendingSync.set(key, {
    document,
    timer: setTimeout(() => {
      pendingSync.delete(key);
      pushDocument(document);
      flushCursor();
    }, TYPING_SYNC_DELAY_MS),
  });
}

/** Send everything typed so far right now, and then the cursor. */
function flushTyping(): void {
  for (const [key, entry] of Array.from(pendingSync)) {
    clearTimeout(entry.timer);
    pendingSync.delete(key);
    pushDocument(entry.document);
  }

  flushCursor();
}

function cancelPendingTyping(): void {
  for (const entry of pendingSync.values()) clearTimeout(entry.timer);

  pendingSync.clear();
  clearTimeout(cursorTimer);
  cursorTimer = undefined;
  pendingCursor = null;
}

// --- sharing the controller's cursor ----------------------------------------------

/** The controller's latest selection, not sent yet. Only the latest is kept. */
let pendingCursor: { key: string; path: string; selections: CursorSelection[] } | null = null;
let cursorTimer: ReturnType<typeof setTimeout> | undefined;

function queueCursor(editor: vscode.TextEditor | undefined): void {
  if (!editor || !client.canEdit || !client.can("presence")) return;

  const path = roomPathOf(editor.document.uri);

  if (!path) return;

  pendingCursor = {
    key: editor.document.uri.toString(),
    path,
    selections: toWireSelections(editor.selections),
  };
  cursorTimer ??= setTimeout(flushCursor, TYPING_SYNC_DELAY_MS);
}

/**
 * Send the latest cursor. A position must never refer to text the others do
 * not have yet, so while typing in its document is still waiting, nothing is
 * sent: pushing that typing sends the cursor right after it.
 */
function flushCursor(): void {
  clearTimeout(cursorTimer);
  cursorTimer = undefined;

  const cursor = pendingCursor;

  if (!cursor || pendingSync.has(cursor.key)) return;

  pendingCursor = null;

  try {
    client.shareCursor(cursor.path, cursor.selections);
  } catch {
    // Offline: the next move after reconnecting is shared instead.
  }
}

// --- the controller's cursor and pointers in this window ----------------------------

/** A visible editor showing this room file, the active one first. */
function editorShowing(path: string): vscode.TextEditor | undefined {
  const active = vscode.window.activeTextEditor;

  if (active && roomPathOf(active.document.uri) === path) return active;

  return vscode.window.visibleTextEditors.find(
    (editor) => roomPathOf(editor.document.uri) === path
  );
}

function showsPresence(document: vscode.TextDocument): boolean {
  const path = roomPathOf(document.uri);
  const { cursor, pointers } = client.presence.snapshot(Date.now());

  return path !== null && (cursor?.path === path || pointers.some((pointer) => pointer.path === path));
}

/** While following the controller, keep their caret in view. */
function followCursor(cursor: RemoteCursor | null): void {
  const head = cursor?.selections[0]?.head;

  if (!cursor || !head || client.isController) return;
  if (!vscode.workspace.getConfiguration("icpcLive").get<boolean>("followController", true)) return;

  const editor = editorShowing(cursor.path);

  if (!editor) return;

  const position = editor.document.validatePosition(new vscode.Position(head.line, head.ch));

  editor.revealRange(
    new vscode.Range(position, position),
    vscode.TextEditorRevealType.InCenterIfOutsideViewport
  );
}

/**
 * Someone points at lines in a file no editor here shows. Nothing moves by
 * itself: Show opens the file in this window only.
 */
function offerPointer(pointer: Pointer): void {
  if (editorShowing(pointer.path)) return;

  void vscode.window
    .showInformationMessage(
      `ICPC Live: ${pointer.userName} is pointing at ${describeLines(pointer.startLine, pointer.endLine)} of ${pointer.path}.`,
      "Show"
    )
    .then((choice) => (choice === "Show" ? showPointerHere(pointer) : undefined))
    .then(undefined, (error: unknown) => {
      void vscode.window.showErrorMessage(
        `ICPC Live: ${error instanceof Error ? error.message : String(error)}`
      );
    });
}

async function showPointerHere(pointer: Pointer): Promise<void> {
  const seat = client.identity;

  if (!seat || !findFile(client.state, pointer.path)) {
    throw new Error(`${pointer.path} is no longer in the room.`);
  }

  const document = await vscode.workspace.openTextDocument(roomUri(seat, pointer.path));
  const editor = await vscode.window.showTextDocument(document, { preview: !client.isController });

  editor.revealRange(
    document.validateRange(new vscode.Range(pointer.startLine, 0, pointer.endLine, 0)),
    vscode.TextEditorRevealType.InCenterIfOutsideViewport
  );
  // It may have faded already: show it again, here only.
  client.showPointer(pointer);
}

/** ICPC Live: Point Here, for the selected lines or the line with the cursor. */
function pointHere(): void {
  requireRoom();

  const editor = vscode.window.activeTextEditor;
  const path = roomPathOf(editor?.document.uri);

  if (!editor || !path) {
    throw new Error("Open a room file and put the cursor on the lines to point at.");
  }

  // The others must already have the text being pointed at.
  flushTyping();

  const { startLine, endLine } = linesOfSelection(editor.selection);

  if (!client.point(path, startLine, endLine)) {
    void vscode.window.showInformationMessage(
      `ICPC Live: you can point ${POINT_LIMIT.max} times in ${POINT_LIMIT.windowMs / 1000} seconds. Wait a moment and try again.`
    );
  }
}

async function restoreRoomText(document: vscode.TextDocument): Promise<void> {
  const expected = roomTextFor(document);

  if (expected === null || document.getText() === expected) return;

  restoringText = true;

  try {
    const edit = new vscode.WorkspaceEdit();

    edit.replace(
      document.uri,
      new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)),
      expected
    );
    await vscode.workspace.applyEdit(edit);
  } finally {
    restoringText = false;
  }
}

function openRoomDocuments(): vscode.TextDocument[] {
  return vscode.workspace.textDocuments.filter(
    (document) => !document.isClosed && isRoomDocument(document)
  );
}

async function saveDirtyRoomDocuments(): Promise<void> {
  for (const document of openRoomDocuments()) {
    if (document.isDirty) await document.save();
  }
}

/**
 * Control moved away (or the connection dropped) while documents here were
 * still marked unsaved. Their text is already in the room, so they are saved
 * to clear the marker; anything the room does not have is put back first.
 */
async function settleDocumentsAfterLosingControl(): Promise<void> {
  cancelPendingTyping();

  for (const document of openRoomDocuments()) {
    if (!document.isDirty) continue;

    await restoreRoomText(document);
    await document.save();
  }
}

// --- following the controller ---------------------------------------------------

/** The file this window last told the server it is working in. */
let announcedActivePath = "";

function onActiveEditorChanged(editor: vscode.TextEditor | undefined): void {
  const path = roomPathOf(editor?.document.uri);
  const state = client.state;

  // The controller's cursor moves with them to the editor they switch to.
  queueCursor(editor);

  // The controller's open file is the room's active file, which is what
  // observers follow and what Run uses by default.
  if (!path || !state || !client.canEdit) return;
  if (path === state.activeFilePath || path === announcedActivePath) return;
  if (!findFile(state, path)) return;

  announcedActivePath = path;

  try {
    client.send({ type: "switch_file", path });
  } catch {
    announcedActivePath = "";
  }
}

async function followActiveFile(path: string, firstState: boolean): Promise<void> {
  const state = client.state;

  announcedActivePath = path;

  if (!state || !path || !findFile(state, path)) return;

  const follow = vscode.workspace.getConfiguration("icpcLive").get<boolean>("followController", true);

  // The controller already has their own editors; observers are shown what
  // the controller switches to. On joining, everyone is shown the active file.
  if (!firstState && (client.isController || !follow)) return;
  if (roomPathOf(vscode.window.activeTextEditor?.document.uri) === path) return;

  try {
    const seat = client.identity;

    if (!seat) return;

    const document = await vscode.workspace.openTextDocument(roomUri(seat, path));

    await vscode.window.showTextDocument(document, { preview: !client.isController, preserveFocus: true });
    // The controller's cursor may have arrived before this editor was shown.
    followCursor(client.presence.cursor);
  } catch {
    // The file may have been deleted or renamed in the meantime.
  }
}

// --- Competitive Companion ------------------------------------------------------

/** The listener and the port setting it was started with. */
let companionListener: { listener: CompanionListener; port: number } | null = null;
let companionSync: Promise<void> = Promise.resolve();
let companionRetry: ReturnType<typeof setTimeout> | undefined;
let companionStopped = false;
/** Imports run one at a time, so their questions never overlap. */
let companionImports: Promise<void> = Promise.resolve();

const companionPrompts: CompanionPrompts = {
  chooseFolder: chooseSampleFolder,
  chooseExisting: chooseExistingSamples,
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
}

/**
 * Start, stop or move the listener to match the settings. It runs only while
 * this window is in a room: a window where Join Room was merely typed must
 * leave the port to the room window it opens.
 */
function syncCompanionListener(retrying = false): Promise<void> {
  clearTimeout(companionRetry);

  companionSync = companionSync
    .then(async () => {
      const config = vscode.workspace.getConfiguration("icpcLive.companion");
      const port = config.get<number>("port", COMPANION_DEFAULT_PORT);
      const wanted = !companionStopped && config.get<boolean>("enabled", true) && client.state !== null;

      if (companionListener && (!wanted || companionListener.port !== port)) {
        const { listener } = companionListener;

        companionListener = null;
        await listener.close();
      }

      if (!wanted || companionListener) return;

      try {
        const listener = await startCompanionListener({
          port,
          onProblem: queueCompanionImport,
          onRefused: (reason) => {
            void vscode.window.showWarningMessage(
              `ICPC Live: a problem from Competitive Companion could not be read. ${reason}`
            );
          },
        });

        companionListener = { listener, port };
      } catch (error) {
        // A window that has just taken over this seat can find the port still
        // held by the window it replaced, which lets go of it a moment later.
        if (!retrying && errorCode(error) === "EADDRINUSE") {
          companionRetry = setTimeout(() => void syncCompanionListener(true), 1500);
          return;
        }

        reportCompanionListenError(port, error);
      }
    })
    .then(undefined, (error: unknown) => {
      console.error("[ICPC Live] could not update the Competitive Companion listener", error);
    });

  return companionSync;
}

function stopCompanionListener(): void {
  companionStopped = true;
  void syncCompanionListener();
}

function reportCompanionListenError(port: number, error: unknown): void {
  const code = errorCode(error);
  const reason =
    code === "EADDRINUSE"
      ? `port ${port} is in use, probably by another tool that receives problems from Competitive Companion, or by another ICPC Live window`
      : code === "EACCES"
        ? `this computer does not allow listening on port ${port}`
        : errorText(error);

  void vscode.window
    .showWarningMessage(
      `ICPC Live cannot receive problems from Competitive Companion: ${reason}. Choose another port, and add the same port under Custom ports in Competitive Companion's settings.`,
      "Choose Port…",
      "Try Again"
    )
    .then((choice) => {
      if (choice === "Try Again") {
        void syncCompanionListener(true);
      } else if (choice) {
        void vscode.commands.executeCommand("workbench.action.openSettings", "icpcLive.companion.port");
      }
    });
}

function queueCompanionImport(problem: CompanionProblem): void {
  companionImports = companionImports
    .then(() => importCompanionProblem(problem))
    .then(undefined, (error: unknown) => {
      void vscode.window.showErrorMessage(
        `ICPC Live: could not import the samples of “${problem.name}”. ${errorText(error)}`
      );
    });
}

function samplesCount(count: number): string {
  return count === 1 ? "1 sample" : `${count} samples`;
}

function folderLabel(folder: string): string {
  return folder ? `${folder}/` : "the room's top folder";
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** "1.in" or "1.in to 3.ans". */
function nameRange(files: SampleFile[]): string {
  const names = files.map((file) => baseName(file.path));

  return names.length === 1 ? names[0] : `${names[0]} to ${names[names.length - 1]}`;
}

/**
 * Whether this window may change room files right now. If not, says why
 * nothing was imported: the server would refuse the files anyway, and
 * silence would look as if Competitive Companion had not worked.
 */
function canImport(title: string): boolean {
  const state = client.state;

  if (state && client.canEdit) return true;

  const notImported = `so the samples of ${title} were not imported`;

  if (!state) {
    void vscode.window.showWarningMessage(`ICPC Live: this window is not in a room, ${notImported}.`);
  } else if (client.isController) {
    void vscode.window.showWarningMessage(
      `ICPC Live: you are offline, ${notImported}. Send the problem again once you are back online.`
    );
  } else {
    const who = state.currentController ? `${state.currentController} has control` : "nobody has control";

    void vscode.window
      .showWarningMessage(
        `ICPC Live: ${who}, ${notImported}. Ask for control, then send the problem again.`,
        "Request Control"
      )
      .then((choice) => {
        if (choice) void vscode.commands.executeCommand("icpcLive.requestControl");
      });
  }

  return false;
}

async function importCompanionProblem(problem: CompanionProblem): Promise<void> {
  const title = `“${problem.name}”`;

  if (problem.interactive) {
    void vscode.window.showWarningMessage(
      `ICPC Live: ${title} is interactive, so nothing was imported. Its samples are an exchange with the judge's program, which ICPC Live cannot run yet.`
    );
    return;
  }

  if (problem.tests.length === 0) {
    void vscode.window.showWarningMessage(
      `ICPC Live: ${title} has no sample tests, so nothing was imported.`
    );
    return;
  }

  if (!canImport(title)) return;

  const openFile =
    roomPathOf(vscode.window.activeTextEditor?.document.uri) || requireRoom().activeFilePath || null;
  const folder = await companionPrompts.chooseFolder(
    problem,
    folderChoices(requireRoom(), openFile, problem)
  );

  // Questions can stay open for a while; control may have moved meanwhile.
  if (folder === undefined || !canImport(title)) return;

  let mode: "new" | "replace" | "after" = "new";
  let files = planSampleFiles(requireRoom(), folder, problem.tests, "replace");

  if (files.some((file) => file.exists)) {
    const adding = planSampleFiles(requireRoom(), folder, problem.tests, "after");
    const answer = await companionPrompts.chooseExisting(problem, folder, files, adding);

    if (!answer || !canImport(title)) return;

    mode = answer;
    files = planSampleFiles(requireRoom(), folder, problem.tests, answer);
  }

  const { written, error } = await writeSampleFiles(files);
  const where = folderLabel(folder);

  if (error !== undefined) {
    void vscode.window.showErrorMessage(
      `ICPC Live: imported ${Math.floor(written / 2)} of ${samplesCount(problem.tests.length)} of ${title} into ${where}. ${errorText(error)}`
    );
    return;
  }

  const how =
    mode === "after"
      ? ` as ${nameRange(files)}`
      : mode === "replace"
        ? ", replacing the tests with the same names"
        : "";

  void vscode.window.showInformationMessage(
    `ICPC Live: imported ${samplesCount(problem.tests.length)} of ${title} into ${where}${how}.`
  );
}

/**
 * Create or replace the files in order, waiting for the server to confirm
 * each new one. Says how many were written, and why it stopped if it did.
 */
async function writeSampleFiles(files: SampleFile[]): Promise<{ written: number; error?: unknown }> {
  const activeFile = requireRoom().activeFilePath;
  const replaced = new Set(files.filter((file) => file.exists).map((file) => file.path));

  if (replaced.size > 0) {
    // An open editor shows replaced text only if it has nothing unsaved;
    // what was typed is already in the room, so saving loses nothing.
    flushTyping();

    for (const document of openRoomDocuments()) {
      const path = roomPathOf(document.uri);

      if (document.isDirty && path && replaced.has(path)) await document.save();
    }
  }

  let written = 0;
  let error: unknown;

  try {
    for (const file of files) {
      if (file.exists) {
        client.updateFile(file.path, file.content, { external: true });
      } else {
        await client.request(
          // activate: false keeps everyone's editor where it is; servers
          // from before that field ignore it (see the restore below).
          { type: "create_file", path: file.path, content: file.content, activate: false },
          (state) => state.files.some((item) => item.path === file.path)
        );
      }

      written += 1;
    }
  } catch (failure) {
    error = failure;
  }

  // Older servers make each new file the room's active file, and teammates'
  // editors follow it. Afterwards the file being worked on is put back.
  const state = client.state;

  if (client.canEdit && state && activeFile && state.activeFilePath !== activeFile && findFile(state, activeFile)) {
    await client
      .request({ type: "switch_file", path: activeFile }, (next) => next.activeFilePath === activeFile)
      .catch(() => undefined);
  }

  return { written, error };
}

async function chooseSampleFolder(
  problem: CompanionProblem,
  choices: FolderChoice[]
): Promise<string | undefined> {
  type Item = vscode.QuickPickItem & { path?: string };

  const toItem = (choice: FolderChoice): Item => {
    const name = choice.path ? `${choice.path}/` : "Top folder";

    if (choice.reason === "open file") {
      return { label: `$(folder-opened) ${name}`, description: "folder of the open file", path: choice.path };
    }

    if (choice.reason === "problem") {
      return choice.exists
        ? { label: `$(folder) ${name}`, description: "named after the problem", path: choice.path }
        : { label: `$(new-folder) ${name}`, description: "new folder for this problem", path: choice.path };
    }

    return { label: `$(${choice.path ? "folder" : "root-folder"}) ${name}`, path: choice.path };
  };

  const picked = await vscode.window.showQuickPick(
    [...choices.map(toItem), { label: "$(edit) Another folder…", description: "type its name" } as Item],
    {
      title: `Import ${samplesCount(problem.tests.length)} of “${problem.name}” into…`,
      placeHolder: "Folder for the sample tests",
      // The browser has the focus when this opens.
      ignoreFocusOut: true,
    }
  );

  if (!picked) return undefined;
  if (picked.path !== undefined) return picked.path;

  const workspace = () => client.state ?? { files: [], folders: [] };
  const typed = await vscode.window.showInputBox({
    title: `Folder for the samples of “${problem.name}”`,
    prompt: "A folder in the room, created if needed. Use / for a folder inside another, for example contest/A.",
    value: choices.find((choice) => choice.reason === "problem")?.path ?? "",
    ignoreFocusOut: true,
    validateInput: (text) => {
      const checked = checkFolderName(text, workspace());
      return checked.ok ? null : checked.error;
    },
  });

  if (typed === undefined) return undefined;

  const checked = checkFolderName(typed, workspace());

  return checked.ok ? checked.path : undefined;
}

async function chooseExistingSamples(
  problem: CompanionProblem,
  folder: string,
  replacing: SampleFile[],
  adding: SampleFile[]
): Promise<"replace" | "after" | undefined> {
  const where = folder ? `${folder}/` : "The room's top folder";
  const choice = await vscode.window.showWarningMessage(
    `${where} already has ${nameRange(replacing.filter((file) => file.exists))}.`,
    {
      modal: true,
      detail: `Replace them with the samples of “${problem.name}”, or keep them and add the new samples as ${nameRange(adding)}?`,
    },
    "Replace",
    "Add After"
  );

  return choice === "Replace" ? "replace" : choice === "Add After" ? "after" : undefined;
}
