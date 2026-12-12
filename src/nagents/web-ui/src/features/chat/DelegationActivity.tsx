import { useId, useState } from "react";
import { Icon } from "../../components/Icon.js";
import { MessageContent } from "./MessageContent.js";
import { ExecutionRecord } from "./ExecutionRecord.js";
import { delegationPreview, type DelegationPresentation } from "./delegationFlow.js";
import { delegationRelayState, relayAppears } from "./relayActivity.js";
import { RelayActivityMark } from "./RelayActivityMark.js";
import { SlidingActivityText } from "./SlidingActivityText.js";
import { ArtifactImages } from "./ArtifactImages.js";

function plainPreview(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[^\n]*\n?|```/g, " "))
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/(^|\n)\s{0,3}#{1,6}\s+/g, "$1")
    .replace(/(^|\n)\s*[-*+]\s+/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function DelegationActivity({ item, open, toggle, inspect }: {
  item: DelegationPresentation; open: boolean; toggle: (open: boolean) => void; inspect?: (id: string) => void;
}) {
  const id = useId(), preview = delegationPreview(item);
  const [latestToolOpen, setLatestToolOpen] = useState(true);
  const [lastToolOpen, setLastToolOpen] = useState(true);
  const relayState=delegationRelayState(item);
  const latest=item.latest;
  const activity=item.kind==="result"?"result":latest
    ? `${latest.kind}:${latest.responseId || (latest.generationId ? `${latest.generationId}:${latest.toolIndex ?? 0}` : latest.callId || latest.id)}` : "assignment";
  const identity = item.profileName || item.profile;
  const label = `${identity}${item.name ? ` · ${item.name}` : ""}`;
  const displayPreview = preview.tool ? preview.text : plainPreview(preview.text);
  const settledStart = item.kind === "start" && ["done", "failed", "cancelled"].includes(item.phase);
  const roleTag = settledStart && item.accepted ? "Delegated" : item.phase === "failed" ? "Failed"
    : item.phase === "cancelled" ? "Cancelled" : item.kind === "result" ? "Result" : "";
  return <div className="delegation-activity" data-phase={item.phase} data-event={item.kind} data-task-id={item.taskId} data-activation={item.activation}>
    <button type="button" className="delegation-line" aria-expanded={open} aria-controls={`${id}-details`} onClick={() => toggle(!open)}
      aria-label={`${label}. ${item.kind === "result" ? "Result" : "Delegation"}. ${item.phase}. ${preview.tool ? `${preview.tool}: ` : ""}${displayPreview}`}>
      <RelayActivityMark state={relayState} appear={relayAppears(item)} />
      <strong title={identity !== item.profile ? `Connection: ${item.profile}` : undefined}>{identity}</strong>{item.name && <span className="delegation-instance">{item.name}</span>}
      {roleTag && <span className={`delegation-kind kind-${item.kind}`}>{roleTag}</span>}
      <span className={`delegation-preview${preview.tool ? " is-tool" : ""}`} aria-busy={preview.live}>
        {preview.tool && <code>{preview.tool}:</code>}<SlidingActivityText text={displayPreview} activity={activity} tool={!!preview.tool} live={preview.live} />
      </span>
      <Icon name="chevron" size={14} />
    </button>
    <section id={`${id}-details`} className="delegation-details" hidden={!open} aria-label={`${label} details`}>
      <header><span>{label}</span>{inspect && item.taskId && <button type="button" className="text-button" onClick={() => inspect(item.taskId)}>Open conversation<Icon name="chat" size={13} /></button>}</header>
      {item.detailsTruncated && <p className="task-history-notice">This preview was shortened. Open conversation to read the recorded messages.</p>}
      <div className="delegation-body">
        {item.kind === "result" ? (item.text || !item.artifacts?.length) && <MessageContent text={item.text || (item.detailsTruncated ? "Result preview omitted. Open conversation to read the recorded messages." : "No result text was recorded.")} /> : item.latest?.kind === "tool" ? <ExecutionRecord entry={item.latest} open={latestToolOpen} toggle={setLatestToolOpen} /> : preview.text && preview.text !== item.prompt && <MessageContent text={preview.text} />}
        {item.lastTool && (item.kind === "result" || item.latest?.kind !== "tool") && <ExecutionRecord entry={item.lastTool} open={lastToolOpen} toggle={setLastToolOpen} />}
      </div>
      <dl>{identity !== item.profile && <><dt>Connection</dt><dd><code>{item.profile}</code></dd></>}{item.profileDescription && <><dt>Remote description</dt><dd>{item.profileDescription}</dd></>}{item.taskId && <><dt>Session</dt><dd><code>{item.taskId}</code></dd></>}{item.activation !== undefined && <><dt>Activation</dt><dd>{item.activation}</dd></>}<dt>State</dt><dd>{item.phase}</dd>{item.provider && <><dt>Provider</dt><dd>{item.provider}</dd></>}{item.model && <><dt>Model</dt><dd>{item.model}</dd></>}<dt>Assigned task</dt><dd>{item.prompt}</dd></dl>
      <details className="delegation-evidence">
        <summary>Request &amp; records <span>{item.sources.length}</span></summary>
        {item.sources.map(source => {
          const title = source.kind === "tool" ? source.title === "agent_status" ? "Status check" : "Agent request"
            : source.kind === "context" ? "Saved context" : source.kind === "notification" ? "Completion delivery" : "Session lifecycle";
          return <section key={source.id} data-evidence-id={source.id} tabIndex={-1} aria-label={title}>
            <strong>{title}</strong><pre>{JSON.stringify(source, null, 2)}</pre>
          </section>;
        })}
      </details>
    </section>
    {item.kind === "result" && <ArtifactImages artifacts={item.artifacts} error={item.artifactError} />}
  </div>;
}
