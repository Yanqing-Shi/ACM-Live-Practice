import * as vscode from "vscode";
import { formatClock, formatDuration, getContestClock } from "./contestClock";
import { countdownNote } from "./controlCountdown";
import type { RunStatus, RunSummary } from "./protocol";
import type { RoomClient } from "./roomClient";
import { formatRoomCode } from "./roomUris";
import { listRuns } from "./runDetails";
import { readRunConfig, runSettingsSummary } from "./runSettings";
import { testViewItems, type TestViewItem } from "./testResults";

const STATUS_LABELS: Record<RunStatus, string> = {
  queued: "queued",
  running: "running",
  ok: "finished",
  compile_error: "compile error",
  runtime_error: "runtime error",
  time_limit: "time limit",
  memory_limit: "memory limit",
  output_limit: "output limit",
  rejected: "not run",
  system_error: "system error",
};

function item(
  label: string,
  options: {
    description?: string;
    icon?: string;
    command?: string;
    args?: unknown[];
    contextValue?: string;
    tooltip?: string;
  } = {}
): vscode.TreeItem {
  const treeItem = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);

  treeItem.description = options.description;
  treeItem.tooltip = options.tooltip;
  treeItem.contextValue = options.contextValue;

  if (options.icon) treeItem.iconPath = new vscode.ThemeIcon(options.icon);

  if (options.command) {
    treeItem.command = {
      command: options.command,
      title: label,
      arguments: options.args,
    };
  }

  return treeItem;
}

abstract class RoomTree<T> implements vscode.TreeDataProvider<T> {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(protected readonly client: RoomClient) {
    client.onDidChangeState(() => this.refresh());
    client.onDidChangeStatus(() => this.refresh());
  }

  refresh(): void {
    this.emitter.fire();
  }

  abstract getTreeItem(element: T): vscode.TreeItem;
  abstract getChildren(): T[];
}

/** Room overview. Empty when not in a room, so the welcome buttons show. */
export class RoomViewProvider extends RoomTree<vscode.TreeItem> {
  getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(): vscode.TreeItem[] {
    const state = this.client.state;

    if (!state) return [];

    const controller = state.currentController;
    const controllerOnline = state.members.includes(controller || "");
    const clock = getContestClock(state.contest, Date.now() + this.client.serverTimeOffsetMs);
    const requested = state.controlRequests.includes(this.client.userName);
    // A coach watches: nothing here asks for control or unlocks the room.
    const coach = this.client.isCoach;

    return [
      item(`You are ${this.client.userName}`, {
        description: `${coach ? "coach " : ""}in room ${formatRoomCode(state.roomId)}`,
        icon: coach ? "eye" : "account",
        tooltip: coach
          ? "The name your team sees for this window. You watch as a coach: you never take control."
          : "The name your teammates see for this window",
      }),
      item(`Team code ${formatRoomCode(state.roomId)}`, {
        description: "copy invite link",
        icon: "link",
        command: "icpcLive.copyInvite",
        tooltip: "Copy a link teammates can open to join this room",
      }),
      ...(state.locked
        ? [
            item("Room locked", {
              description: coach ? "nobody new can join" : "nobody new can join · click to unlock",
              icon: "lock",
              command: coach ? undefined : "icpcLive.unlockRoom",
              tooltip:
                "The team code no longer lets anyone new in. Everyone with a seat can still come back. Any member of the team can unlock it.",
            }),
          ]
        : []),
      this.client.isController
        ? item("You have control", {
            description: this.client.canEdit ? "you can edit and run" : "paused · reconnecting",
            icon: "edit",
          })
        : coach
          ? item(controller ? `${controller} has control` : "Nobody has control", {
              description: "you watch as a coach",
              icon: "eye",
            })
          : item(controller ? `${controller} has control` : "Nobody has control", {
              description: requested
                ? "control requested…"
                : controller && !controllerOnline
                  ? "offline · click to request control"
                  : "click to request control",
              icon: "eye",
              command: requested ? undefined : "icpcLive.requestControl",
            }),
      item(
        clock.phase === "not_started"
          ? `Contest clock: ${formatDuration(state.contest.durationMinutes)}`
          : clock.phase === "running"
            ? `Contest clock: ${formatClock(clock.remainingMs)} left`
            : `Contest clock: ${clock.timeUp ? "time is up" : "ended"}`,
        {
          description: clock.phase === "not_started" ? "not started · click to set or start" : "",
          icon: "watch",
          command: "icpcLive.clockMenu",
        }
      ),
      state.running && this.client.isController && this.client.can("stop")
        ? item("Stop the run", {
            description: "something is running",
            icon: "debug-stop",
            command: "icpcLive.stopRun",
          })
        : item("Run the open file", {
            description: "Ctrl+Enter",
            icon: "play",
            command: "icpcLive.runCode",
          }),
      ...(this.client.can("run_config")
        ? [
            item("Run settings", {
              description: `${runSettingsSummary(readRunConfig(state.runConfig), this.client.runOptions)}${
                this.client.isController ? " · click to change" : ""
              }`,
              icon: "settings-gear",
              command: "icpcLive.runSettings",
              tooltip: "How every run, test run and stress test in the room is compiled and run",
            }),
          ]
        : []),
      item("Program input", {
        description:
          state.stdinMode === "console" ? "typed · click to edit" : "from input.in · click to change",
        icon: "terminal",
        command: state.stdinMode === "console" ? "icpcLive.editInput" : "icpcLive.setStdinMode",
      }),
      item("Leave room", { icon: "sign-out", command: "icpcLive.leaveRoom" }),
    ];
  }
}

