// What the room menu (behind the status bar item) offers. No `vscode` import,
// so the choices can be unit tested.
import type { Capability, RoomStateMessage, RunOptions } from "./protocol";
import { readRunConfig, runSettingsSummary } from "./runSettings";

export type RoomMenuItem = {
  label: string;
  description?: string;
  /** A command id, or "approve:<name>" / "give:<name>" for a teammate. */
  run: string;
};

export type RoomMenuViewer = {
  userName: string;
  isController: boolean;
  /** A coach watches: they cannot ask for control or lock the room. */
  isCoach?: boolean;
  /** Whether the server supports an optional feature. */
  can: (cap: Capability) => boolean;
  /** The run settings the server allows, to describe the room's. */
  runOptions?: RunOptions | null;
};

/** Connected members other than `userName` who could be given control: not coaches. */
export function teammatesWhoCanTakeControl(state: RoomStateMessage, userName: string): string[] {
  const coaches = new Set(
    state.memberStates.filter((member) => member.role === "coach").map((member) => member.name)
  );

  return state.members.filter((name) => name !== userName && !coaches.has(name));
}

export function roomMenuItems(state: RoomStateMessage, me: RoomMenuViewer): RoomMenuItem[] {
  const items: RoomMenuItem[] = [];

  if (me.isController) {
    if (state.running && me.can("stop")) {
      items.push({ label: "$(debug-stop) Stop the run", run: "icpcLive.stopRun" });
    }

    items.push({ label: "$(play) Run the open file", description: "Ctrl+Enter", run: "icpcLive.runCode" });

    if (me.can("tests")) {
      items.push({
        label: "$(beaker) Run the tests next to the open file",
        description: "Ctrl+Shift+Enter",
        run: "icpcLive.runTests",
      });
    }

    if (me.can("interactive")) {
      items.push({
        label: "$(comment-discussion) Run the open file against its interactor",
        description: "interactor.* next to it",
        run: "icpcLive.runInteractive",
      });
    }

    if (me.can("stress")) {
      items.push({
        label: "$(zap) Stress test the open file",
        description: "with gen.* and brute.* next to it",
        run: "icpcLive.stressTest",
      });
    }

    if (me.can("run_config")) {
      items.push({
        label: "$(settings-gear) Run settings…",
        description: runSettingsSummary(readRunConfig(state.runConfig), me.runOptions ?? null),
        run: "icpcLive.runSettings",
      });
    }

    for (const name of state.controlRequests) {
      items.push({ label: `$(check) Give control to ${name}`, run: `approve:${name}` });
    }

    if (me.can("handoff")) {
      // Teammates who are asking already have an entry of their own above.
      // A coach never takes control.
      for (const name of teammatesWhoCanTakeControl(state, me.userName)) {
        if (!state.controlRequests.includes(name)) {
          items.push({ label: `$(key) Give control to ${name}`, run: `give:${name}` });
        }
      }
    }
  } else if (!me.isCoach && !state.controlRequests.includes(me.userName)) {
    items.push({ label: "$(edit) Request control", run: "icpcLive.requestControl" });
  }

  items.push(
    { label: "$(terminal) Edit program input", run: "icpcLive.editInput" },
    { label: "$(watch) Contest clock…", run: "icpcLive.clockMenu" },
    { label: "$(link) Copy invite link", run: "icpcLive.copyInvite" }
  );

  // Any member of the team may lock the room or unlock it; a coach may not.
  if (me.can("lock") && !me.isCoach) {
    items.push(
      state.locked
        ? { label: "$(unlock) Unlock room", description: "let new people join again", run: "icpcLive.unlockRoom" }
        : { label: "$(lock) Lock room", description: "keep new people out", run: "icpcLive.lockRoom" }
    );
  }

  items.push({ label: "$(sign-out) Leave room", run: "icpcLive.leaveRoom" });

  return items;
}
