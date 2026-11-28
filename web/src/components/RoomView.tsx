import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { downloadSnapshot, downloadWorkspaceZip, importSnapshot } from "../lib/api";
import { formatClock } from "../lib/contest";
import { editorLanguageForPath, isRunnablePath, RUNNABLE_LANGUAGES } from "../lib/language";
import {
  getActionAvailabilityState,
  getEditorDisplayState,
} from "../lib/permissions";
import { describeLines, nextPointerChange, pointerPhase } from "../lib/presence";
import { readRunConfig } from "../lib/runConfig";
import { errorText, inlineRunRecord, listRuns, type RunDetailsState } from "../lib/runs";
import { findInteractor, hasSampleTests, INTERACTIVE_HINT, TEST_NAMING_HINT } from "../lib/sampleTests";
import { STRESS_HINT } from "../lib/stressTests";
import { roomTitle } from "../lib/validation";
import type { RoomStateMessage, RunSummary } from "../protocol";
import { displayedOutput, NO_SAVED_OUTPUT, type Pointer } from "../state/roomReducer";
import { useClockAlerts, useContestClock } from "../state/useContestClock";
import { useEditorPrefs } from "../state/useEditorPrefs";
import type { RoomConnection } from "../state/useRoomConnection";
import { useRunDetails } from "../state/useRunDetails";
import { BottomPanel } from "./BottomPanel";
import type { EditorPointer, RevealRequest } from "./CodeEditor";
import { Countdown } from "./Countdown";
import { ConfirmDialog } from "./Dialogs";
import { EditorSettingsDialog } from "./EditorSettings";
import { FileTree, type FileTreeHandle, type TreeItem } from "./FileTree";
import { PlayIcon, StopIcon, StressIcon, TestsIcon } from "./icons";
import { StressDialog } from "./StressDialog";
import { RunSettings } from "./RunSettings";
import { TopBar } from "./TopBar";

const CodeEditor = lazy(() => import("./CodeEditor"));
const ReviewPanel = lazy(() => import("./ReviewPanel"));

type Dialog =
  | { kind: "delete"; item: TreeItem }
  | { kind: "import"; file: File }
  | { kind: "leave" }
  | { kind: "editorSettings" }
  | { kind: "stress" }
  | null;

/** The time, brought up to date whenever a pointer starts to fade or disappears. */
function usePointerClock(pointers: readonly Pointer[]): number {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const delay = nextPointerChange(pointers, Date.now());

    if (delay === null) return;

    const timer = window.setTimeout(() => setNow(Date.now()), delay + 20);

    return () => window.clearTimeout(timer);
  }, [pointers, now]);

  return now;
}