export type MemberNode =
  | { kind: "member"; name: string }
  | { kind: "request"; name: string };

export class MembersViewProvider extends RoomTree<MemberNode> {
  getTreeItem(node: MemberNode): vscode.TreeItem {
    const state = this.client.state;

    if (node.kind === "request") {
      return item(`${node.name} is asking for control`, {
        icon: "bell",
        contextValue: this.client.isController ? "controlRequest" : undefined,
      });
    }

    const connected = state?.members.includes(node.name) ?? false;
    const isController = state?.currentController === node.name;
    const isMe = node.name === this.client.userName;
    const coach = state?.memberStates.some(
      (member) => member.name === node.name && member.role === "coach"
    );
    const notes = [
      isMe ? "you" : "",
      coach ? "coach" : "",
      isController ? "has control" : "",
      connected ? "" : "offline",
    ].filter(Boolean);

    return item(node.name, {
      description: notes.join(" · "),
      icon: isController ? "edit" : !connected ? "circle-slash" : coach ? "eye" : "account",
      tooltip: coach ? `${node.name} watches as a coach and never takes control` : undefined,
      // A connected teammate can be given control (the inline button in
      // package.json, shown only to the member who holds it). Not a coach.
      contextValue: connected && !isMe && !coach ? "teammate" : undefined,
    });
  }

  getChildren(): MemberNode[] {
    const state = this.client.state;

    if (!state) return [];

    return [
      ...state.controlRequests.map((name) => ({ kind: "request" as const, name })),
      ...state.memberStates.map((member) => ({ kind: "member" as const, name: member.name })),
    ];
  }
}

/**
 * The "ICPC Live" section in the Explorer side bar, next to the file tree.
 * It is empty on purpose most of the time: the text and the button shown
 * there come from the welcome content in package.json, which depends on
 * whether this member holds control. Pending requests are listed here for
 * the member who can answer them.
 */
export class ControlViewProvider extends RoomTree<MemberNode> {
  getTreeItem(node: MemberNode): vscode.TreeItem {
    const countdown = this.countdownNote();

    return item(`${node.name} is asking for control`, {
      icon: "bell",
      contextValue: "controlRequest",
      // The automatic hand-over goes to the first in line.
      description: node.name === this.client.controlCountdown?.requester ? countdown ?? "" : "",
      tooltip: countdown
        ? "If you stay idle, control passes to them automatically. Typing, running code or Decline keeps it with you."
        : "Use the buttons on this row to give control or decline",
    });
  }

  getChildren(): MemberNode[] {
    const state = this.client.state;

    if (!state || !this.client.isController) return [];

    return state.controlRequests.map((name) => ({ kind: "request" as const, name }));
  }

  /** Short text for the section header: who has control right now. */
  describe(): string {
    const state = this.client.state;

    if (!state) return "";
    if (this.client.isController) return "you have control";

    const coach = this.client.isCoach ? "coach · " : "";

    if (!state.currentController) return `${coach}nobody has control`;

    const countdown = this.countdownNote();

    return `${coach}${state.currentController} has control${countdown ? ` · ${countdown}` : ""}`;
  }

  /** The automatic hand-over countdown as this member reads it, if it concerns them. */
  private countdownNote(): string | null {
    return countdownNote(
      this.client.controlCountdown,
      this.client.state,
      this.client.userName,
      Date.now() + this.client.serverTimeOffsetMs
    );
  }
}

/**
 * The room's runs, newest first. Newer servers list them without output;
 * opening one fetches its output (`icpcLive.openRunOutput`). Each run's
 * context menu has Show Source and Restore File.
 */
export class RunHistoryViewProvider extends RoomTree<RunSummary> {
  getTreeItem(run: RunSummary): vscode.TreeItem {
    const time = new Date(run.finishedAt);

    // A stopped run keeps an existing status for older clients; here it
    // reads as what happened.
    return item(run.filePath, {
      description: `${run.stopped ? "stopped" : STATUS_LABELS[run.status]} · ${run.runner} · ${
        Number.isNaN(time.getTime()) ? "" : time.toLocaleTimeString()
      }`,
      icon: run.stopped ? "debug-stop" : run.status === "ok" ? "pass" : "error",
      command: "icpcLive.openRunOutput",
      args: [run],
      contextValue: "run",
      tooltip: "Show this run's output. Right-click for its source.",
    });
  }

  getChildren(): RunSummary[] {
    return listRuns(this.client.state).slice().reverse();
  }
}

