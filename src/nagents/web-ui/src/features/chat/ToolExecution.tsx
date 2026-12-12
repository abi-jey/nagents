import { useId, useRef, useState, type ReactNode } from "react";
import { Icon } from "../../components/Icon.js";
import { ActivityStatus } from "./ActivityStatus.js";
import { ExecutionValue } from "./ExecutionValue.js";
import { executionDuration, executionStatus, executionTarget } from "./executionPresentation.js";
import { toolPresentation } from "./toolPresentation.js";
import type { Entry } from "./transcript.js";

type Panel = { key: string; label: string; content: ReactNode };

export function ToolExecution({ entry, open, toggle, metadata, statusDescription }: {
  entry: Entry; open?: boolean; toggle?: (open: boolean) => void; metadata: ReactNode; statusDescription: string;
}) {
  const id = useId();
  const tabs = useRef<HTMLDivElement>(null);
  const separateResult = useRef(false);
  const revealedStream = useRef(false);
  const streamedInputs = useRef(false);
  const [chosen, choose] = useState("");
  const name = entry.title || "Tool call";
  const presentation = toolPresentation(name, entry.remoteReview);
  const target = executionTarget(entry);
  const status = executionStatus(entry);
  const busy = status.tone === "active" && entry.result === undefined;
  const preparing = entry.state === "Preparing";
  // Argument streaming is also a reading surface. Keep its plain pre/code
  // after the call is ready instead of replacing it with a native input view.
  if (preparing) streamedInputs.current = true;
  // Reveal the first live chunk, then keep that reading surface through the
  // final result. Explicit disclosure and tab choices always take precedence.
  if (busy && entry.text) revealedStream.current = true;
  // Promote a matching stream in place, but never remove an existing result
  // surface. Its reading position must survive late output and tab switches too.
  const matchingOutput = !!entry.text && entry.text === entry.result;
  if (entry.result !== undefined && !matchingOutput) separateResult.current = true;
  const sameOutput = matchingOutput && !separateResult.current;
  const panels: Panel[] = [];
  if (entry.result !== undefined && !sameOutput) panels.push({
    key: "result", label: "Result", content: <ExecutionValue label="Result" text={entry.result} formatOutput toolName={name} />,
  });
  if (entry.text) panels.push({
    key: "stream", label: sameOutput ? "Result" : "Output",
    content: <ExecutionValue label={sameOutput ? "Result" : "Streamed output"} text={entry.text} formatOutput={sameOutput} toolName={name} preserveReadingSurface />,
  });
  if (entry.inputs !== undefined) panels.push({
    key: "inputs", label: "Inputs", content: <>
      {preparing && <p className="tool-input-note">Receiving arguments. This tool has not started.</p>}
      {entry.toolProgress === "abandoned" && <p className="tool-input-note">This proposed call was not executed.</p>}
      {entry.inputsTruncated && <p className="tool-input-note">Partial preview limited to 16,384 characters. Complete inputs appear when the call is ready.</p>}
      <ExecutionValue label={preparing ? "Arguments being received" : "Inputs"} text={entry.inputs}
        formatInputs={!streamedInputs.current && !entry.inputsTruncated} toolName={name}
        emptyText={preparing ? "Waiting for arguments…" : undefined} />
    </>,
  });
  panels.push({ key: "metadata", label: "Details", content: <div className="tool-metadata">
    {entry.unattributed && <p className="record-note">This event has no unique invocation identity. It has not been attributed to either call sharing this ID.</p>}
    {entry.state === "Recorded result" && <p className="record-note">Result saved in conversation history. Original execution status and timing may be unavailable.</p>}
    {entry.delegatedTaskId && <p className="record-note">Delegated to <a href={`#${encodeURIComponent(`task-${entry.delegatedTaskId}`)}`}>{entry.delegatedTaskId}</a>. The task has its own execution state.</p>}
    {["schedule_wakeup", "wake_up_in"].includes(name) && <p className="record-note">This is the scheduling request, not evidence that a wake-up fired.</p>}
    {presentation.origin && <p className="record-note">MCP connection: {presentation.origin}. Method: {presentation.method}.</p>}
    {entry.remoteReview && <p className="record-note">Review of {entry.remoteReview.tool} requested by {entry.remoteReview.agent}. This records the approval decision; the remote agent reports execution separately.</p>}
    {metadata}
  </div> });
  const selected = panels.some((panel) => panel.key === chosen) ? chosen
    : revealedStream.current && entry.text ? "stream" : panels[0].key;
  return (
    <details className="execution-record tool-record" data-tone={status.tone} data-busy={busy || undefined}
      data-live={!!entry.runId && !entry.recorded || undefined}
      data-tool-family={presentation.family}
      data-preparing={preparing || undefined} data-disclosure-key={entry.id} open={open ?? revealedStream.current}
      onToggle={(event) => { if (open === undefined || event.currentTarget.open !== open) toggle?.(event.currentTarget.open); }}>
      <summary>
        <span className="tool-symbol"><Icon name={presentation.icon} size={16} /></span>
        <span className="tool-heading">
          <span className="execution-name" title={name}>{presentation.label}</span>
          {preparing && entry.inputs ? <span className="tool-argument-preview">{entry.inputs}</span>
            : target ? <span className="execution-target" title={target}>{target}</span>
            : busy && <span className="tool-skeleton" aria-hidden="true"><i /><i /></span>}
        </span>
        <span className="tool-outcome">
          <span className="execution-state" data-state={entry.state} title={statusDescription}
            role="status" aria-live="polite" aria-atomic="true"><ActivityStatus label={status.label} tone={status.tone} /></span>
          {entry.approval && <span className="execution-approval" title={`Approval: ${entry.approval}`} aria-label={`Approval: ${entry.approval}`}>
            {entry.approval === "Always allowed in workspace" ? "Always allowed"
              : entry.approval === "Allowed by channel policy" ? "Channel policy" : entry.approval}
          </span>}
          {entry.durationMs !== undefined && Number.isFinite(entry.durationMs) && entry.durationMs >= 0 &&
            <span className="execution-duration">{executionDuration(entry.durationMs)}</span>}
        </span>
      </summary>
      <div className="tool-inspector">
        {entry.error && <div className="tool-error"><span>Error</span><pre tabIndex={0} role="region" aria-label="Error">{entry.error}</pre></div>}
        <div className="tool-tabs" role="tablist" aria-label={`${name} inspection`} ref={tabs}
          onKeyDown={(event) => {
            const buttons = [...(tabs.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]') || [])];
            const current = buttons.indexOf(event.target as HTMLButtonElement);
            if (current < 0) return;
            const index = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
              : event.key === "ArrowRight" ? (current + 1) % buttons.length
              : event.key === "ArrowLeft" ? (current + buttons.length - 1) % buttons.length : -1;
            if (index < 0) return;
            event.preventDefault();
            choose(panels[index].key);
            buttons[index].focus({ preventScroll: true });
            buttons[index].scrollIntoView?.({ block: "nearest", inline: "nearest" });
          }}>
          {panels.map((panel) => <button key={panel.key} type="button" role="tab" id={`${id}-tab-${panel.key}`}
            aria-selected={selected === panel.key} aria-controls={`${id}-panel-${panel.key}`}
            tabIndex={selected === panel.key ? 0 : -1} onClick={() => choose(panel.key)}>{panel.label}</button>)}
        </div>
        {panels.map((panel) => <div key={panel.key} className="tool-panel" role="tabpanel" data-panel={panel.key}
          id={`${id}-panel-${panel.key}`} aria-labelledby={`${id}-tab-${panel.key}`} hidden={selected !== panel.key}
          tabIndex={panel.key === "metadata" ? 0 : -1}>{panel.content}</div>)}
      </div>
    </details>
  );
}
