import { useEffect, useRef, useState } from "react";
import type { ContestClock as ClockState } from "../lib/contest";
import { formatRoomCode, roomPath } from "../lib/validation";
import type { ClientMessage, ContestState, MemberState } from "../protocol";
import type { ConnectionPhase } from "../state/useRoomConnection";
import { ContestClock } from "./ContestClock";
import { CheckIcon, CopyIcon, KeyboardIcon, LockIcon, MoreIcon } from "./icons";

function MenuButton({
  canImport,
  lock,
  canReview,
  onOpenReview,
  onExportZip,
  onExportSnapshot,
  onImportSnapshot,
  onEditorSettings,
  onLeave,
}: {
  canImport: boolean;
  /** Null when the server cannot lock rooms. */
  lock: { locked: boolean; disabled: boolean; onToggle: () => void } | null;
  canReview: boolean;
  onOpenReview: () => void;
  onExportZip: () => void;
  onExportSnapshot: () => void;
  onImportSnapshot: () => void;
  onEditorSettings: () => void;
  onLeave: () => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;

    const onPointerDown = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };

    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);

    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const item = (label: string, action: () => void, extra: { disabled?: boolean; title?: string; danger?: boolean } = {}) => (
    <button
      type="button"
      role="menuitem"
      className={extra.danger ? "menu-item danger" : "menu-item"}
      disabled={extra.disabled}
      title={extra.title}
      onClick={() => {
        setOpen(false);
        action();
      }}
    >
      {label}
    </button>
  );

  return (
    <div className="menu" ref={ref}>
      <button
        type="button"
        className="icon-button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Room menu"
        onClick={() => setOpen(!open)}
      >
        <MoreIcon />
      </button>
      {open ? (
        <div className="menu-list" role="menu">
          {item("Review…", onOpenReview, {
            disabled: !canReview,
            title: canReview
              ? "Who had the keyboard, and every run over time"
              : "This server does not offer a review yet",
          })}
          <hr />
          {item("Download workspace (.zip)", onExportZip)}
          {item("Download snapshot (.json)", onExportSnapshot)}
          {item("Import snapshot…", onImportSnapshot, {
            disabled: !canImport,
            title: canImport ? undefined : "Only the member with control can import",
          })}
          <hr />
          {item("Editor settings…", onEditorSettings)}
          {lock
            ? item(lock.locked ? "Unlock room" : "Lock room", lock.onToggle, {
                disabled: lock.disabled,
                title: lock.locked
                  ? "Let new people join with the team code again"
                  : "Keep new people out. Everyone with a seat can still come back.",
              })
            : null}
          <hr />
          {item("Leave room", onLeave, { danger: true })}
        </div>
      ) : null}
    </div>
  );
}

