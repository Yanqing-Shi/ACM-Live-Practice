import { isCoach } from "./session";
import type { ClientMessage, Room } from "./types";

/** Message types sent after joining; joining and leaving are handled apart. */
export type RoomMessageType = Exclude<ClientMessage["type"], "join_room" | "leave_room">;

export type MessageRule = {
  /**
   * Who may send it: any member, coaches included; any member of the team
   * (a "player", not a coach); or only the member holding control, which a
   * coach never is.
   */
  who: "member" | "player" | "controller";
  /**
   * What a refused sender hears: an error message, or nothing. Silence is for
   * frequent, disposable messages, which older clients would otherwise show
   * as an error on every keystroke.
   */
  refusal: "error" | "drop";
  /** The error sent on refusal. */
  error?: string;
};

function controllerOnly(action: string): MessageRule {
  return { who: "controller", refusal: "error", error: `Only controller can ${action}` };
}

const MEMBER: MessageRule = { who: "member", refusal: "error" };

/**
 * One rule per message type. The type of this table makes a new message type
 * fail to compile until it has a rule, so nothing new is open to every
 * member by accident.
 */
export const MESSAGE_RULES: Record<RoomMessageType, MessageRule> = {
  // A coach watches: they never hold control, so they cannot ask for it.
  request_control: {
    who: "player",
    refusal: "error",
    error: "Coaches watch the room; they cannot take control",
  },
  approve_control: {
    who: "controller",
    refusal: "error",
    error: "Only the current controller can approve control requests",
  },
  reject_control: {
    who: "controller",
    refusal: "error",
    error: "Only the current controller can reject control requests",
  },
  give_control: {
    who: "controller",
    refusal: "error",
    error: "Only the current controller can give control away",
  },
  update_file: controllerOnly("edit files"),
  switch_file: controllerOnly("switch the active file"),
  run_code: controllerOnly("run code"),
  run_tests: controllerOnly("run tests"),
  run_interactive: controllerOnly("run interactive tests"),
  stop_run: controllerOnly("stop a run"),
  stress_start: controllerOnly("run a stress test"),
  create_file: controllerOnly("create files"),
  create_folder: controllerOnly("create folders"),
  rename_item: controllerOnly("rename files or folders"),
  delete_item: controllerOnly("delete files or folders"),
  update_console_input: controllerOnly("edit console input"),
  update_stdin_mode: controllerOnly("change input mode"),
  restore_run_file: controllerOnly("restore files"),
  update_run_config: controllerOnly("change the run settings"),
  // Any member may operate the contest clock, a coach too.
  contest_configure: MEMBER,
  contest_start: MEMBER,
  contest_end: MEMBER,
  contest_reset: MEMBER,
  // Who may join concerns the whole team, like the clock: any member of the
  // team may lock the room or unlock it. A coach may not.
  set_room_lock: {
    who: "player",
    refusal: "error",
    error: "Only the team can lock or unlock the room, not a coach",
  },
  // Cursor moves and pointing are frequent and disposable: a refused one is
  // dropped, so a client that has just lost control shows no error.
  update_cursor: {
    who: "controller",
    refusal: "drop",
    error: "Only the member with control shares a cursor",
  },
  // Any member may point, a coach too: pointing at a line is how a coach
  // talks about the code without ever touching it.
  point: { who: "member", refusal: "drop" },
};

export type PermissionResult =
  | { ok: true }
  | { ok: false; error: string; refusal: "error" | "drop" };

/** May `userName` send a message of this type in this room right now? */
export function checkMessagePermission(
  room: Room,
  userName: string,
  messageType: ClientMessage["type"]
): PermissionResult {
  if (messageType === "join_room" || messageType === "leave_room") {
    return { ok: true };
  }

  const rule = MESSAGE_RULES[messageType];

  // A type without a rule (only possible through a cast) is refused.
  if (!rule) {
    return { ok: false, error: "Unknown message type", refusal: "error" };
  }

  if (rule.who === "controller" && room.currentController !== userName) {
    return {
      ok: false,
      error: rule.error || "Only controller can change room state",
      refusal: rule.refusal,
    };
  }

  if (rule.who === "player" && isCoach(room, userName)) {
    return {
      ok: false,
      error: rule.error || "Coaches cannot do this",
      refusal: rule.refusal,
    };
  }

  return { ok: true };
}

export function isControllerOnlyMessageType(
  messageType: ClientMessage["type"]
): boolean {
  return (
    messageType !== "join_room" &&
    messageType !== "leave_room" &&
    MESSAGE_RULES[messageType]?.who === "controller"
  );
}

/** The controller rule alone, as an error message for the sender. */
export function validateControllerAction(
  room: Room,
  userName: string,
  messageType: ClientMessage["type"]
): { ok: true } | { ok: false; error: string } {
  const result = checkMessagePermission(room, userName, messageType);

  return result.ok ? result : { ok: false, error: result.error };
}
