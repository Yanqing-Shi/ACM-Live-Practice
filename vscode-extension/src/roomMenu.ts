// What the room menu (behind the status bar item) offers. No `vscode` import,
// so the choices can be unit tested.
import type { Capability, RoomStateMessage } from "./protocol";

export type RoomMenuItem = {
  label: string;
  description?: string;
  /** A command id, or "approve:<name>" / "give:<name>" for a teammate. */
  run: string;
};

export type RoomMenuViewer = {
  userName: string;
  isController: boolean;
  /** Whether the server supports an optional feature. */
  can: (cap: Capability) => boolean;
};

export function roomMenuItems(state: RoomStateMessage, me: RoomMenuViewer): RoomMenuItem[] {
  const items: RoomMenuItem[] = [];

  if (me.isController) {
    items.push({ label: "$(play) Run the open file", description: "Ctrl+Enter", run: "icpcLive.runCode" });

    for (const name of state.controlRequests) {
      items.push({ label: `$(check) Give control to ${name}`, run: `approve:${name}` });
    }

    if (me.can("handoff")) {
      // Teammates who are asking already have an entry of their own above.
      for (const name of state.members) {
        if (name !== me.userName && !state.controlRequests.includes(name)) {
          items.push({ label: `$(key) Give control to ${name}`, run: `give:${name}` });
        }
      }
    }
  } else if (!state.controlRequests.includes(me.userName)) {
    items.push({ label: "$(edit) Request control", run: "icpcLive.requestControl" });
  }

  items.push(
    { label: "$(terminal) Edit program input", run: "icpcLive.editInput" },
    { label: "$(watch) Contest clock…", run: "icpcLive.clockMenu" },
    { label: "$(link) Copy invite link", run: "icpcLive.copyInvite" }
  );

  // Any member may lock the room or unlock it, like the clock.
  if (me.can("lock")) {
    items.push(
      state.locked
        ? { label: "$(unlock) Unlock room", description: "let new people join again", run: "icpcLive.unlockRoom" }
        : { label: "$(lock) Lock room", description: "keep new people out", run: "icpcLive.lockRoom" }
    );
  }

  items.push({ label: "$(sign-out) Leave room", run: "icpcLive.leaveRoom" });

  return items;
}