export function RoomView({
  connection,
  room,
}: {
  connection: RoomConnection;
  room: RoomStateMessage;
}) {
  const { userName, roomId, sessionToken, send, state, phase, addNotice, showPointerAgain } =
    connection;
  const [dialog, setDialog] = useState<Dialog>(null);
  const [editorPrefs, setEditorPrefs] = useEditorPrefs();
  const [reviewOpen, setReviewOpen] = useState(false);
  // An observer may look at a file of their own choice instead of following.
  const [localPath, setLocalPath] = useState("");
  // An observer who scrolls by hand, or opens a pointer, stops following
  // until they press Follow.
  const [followPaused, setFollowPaused] = useState(false);
  const [reveal, setReveal] = useState<RevealRequest | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const fileTree = useRef<FileTreeHandle>(null);
  const presence = connection.can("presence");
  // Separate from the contest clock's tick below: this one wakes up exactly
  // when a pointer starts to fade or disappears.
  const pointerNow = usePointerClock(state.pointers);

  const availability = getActionAvailabilityState({
    joined: phase === "joined",
    currentControllerName: room.currentController,
    currentUserName: userName,
    activeFilePath: room.activeFilePath,
    running: room.running,
    serverCanStop: connection.can("stop"),
  });
  const canControl = availability.canControl;
  // Pressed Stop: the button waits for the run to end.
  const [stopSent, setStopSent] = useState(false);
  const display = getEditorDisplayState(
    room.files,
    room.activeFilePath,
    canControl ? "" : localPath
  );
  const following = canControl || (!followPaused && display.path === room.activeFilePath);
  const canEdit = canControl && display.hasFile && display.path === room.activeFilePath;
  const canRun = !availability.runCodeDisabled && isRunnablePath(room.activeFilePath);
  const serverRunsTests = connection.can("tests");
  const hasTests = hasSampleTests(room.files, room.activeFilePath);
  // With an interactor next to the solution, Run tests runs each test as a
  // conversation with it (and once without input when there are no tests):
  // reading the interactor's input directly would make no sense.
  const interactorPath =
    serverRunsTests && connection.can("interactive") ? findInteractor(room.files, room.activeFilePath) : undefined;
  const canRunTests = canRun && serverRunsTests && (hasTests || interactorPath !== undefined);
  const serverStressTests = connection.can("stress");
  const canStress = canRun && serverStressTests;

  useEffect(() => {
    // Taking control means working in the shared active file again.
    if (canControl) {
      setLocalPath("");
      setFollowPaused(false);
    }
  }, [canControl]);

  // One tick for the clock in the top bar, the tab title and the alerts.
  const { now, clock } = useContestClock(room.contest, state.serverTimeOffsetMs);
  const contestRunning = clock.phase === "running";
  const timeLeft = contestRunning ? formatClock(clock.remainingMs) : "";
  const clockAlert = useCallback((text: string) => addNotice("warning", text), [addNotice]);

  useClockAlerts(room.contest, now, clockAlert);

  // While a contest runs the tab shows the time left, so it can be seen
  // from another tab. App sets the plain title otherwise.
  useEffect(() => {
    if (timeLeft) document.title = `${timeLeft} · ${roomTitle(roomId)}`;
  }, [timeLeft, roomId]);

  useEffect(() => {
    if (!contestRunning) return;

    // When the contest stops running, or this view closes, the time goes.
    return () => {
      document.title = roomTitle(roomId);
    };
  }, [contestRunning, roomId]);

  // The controller's cursor is drawn in everyone else's editor, when it is
  // in the file shown there.
  const cursor = state.cursor;
  const remoteCursor =
    cursor &&
    cursor.path === display.path &&
    cursor.userName === room.currentController &&
    cursor.userName !== userName
      ? cursor
      : null;

  const editorPointers = useMemo<EditorPointer[]>(
    () =>
      state.pointers.flatMap((pointer) => {
        const shown = pointerPhase(pointer, pointerNow);

        return pointer.path === display.path && shown !== "gone"
          ? [
              {
                id: pointer.id,
                userName: pointer.userName,
                startLine: pointer.startLine,
                endLine: pointer.endLine,
                fading: shown === "fading",
              },
            ]
          : [];
      }),
    [state.pointers, display.path, pointerNow]
  );

  /** Open the file someone pointed at and show their lines, for this member only. */
  const showPointer = useCallback(
    (pointer: Pointer) => {
      if (canControl) {
        // The controller's file is the room's active file.
        if (pointer.path !== room.activeFilePath) send({ type: "switch_file", path: pointer.path });
      } else {
        setLocalPath(pointer.path);
        setFollowPaused(true);
      }

      setReveal((previous) => ({
        path: pointer.path,
        startLine: pointer.startLine,
        endLine: pointer.endLine,
        seq: (previous?.seq ?? 0) + 1,
      }));
      showPointerAgain(pointer);
    },
    [canControl, room.activeFilePath, send, showPointerAgain]
  );
  const showPointerRef = useRef(showPointer);

  showPointerRef.current = showPointer;

  // Someone pointing at a file this member is not looking at raises a hint.
  // Nothing moves by itself: Show opens the file here only.
  const announcedPointer = useRef(0);

  useEffect(() => {
    for (const pointer of state.pointers) {
      if (pointer.id <= announcedPointer.current) continue;

      announcedPointer.current = pointer.id;

      if (pointer.source !== "remote" || pointer.path === display.path) continue;

      addNotice(
        "info",
        `${pointer.userName} is pointing at ${describeLines(pointer.startLine, pointer.endLine)} of ${pointer.path}.`,
        {
          key: `pointer:${pointer.userName}`,
          action: { label: "Show", run: () => showPointerRef.current(pointer) },
        }
      );
    }
  }, [state.pointers, display.path, addNotice]);

  const pauseFollowing = useCallback(() => {
    setLocalPath(display.path);
    setFollowPaused(true);
  }, [display.path]);

  function follow() {
    setLocalPath("");
    setFollowPaused(false);
  }

  // Servers that know the "runs" feature list runs without their output and
  // input, which are fetched when needed. Older servers send them inline.
  const runDetails = useRunDetails(roomId, sessionToken);
  const runs = listRuns(room);
  const lastRun = runs[runs.length - 1];
  const fetchesRuns = room.runs !== undefined;
  // Read after a fetch, when the render that started it may be out of date.
  const canControlNow = useRef(canControl);

  useEffect(() => {
    canControlNow.current = canControl;
  }, [canControl]);

  const run = useCallback(() => {
    if (!canRun) return;

    send({ type: "run_code", activeFilePath: room.activeFilePath });
  }, [canRun, room.activeFilePath, send]);

  const runTests = useCallback(() => {
    if (!canRunTests) return;

    send({
      type: interactorPath ? "run_interactive" : "run_tests",
      activeFilePath: room.activeFilePath,
    });
  }, [canRunTests, interactorPath, room.activeFilePath, send]);

  const stopRun = () => {
    if (!availability.canStopRun) return;

    send({ type: "stop_run" });
    setStopSent(true);
  };

  useEffect(() => {
    if (!room.running) setStopSent(false);
  }, [room.running]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && !event.defaultPrevented) {
        event.preventDefault();

        if (event.shiftKey) {
          runTests();
        } else {
          run();
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [run, runTests]);

  // Why Stress test is not available, or what it will do.
  const stressTitle = canStress
    ? `Look for an input on which ${room.activeFilePath} and a brute force disagree. ${STRESS_HINT}`
    : !serverStressTests
      ? "This server cannot run stress tests"
      : !canControl
        ? "Only the member with control can run a stress test"
        : room.running
          ? "A run is in progress"
          : !isRunnablePath(room.activeFilePath)
            ? `Open the solution to stress test it. Files that run: ${RUNNABLE_LANGUAGES}. ${STRESS_HINT}`
            : "Not connected";

  // Why Run tests is not available, or what it will do.
  const runTestsTitle = canRunTests
    ? interactorPath
      ? `Run ${room.activeFilePath} against ${interactorPath} on every test next to it (Ctrl+Shift+Enter). ${INTERACTIVE_HINT}`
      : `Run every test next to ${room.activeFilePath} (Ctrl+Shift+Enter). ${TEST_NAMING_HINT}`
    : !serverRunsTests
      ? "This server cannot run tests"
      : !canControl
        ? "Only the member with control can run tests"
        : room.running
          ? "A run is in progress"
          : !isRunnablePath(room.activeFilePath)
            ? `Open the solution to run the tests next to it. Files that run: ${RUNNABLE_LANGUAGES}. ${TEST_NAMING_HINT}`
            : !hasTests
              ? `No tests next to ${room.activeFilePath} yet. ${TEST_NAMING_HINT}`
              : "Not connected";

  function openFile(path: string) {
    if (canControl) {
      if (path !== room.activeFilePath) send({ type: "switch_file", path });
    } else {
      setFollowPaused(false);
      setLocalPath(path === room.activeFilePath ? "" : path);
    }
  }

  async function runExport(action: () => Promise<void>) {
    try {
      await action();
    } catch (error) {
      addNotice("error", error instanceof Error ? error.message : String(error));
    }
  }

  function runDetailsOf(runId: string): RunDetailsState | undefined {
    const inline = inlineRunRecord(room, runId);

    return inline ? { state: "ready", record: inline } : runDetails.get(runId);
  }

  function showRun(run: RunSummary) {
    const inline = inlineRunRecord(room, run.id);
    const shown = {
      status: run.status,
      runner: run.runner,
      receivedAt: Date.now(),
      ...(run.stopped ? { stopped: true } : {}),
    };

    if (inline) {
      connection.showRunOutput({ ...shown, text: inline.output || NO_SAVED_OUTPUT });
      return;
    }

    connection.showRunOutput({ ...shown, text: "", runId: run.id });
    runDetails.load(run.id).catch((error: unknown) => {
      addNotice("error", `Could not load the output of that run: ${errorText(error)}`);
    });
  }

  async function reuseInput(run: RunSummary): Promise<boolean> {
    try {
      const record = inlineRunRecord(room, run.id) ?? (await runDetails.load(run.id));

      // Control may have moved on while the run was being fetched.
      if (!canControlNow.current) return false;

      connection.setConsoleInput(record.stdinContent);
      return true;
    } catch (error) {
      addNotice("error", `Could not load the input of that run: ${errorText(error)}`);
      return false;
    }
  }

  // Someone who joins after a run still sees its result: the most recent run
  // is shown until a live result arrives, and its output is fetched once.
  const fallbackRunId = state.output === null && fetchesRuns ? lastRun?.id : undefined;

  useEffect(() => {
    if (fallbackRunId === undefined || runDetails.get(fallbackRunId)) return;

    runDetails.load(fallbackRunId).catch((error: unknown) => {
      addNotice("error", `Could not load the output of the last run: ${errorText(error)}`);
    });
  }, [addNotice, fallbackRunId, runDetails]);

  const shownOutput = displayedOutput(state.output, lastRun, runDetailsOf);

  const activeDir = room.activeFilePath.includes("/")
    ? room.activeFilePath.slice(0, room.activeFilePath.lastIndexOf("/"))
    : "";
  const inputFilePath = activeDir ? `${activeDir}/input.in` : "input.in";
  const controllerOnline = room.memberStates.some(
    (member) => member.name === room.currentController && member.connected
  );
  // A coach watches: they never hold control or ask for it, and cannot lock
  // the room. The server enforces that; this only shapes what is offered.
  const isCoach = room.memberStates.some(
    (member) => member.name === userName && member.role === "coach"
  );
  // The hand-over countdown, while it still matches the room: its requester
  // is asking and someone else has control.
  const countdown =
    state.countdown &&
    room.controlRequests.includes(state.countdown.requester) &&
    room.currentController !== null &&
    room.currentController !== state.countdown.requester
      ? state.countdown
      : null;
  const countdownTimer = countdown ? (
    <Countdown deadlineMs={countdown.deadlineMs} serverTimeOffsetMs={state.serverTimeOffsetMs} />
  ) : null;

  function leaveMessage(): string {
    const passesControl = canControl && room.members.length > 1;
    // Leaving gives the seat up, and a locked room takes no new seats. The
    // lock only clears by itself once nobody else has a seat.
    const lockedOut =
      room.locked === true && room.memberStates.some((member) => member.name !== userName);

    if (lockedOut) {
      return `${
        passesControl ? "Control passes to a teammate and your name is freed." : "Your name is freed."
      } The room is locked, so you cannot join it again, under any name, until a teammate inside unlocks it.`;
    }

    return passesControl
      ? "Control passes to a teammate and your name is freed. The room and its files stay for the rest of the team."
      : "Your name is freed. The room and its files are kept, and you can come back with the same team code.";
  }

  return (
    <div className="room">
      <TopBar
        roomId={roomId}
        userName={userName}
        phase={phase}
        memberStates={room.memberStates}
        currentController={room.currentController}
        controlRequests={room.controlRequests}
        contest={room.contest}
        clock={clock}
        canGiveControl={canControl && connection.can("handoff")}
        locked={room.locked === true}
        canLock={connection.can("lock") && !isCoach}
        isCoach={isCoach}
        send={send}
        canReview={connection.can("review")}
        onOpenReview={() => setReviewOpen(true)}
        onRequestControl={() => send({ type: "request_control" })}
        // `send` delivers what was just typed before the hand-over.
        onGiveControl={(name) => send({ type: "give_control", targetUserName: name })}
        onToggleLock={() => send({ type: "set_room_lock", locked: room.locked !== true })}
        onExportZip={() => runExport(() => downloadWorkspaceZip(roomId, sessionToken))}
        onExportSnapshot={() => runExport(() => downloadSnapshot(roomId, sessionToken))}
        onImportSnapshot={() => fileInput.current?.click()}
        onEditorSettings={() => setDialog({ kind: "editorSettings" })}
        onLeave={() => setDialog({ kind: "leave" })}
      />

      {phase === "reconnecting" ? (
        <div className="banner warning" role="status">
          Connection lost. Reconnecting… Your seat is kept.
        </div>
      ) : null}

      {countdown?.requester === userName && !canControl ? (
        <div className="banner countdown-banner" role="status" data-testid="control-countdown">
          Control passes to you in {countdownTimer} unless {room.currentController} acts.
        </div>
      ) : null}

      {canControl && room.controlRequests.length > 0 ? (
        <div className="banner request" role="alert">
          {room.controlRequests.map((name) => (
            <div className="request-row" key={name}>
              <span>
                <strong>{name}</strong> is asking for control.
                {countdown?.requester === name ? (
                  <>
                    {" "}
                    Control passes to {name} in {countdownTimer} unless you type, run code or
                    decline.
                  </>
                ) : null}
              </span>
              <button
                type="button"
                className="button primary small"
                onClick={() => send({ type: "approve_control", targetUserName: name })}
              >
                Give control to {name}
              </button>
              <button
                type="button"
                className="button small"
                onClick={() => send({ type: "reject_control", targetUserName: name })}
              >
                Decline
              </button>
            </div>
          ))}
        </div>
      ) : null}

      <div className="workspace">
        <FileTree
          ref={fileTree}
          files={room.files}
          folders={room.folders}
          activeFilePath={room.activeFilePath}
          shownPath={display.path}
          canControl={canControl}
          onOpenFile={openFile}
          onCreateFile={(path) => send({ type: "create_file", path })}
          onCreateFolder={(path) => send({ type: "create_folder", path })}
          onAddEntries={(entries) => {
            for (const path of entries.folders) send({ type: "create_folder", path });

            // The room stays on the file it is on rather than jumping to each new one.
            for (const file of entries.files) {
              send({ type: "create_file", path: file.path, content: file.content, activate: false });
            }
          }}
          onRename={(item, newPath) =>
            send({ type: "rename_item", itemType: item.type, oldPath: item.path, newPath })
          }
          onDelete={(item) => setDialog({ kind: "delete", item })}
          onNotice={addNotice}
        />

        <div className="center">
          <section className="panel editor-panel" aria-label="Editor">
            <header className="editor-header">
              <span className="editor-path" title={display.path}>
                {display.hasFile ? display.path : "No file open"}
              </span>

              {canControl ? (
                <span className="chip editing">You are editing</span>
              ) : isCoach ? (
                <span
                  className="chip readonly"
                  data-testid="readonly-chip"
                  title={
                    room.currentController
                      ? `You watch as a coach. ${room.currentController} has control.`
                      : "You watch as a coach. Nobody has control."
                  }
                >
                  Coach · read-only
                </span>
              ) : room.currentController === userName ? (
                // Typing is paused while offline so nothing can be typed and
                // then lost if control has moved on by the time we are back.
                <span className="chip readonly">Editing paused · reconnecting</span>
              ) : (
                <span className="chip readonly" data-testid="readonly-chip">
                  Read-only ·{" "}
                  {room.currentController
                    ? `${room.currentController} has control${controllerOnline ? "" : " (offline)"}`
                    : "nobody has control"}
                </span>
              )}

              {!following ? (
                <button type="button" className="button small" onClick={follow}>
                  Follow {room.currentController ?? "controller"}
                </button>
              ) : null}

              <span className="editor-header-spacer" />

              {connection.can("run_config") && connection.runOptions ? (
                <RunSettings
                  config={readRunConfig(room.runConfig)}
                  options={connection.runOptions}
                  canChange={canControl}
                  send={send}
                />
              ) : null}

              {availability.canStopRun ? (
                // While anything runs (a run or a test run), Run turns into
                // Stop for whoever holds control, in the same place.
                <button
                  type="button"
                  className="button danger small run-button"
                  disabled={stopSent}
                  onClick={stopRun}
                  title={
                    stopSent
                      ? "Stopping the run…"
                      : room.testRun?.state === "running"
                        ? "Stop the tests: the test that is running is killed, and the rest are not run"
                        : "Stop the program that is running, or waiting for a free runner"
                  }
                >
                  <StopIcon /> {stopSent ? "Stopping…" : "Stop"}
                </button>
              ) : (
                <button
                  type="button"
                  className="button primary small run-button"
                  disabled={!canRun}
                  onClick={run}
                  title={
                    canRun
                      ? "Run the open file (Ctrl+Enter)"
                      : !canControl
                        ? "Only the member with control can run code"
                        : room.running
                          ? "A run is in progress"
                          : !room.activeFilePath
                            ? "Open a file to run it"
                            : !isRunnablePath(room.activeFilePath)
                              ? `Only ${RUNNABLE_LANGUAGES} files can be run`
                              : "Not connected"
                  }
                >
                  <PlayIcon /> {room.running && room.testRun?.state !== "running" ? "Running…" : "Run"}
                </button>
              )}
              <button
                type="button"
                className="button small run-tests-button"
                disabled={!canRunTests}
                onClick={runTests}
                title={runTestsTitle}
              >
                <TestsIcon />{" "}
                {room.testRun?.state === "running" ? "Testing…" : interactorPath ? "Run interactive" : "Run tests"}
              </button>
              {serverStressTests ? (
                <button
                  type="button"
                  className="button small stress-button"
                  disabled={!canStress}
                  onClick={() => setDialog({ kind: "stress" })}
                  title={stressTitle}
                >
                  <StressIcon /> {room.stressRun?.outcome === "running" ? "Stress testing…" : "Stress test"}
                </button>
              ) : null}
            </header>

            <div className="editor-body">
              {display.hasFile ? (
                <Suspense fallback={<p className="muted pad">Loading editor…</p>}>
                  <CodeEditor
                    path={display.path}
                    content={display.content}
                    remoteRev={state.remoteRevs[display.path] || 0}
                    language={editorLanguageForPath(display.path)}
                    readOnly={!canEdit}
                    prefs={editorPrefs}
                    onChange={connection.editFile}
                    onRun={run}
                    onRunTests={runTests}
                    onVimError={(message) => addNotice("error", message)}
                    remoteCursor={remoteCursor}
                    pointers={editorPointers}
                    follow={!canControl && following}
                    onUserScroll={!canControl && following && remoteCursor ? pauseFollowing : undefined}
                    reveal={reveal}
                    onCursorChange={presence ? connection.shareCursor : undefined}
                    onPoint={presence ? connection.point : undefined}
                    // The controller's selection is already shown to everyone,
                    // so for them a click on a line number only selects.
                    pointOnLineNumberClick={!canControl}
                  />
                </Suspense>
              ) : (
                <div className="empty-state large">
                  <h2>No file open</h2>
                  {canControl ? (
                    <>
                      <p>Create a file to start, for example A/main.cpp.</p>
                      <button
                        type="button"
                        className="button primary"
                        onClick={() => fileTree.current?.startCreate("file")}
                      >
                        New file
                      </button>
                    </>
                  ) : (
                    <p>
                      {room.currentController ?? "The controller"} has not created a file yet.
                      You will see it here as soon as they do.
                    </p>
                  )}
                </div>
              )}
            </div>
          </section>

          <BottomPanel
            canControl={canControl}
            stdinMode={room.stdinMode}
            consoleInput={room.consoleInput}
            inputFilePath={inputFilePath}
            inputFileExists={room.files.some((file) => file.path === inputFilePath)}
            output={shownOutput}
            running={room.running}
            runs={runs}
            controlTimeline={room.controlTimeline}
            testRun={room.testRun}
            stressRun={room.stressRun}
            showStress={serverStressTests}
            files={room.files}
            onConsoleInput={connection.setConsoleInput}
            onStdinMode={(stdinMode) => send({ type: "update_stdin_mode", stdinMode })}
            onShowRun={showRun}
            onReuseInput={reuseInput}
            onOpenFile={openFile}
          />
        </div>
      </div>

      <input
        ref={fileInput}
        type="file"
        accept="application/json,.json"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];

          event.target.value = "";
          if (file) setDialog({ kind: "import", file });
        }}
      />

      {reviewOpen ? (
        <Suspense fallback={null}>
          <ReviewPanel
            roomId={roomId}
            sessionToken={sessionToken}
            runDetails={runDetails}
            canRestore={canControl && connection.can("restore")}
            restoreHint={
              connection.can("restore")
                ? "Only the member with control can restore a file."
                : "This server cannot restore files."
            }
            onRestore={(run, asCopy) => {
              // Close the review, so the restored file is what you see.
              setReviewOpen(false);
              send({ type: "restore_run_file", runId: run.id, asCopy });
            }}
            onClose={() => setReviewOpen(false)}
          />
        </Suspense>
      ) : null}

      {dialog?.kind === "delete" ? (
        <ConfirmDialog
          title={`Delete ${dialog.item.type}?`}
          message={
            dialog.item.type === "folder"
              ? `"${dialog.item.path}" and every file inside it will be deleted for the whole team. This cannot be undone.`
              : `"${dialog.item.path}" will be deleted for the whole team. This cannot be undone.`
          }
          confirmLabel="Delete"
          danger
          onCancel={() => setDialog(null)}
          onConfirm={() => {
            send({ type: "delete_item", itemType: dialog.item.type, path: dialog.item.path });
            setDialog(null);
          }}
        />
      ) : null}

      {dialog?.kind === "import" ? (
        <ConfirmDialog
          title="Replace the workspace?"
          message={`Importing "${dialog.file.name}" replaces every file, the run history and the contest clock in this room for the whole team. Download the current workspace first if you may want it back.`}
          confirmLabel="Import and replace"
          danger
          onCancel={() => setDialog(null)}
          onConfirm={() => {
            const file = dialog.file;

            setDialog(null);
            connection.flushEdits();
            void runExport(async () => {
              await importSnapshot(roomId, sessionToken, file);
              addNotice("info", "Snapshot imported");
            });
          }}
        />
      ) : null}

      {dialog?.kind === "editorSettings" ? (
        <EditorSettingsDialog
          prefs={editorPrefs}
          onChange={setEditorPrefs}
          onClose={() => setDialog(null)}
        />
      ) : null}

      {dialog?.kind === "stress" ? (
        <StressDialog
          files={room.files}
          solutionPath={room.activeFilePath}
          onCancel={() => setDialog(null)}
          onStart={(message) => {
            setDialog(null);

            // Control, the open file or the room's run may have changed while
            // the dialog was open.
            if (canStress && message.solutionPath === room.activeFilePath) {
              send(message);
            } else {
              addNotice(
                "error",
                "The stress test was not started: control, the open file or the room's run changed meanwhile."
              );
            }
          }}
        />
      ) : null}

      {dialog?.kind === "leave" ? (
        <ConfirmDialog
          title="Leave the room?"
          message={leaveMessage()}
          confirmLabel="Leave room"
          onCancel={() => setDialog(null)}
          onConfirm={() => {
            setDialog(null);
            connection.leave();
          }}
        />
      ) : null}
    </div>
  );
}
