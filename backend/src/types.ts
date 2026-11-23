import type { WebSocket } from "ws";
import type {
  Capability,
  ContestState,
  ControlEvent,
  CursorSelection,
  FileItem,
  MemberRole,
  RunRecord,
  StdinMode,
} from "./protocol";

export * from "./protocol";

export type AuditEventAction =
  | "member_joined"
  | "member_left"
  | "control_requested"
  | "control_approved"
  | "control_handed_over"
  | "control_rejected"
  | "control_auto_transferred"
  | "control_idle_transferred"
  | "file_updated"
  | "file_switched"
  | "file_created"
  | "folder_created"
  | "item_renamed"
  | "item_deleted"
  | "console_input_updated"
  | "stdin_mode_updated"
  | "run_started"
  | "run_finished"
  | "snapshot_restored";

export type AuditEvent = {
  id: string;
  action: AuditEventAction;
  createdAt: string;
  actor: string;
  target?: string;
  detail?: string;
};

export type ClientInfo = {
  socket: WebSocket;
  userName: string;
  /** Last edit sequence number applied from this connection. */
  editSeq?: number;
  /** Optional features this connection announced and the server knows. */
  caps?: ReadonlySet<Capability>;
};

/** A seat in a room. The token itself is never stored, only its hash. */
export type RoomMember = {
  name: string;
  tokenHash: string;
  joinedAt: string;
  lastSeenAt: string;
  /** Set for a coach's seat, from its creation on; it never changes. */
  role?: MemberRole;
};

export type Room = {
  clients: ClientInfo[];
  members: RoomMember[];
  currentController: string | null;
  controlRequests: string[];
  files: FileItem[];
  folders: string[];
  activeFilePath: string;
  consoleInput: string;
  stdinMode: StdinMode;
  runHistory: RunRecord[];
  controlTimeline: ControlEvent[];
  auditEvents: AuditEvent[];
  contest: ContestState;
  /**
   * New names are refused while this is set; members with a seat can still
   * come back. It clears when the last seat is released.
   */
  locked: boolean;
  /** Runtime only: true while a run for this room is queued or executing. */
  runInProgress?: boolean;
  /**
   * Runtime only: when the current controller last did something, in ms
   * since the epoch. It decides when control passes from an idle controller.
   */
  controllerActiveAt?: number;
  /**
   * Runtime only: when each pending control request was made, in ms since
   * the epoch. Kept in step with `controlRequests` by the idle hand-over.
   */
  controlRequestedAt?: Map<string, number>;
  /**
   * Runtime only: where the controller's cursor was last, for members who
   * join later. Never saved; forgotten when control moves.
   */
  controllerCursor?: SharedCursor;
};

/** A member's cursor in one file, as `cursor_updated` carries it. */
export type SharedCursor = {
  userName: string;
  path: string;
  selections: CursorSelection[];
};