/**
 * The latest test run: a summary, then each test with its verdict. Clicking
 * a test compares its expected and actual output. Empty before the first
 * run, so the welcome text in package.json explains how to add tests.
 */
export class TestsViewProvider extends RoomTree<TestViewItem> {
  constructor(client: RoomClient) {
    super(client);
    client.onDidChangeTestRun(() => this.refresh());
  }

  getTreeItem(element: TestViewItem): vscode.TreeItem {
    const treeItem = item(element.label, {
      description: element.description,
      tooltip: element.tooltip,
      ...(element.kind === "test"
        ? { command: "icpcLive.showTestResult", args: [element.runId, element.index] }
        : {}),
    });

    treeItem.iconPath = new vscode.ThemeIcon(
      element.icon,
      element.color ? new vscode.ThemeColor(element.color) : undefined
    );

    return treeItem;
  }

  getChildren(): TestViewItem[] {
    return this.client.state ? testViewItems(this.client.testRun) : [];
  }
}

export type StatusBar = vscode.Disposable & {
  /** What the run settings item shows, or undefined while it is hidden. */
  settingsText(): string | undefined;
};

/** Status bar: which room, who has control, the contest clock and the run settings. */
export function createStatusBar(client: RoomClient): StatusBar {
  const room = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  const clock = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
  const settings = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 98);
  let settingsShown = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  room.command = "icpcLive.showRoomMenu";
  clock.command = "icpcLive.clockMenu";
  settings.command = "icpcLive.runSettings";

  function updateSettings(): void {
    const state = client.state;

    settingsShown = Boolean(state && client.can("run_config"));

    if (!state || !settingsShown) {
      settings.hide();
      return;
    }

    const summary = runSettingsSummary(readRunConfig(state.runConfig), client.runOptions);

    settings.text = `$(settings-gear) ${summary}`;
    settings.tooltip =
      `ICPC Live run settings: ${summary}. Every run, test run and stress test in the room uses them. ` +
      (client.isController ? "Click to change them." : "Only the member with control can change them.");
    settings.show();
  }

  function updateClock(): void {
    const state = client.state;

    if (!state) {
      clock.hide();
      return;
    }

    const now = getContestClock(state.contest, Date.now() + client.serverTimeOffsetMs);

    clock.text =
      now.phase === "not_started"
        ? `$(watch) ${formatDuration(state.contest.durationMinutes)} · not started`
        : now.phase === "running"
          ? `$(watch) ${formatClock(now.remainingMs)} left`
          : `$(watch) ${now.timeUp ? "time is up" : "contest ended"}`;
    clock.tooltip = "ICPC Live contest clock. Click to set the length, start, end or reset.";
    // The last five minutes stand out.
    clock.backgroundColor =
      now.phase === "running" && now.remainingMs <= 5 * 60_000
        ? new vscode.ThemeColor("statusBarItem.warningBackground")
        : undefined;
    clock.show();
  }

  function update(): void {
    const state = client.state;
    const running = Boolean(state?.contest.startedAt && !state.contest.endedAt);

    if (running && !timer) {
      timer = setInterval(updateClock, 1000);
    } else if (!running && timer) {
      clearInterval(timer);
      timer = undefined;
    }

    updateClock();
    updateSettings();

    if (client.status === "connecting") {
      room.text = "$(sync~spin) ICPC Live: joining…";
      room.show();
      return;
    }

    if (!state) {
      room.hide();
      return;
    }

    // Always starts with who this window is, then the room and who has control.
    const who = `${client.userName} · ${formatRoomCode(state.roomId)}`;

    if (client.status === "reconnecting") {
      room.text = `$(sync~spin) ${who} · reconnecting…`;
      room.tooltip = `You are ${client.userName}. Connection lost; your seat is kept and editing is paused.`;
    } else if (client.isController) {
      room.text = `$(edit) ${who} · you have control`;
      room.tooltip = `You are ${client.userName}. You can edit and run. Click for room actions.`;
    } else if (client.isCoach) {
      room.text = `$(eye) ${who} · coach · ${state.currentController ?? "nobody"} has control`;
      room.tooltip = `You are ${client.userName}, watching as a coach. Files are read-only. Click for room actions.`;
    } else {
      room.text = `$(lock) ${who} · ${state.currentController ?? "nobody"} has control`;
      room.tooltip = `You are ${client.userName}. Files are read-only. Click to request control and more.`;
    }

    // Stand out while this window cannot edit, so the way to ask is easy to
    // find. A coach never asks, so their window stays plain.
    room.backgroundColor =
      client.status === "connected" && (client.isController || client.isCoach)
        ? undefined
        : new vscode.ThemeColor("statusBarItem.warningBackground");

    room.show();
  }

  const subscriptions = [client.onDidChangeState(update), client.onDidChangeStatus(update)];

  update();

  return {
    settingsText: () => (settingsShown ? settings.text : undefined),
    dispose() {
      if (timer) clearInterval(timer);
      subscriptions.forEach((subscription) => subscription.dispose());
      room.dispose();
      clock.dispose();
      settings.dispose();
    },
  };
}
