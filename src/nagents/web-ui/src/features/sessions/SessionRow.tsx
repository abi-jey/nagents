import { useRef } from "react";
import { Icon } from "../../components/Icon.js";
import type { Session } from "../../types.js";
import { SessionMenu } from "./SessionMenu.js";

export function SessionRow({ session, selected, disabled, canDelete, canFork, select, remove, permanent, rename, fork, move }: {
  session: Session; selected: boolean; disabled: boolean; canDelete: boolean; canFork: boolean;
  select: (id: string) => void; remove?: (session: Session) => void; permanent?: (session: Session) => void;
  rename?: (session: Session) => void; fork?: (session: Session) => void; move?: () => void;
}) {
  const row = useRef<HTMLDivElement>(null);
  const displayTitle = session.title || "New session";
  const initial = (displayTitle.match(/[\p{Letter}\p{Number}]/u)?.[0] || Array.from(displayTitle.trim())[0] || "N").toLocaleUpperCase();
  const waitingApproval = !!session.active_run_id && (session.status === "approval" || session.status === "waiting_for_approval");
  return <div ref={row} className={`session-row${selected ? " selected" : ""}`} data-session-id={session.id}>
    <button className={`session${selected ? " selected" : ""}`}
      aria-label={`${displayTitle}${waitingApproval ? " — Waiting for approval" : session.active_run_id ? " — Working" : ""}`}
      aria-current={selected ? "page" : undefined} disabled={disabled} onClick={() => select(session.id)}
      title={`${displayTitle} · Updated ${session.updated_at.slice(0, 10)}`}>
      <Icon name={session.forked_from ? "branch" : "chat"} size={15} />
      <span className="session-monogram" aria-hidden="true">{initial}</span>
      <span className="session-title">{displayTitle}</span>
      {session.active_run_id && <span className={`session-working${waitingApproval ? " is-waiting" : ""}`} title={waitingApproval ? "Waiting for approval" : "Working"}><span className="sr-only">{waitingApproval ? "Waiting for approval" : "Working"}</span></span>}
      <small className="sr-only">Updated {session.updated_at.slice(0, 10)}</small>
    </button>
    {remove && <button className="session-delete" aria-label={`Move to Trash: ${session.title || "New session"}`}
      title="Move to Trash and stop this chat’s agents" disabled={!canDelete}
      onClick={() => remove(session)}><Icon name="trash" size={15} /></button>}
    <SessionMenu session={session} disabled={!canDelete} permanent={permanent} move={move}
      rename={!disabled && rename ? () => rename(session) : undefined}
      fork={fork ? () => fork(session) : undefined} forkDisabled={disabled || !canFork} contextTarget={row} />
  </div>;
}