export function TopBar({
  roomId,
  userName,
  phase,
  memberStates,
  currentController,
  controlRequests,
  contest,
  clock,
  canGiveControl,
  locked,
  canLock,
  isCoach,
  send,
  canReview,
  onOpenReview,
  onRequestControl,
  onGiveControl,
  onToggleLock,
  onExportZip,
  onExportSnapshot,
  onImportSnapshot,
  onEditorSettings,
  onLeave,
}: {
  roomId: string;
  userName: string;
  phase: ConnectionPhase;
  memberStates: MemberState[];
  currentController: string | null;
  controlRequests: string[];
  contest: ContestState;
  /** The room's contest clock at the current tick. */
  clock: ClockState;
  /** This member holds control and the server can hand it over unasked. */
  canGiveControl: boolean;
  /** New names are refused; members with a seat can still come back. */
  locked: boolean;
  /** The server can lock rooms, and this member may (a coach may not). */
  canLock: boolean;
  /** This member watches as a coach: they never take control. */
  isCoach: boolean;
  send: (message: ClientMessage) => void;
  /** Whether the server offers the review. */
  canReview: boolean;
  onOpenReview: () => void;
  onRequestControl: () => void;
  onGiveControl: (userName: string) => void;
  onToggleLock: () => void;
  onExportZip: () => void;
  onExportSnapshot: () => void;
  onImportSnapshot: () => void;
  onEditorSettings: () => void;
  onLeave: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const hasControl = currentController === userName;
  const requested = controlRequests.includes(userName);
  const controllerOnline = memberStates.some(
    (member) => member.name === currentController && member.connected
  );

  async function copyInvite() {
    const link = `${window.location.origin}${roomPath(roomId)}`;

    try {
      await navigator.clipboard.writeText(link);
    } catch {
      // Clipboard access can be denied; show the link so it can be copied by hand.
      window.prompt("Copy this invite link", link);
      return;
    }

    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  }

  return (
    <header className="topbar">
      <div className="topbar-left">
        <span className="brand">
          <span className="brand-mark small" aria-hidden="true">
            &lt;/&gt;
          </span>
          ICPC Live
        </span>
        <button
          type="button"
          className="room-code"
          onClick={copyInvite}
          title="Copy the invite link"
          aria-label={`Team code ${formatRoomCode(roomId)}. Copy the invite link.`}
        >
          <span data-testid="room-code">{formatRoomCode(roomId)}</span>
          {copied ? <CheckIcon /> : <CopyIcon />}
          <span className="room-code-hint">{copied ? "Link copied" : "Copy invite"}</span>
        </button>
        {locked ? (
          <span
            className="chip locked"
            data-testid="room-locked"
            title="Nobody new can join with the team code. Everyone with a seat can still come back. Unlock it from the room menu."
          >
            <LockIcon />
            Locked
          </span>
        ) : null}
      </div>

      <ContestClock
        contest={contest}
        clock={clock}
        disabled={phase !== "joined"}
        send={send}
      />

      <div className="topbar-right">
        <ul className="members" aria-label="Members">
          {memberStates.map((member) => {
            const isController = member.name === currentController;
            const isMe = member.name === userName;
            const coach = member.role === "coach";
            // The controller hands the keyboard over with one click. Nothing
            // typed is lost (it is sent first), and it can be asked back. A
            // coach never takes it.
            const giveable = canGiveControl && member.connected && !isMe && !coach;
            const content = (
              <>
                {isController ? <KeyboardIcon /> : null}
                <span className="member-name">{member.name}</span>
                {isMe ? <span className="you">you</span> : null}
                {coach ? <span className="role-badge">coach</span> : null}
              </>
            );

            return (
              <li
                key={member.name}
                className={[
                  "member",
                  member.connected ? "" : "offline",
                  isController ? "controller" : "",
                  giveable ? "giveable" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                title={
                  giveable
                    ? undefined
                    : `${member.name}${isMe ? " (you)" : ""}${coach ? ", coach (watches only)" : ""}${
                        isController ? ", has control" : ""
                      }${member.connected ? "" : ", offline"}`
                }
              >
                {giveable ? (
                  <button
                    type="button"
                    className="member-give"
                    title={`Give control to ${member.name}`}
                    onClick={() => onGiveControl(member.name)}
                  >
                    {content}
                  </button>
                ) : (
                  content
                )}
              </li>
            );
          })}
        </ul>

        {hasControl ? (
          <span className="control-state mine">You have control</span>
        ) : isCoach ? null : (
          <button
            type="button"
            className="button primary small"
            disabled={requested || phase !== "joined"}
            onClick={onRequestControl}
            title={
              currentController
                ? `${currentController} has control${controllerOnline ? "" : " but is offline"}`
                : "Nobody has control"
            }
          >
            {requested ? "Control requested…" : "Request control"}
          </button>
        )}

        <MenuButton
          canImport={hasControl}
          lock={
            canLock
              ? { locked, disabled: phase !== "joined", onToggle: onToggleLock }
              : null
          }
          canReview={canReview}
          onOpenReview={onOpenReview}
          onExportZip={onExportZip}
          onExportSnapshot={onExportSnapshot}
          onImportSnapshot={onImportSnapshot}
          onEditorSettings={onEditorSettings}
          onLeave={onLeave}
        />
      </div>
    </header>
  );
}
