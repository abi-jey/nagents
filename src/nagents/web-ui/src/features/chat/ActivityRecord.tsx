import { MessageContent } from "./MessageContent.js";
import { Icon } from "../../components/Icon.js";
import type { Entry } from "./transcript.js";

function localTime(value?: string) {
  if (!value || !Number.isFinite(Date.parse(value))) return null;
  const when = new Date(value);
  const today = when.toDateString() === new Date().toDateString();
  return <time dateTime={value} title={value}>{when.toLocaleString(undefined, {
    ...(today ? {} : { month: "short", day: "numeric" }), hour: "numeric", minute: "2-digit", second: "2-digit",
  })}</time>;
}

export function ActivityRecord({ entry, open, toggle }: {
  entry: Entry;
  open: boolean;
  toggle: (open: boolean) => void;
}) {
  if (entry.wakeupRow) {
    const { stage, sources } = entry.wakeupRow;
    const scheduled = stage === "schedule";
    const showDue = entry.dueAt && entry.firedAt && Math.abs(Date.parse(entry.firedAt) - Date.parse(entry.dueAt)) >= 1000;
    const label = entry.state === "Failed" || entry.state === "Cancelled"
      ? `${scheduled ? "Wake-up" : "Wake-up run"} ${entry.state.toLowerCase()}`
      : scheduled ? "Wake-up scheduled" : "Wake-up fired";
    return <details className="wakeup-record" data-activity-kind="wakeup" data-stage={stage} data-state={entry.state}
      data-disclosure-key={entry.id} open={open}
      onToggle={event => { if (event.currentTarget.open !== open) toggle(event.currentTarget.open); }}>
      <summary className="wakeup-line">
        <Icon name="clock" size={16} />
        <strong>{label}</strong>
        <span>{scheduled ? entry.text : showDue && <>Due {localTime(entry.dueAt)}</>}</span>
        {localTime(scheduled ? entry.dueAt : entry.firedAt)}
        <Icon name="chevron" size={14} />
      </summary>
      <div className="wakeup-details">
        {entry.text && <p>{entry.text}</p>}
        <dl>
          {entry.dueAt && <><dt>Due</dt><dd><time dateTime={entry.dueAt}>{entry.dueAt}</time></dd></>}
          {entry.firedAt && <><dt>Fired</dt><dd><time dateTime={entry.firedAt}>{entry.firedAt}</time></dd></>}
          <dt>Wake-up</dt><dd>{entry.wakeupId}</dd>
          {entry.runId && <><dt>Run</dt><dd>{entry.runId}</dd></>}
        </dl>
        {sources.map(source => source.kind === "error" ? <p key={source.id} className="wakeup-error">{source.text}</p> : <details key={source.id}>
          <summary>{source.kind === "context" ? "Saved context · untrusted schedule data"
            : source.kind === "notification" ? "Notification delivery"
            : source.kind === "tool" ? "Scheduling request & receipt" : "Timer record"}</summary>
          <pre tabIndex={0}>{JSON.stringify(source, null, 2)}</pre>
        </details>)}
      </div>
    </details>;
  }
  const notification = entry.kind === "notification";
  const label = notification
    ? `${entry.cause === "wakeup" ? "Wake-up" : "Completion"} notification: ${entry.sourceName} → ${entry.taskName}`
    : "Wake-up";
  const identity = [
    ["Notification", entry.notificationId], ["Wake-up", entry.wakeupId],
    ["Run", entry.runId], ["Source session", entry.sourceTaskId],
    ["Recipient task", entry.taskId], ["Cause", entry.cause],
  ];
  return (
    <details className="activity-record" data-activity-kind={notification ? "notification" : "wakeup"} data-disclosure-key={entry.id} open={open}
      onToggle={(event) => { if (event.currentTarget.open !== open) toggle(event.currentTarget.open); }}>
      <summary>
        <span className="execution-summary">
          <span className="activity-heading">
            <span className="activity-symbol"><Icon name={!notification || entry.cause === "wakeup" ? "clock" : "team"} size={16} /></span>
            <span className="execution-name" title={label}>{label}</span>
          </span>
          <span className="execution-state" data-state={entry.state}>{notification ? "Delivered" : entry.state}</span>
        </span>
      </summary>
      <div className="execution-detail">
        {notification && <p className="record-note">Notification delivered: {entry.sourceName} to {entry.taskName}. Delivery and recipient activation are separate events.</p>}
        <dl className="request-identity">
          {identity.filter(([, value]) => value !== undefined && value !== "").map(([name, value]) => (
            <div className="identity-pair" key={name}><dt>{name}</dt><dd>{value}</dd></div>
          ))}
        </dl>
        {entry.dueAt && <p className="record-note">Due <time dateTime={entry.dueAt}>{entry.dueAt}</time></p>}
        <MessageContent text={entry.text} />
      </div>
    </details>
  );
}
