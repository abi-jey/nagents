import type { IconName } from "../../components/Icon.js";
import type { ActivityCategory, ChatAppearance } from "../settings/appearance.js";
import { toolPresentation } from "./toolPresentation.js";
import { executionStatus, executionTarget } from "./executionPresentation.js";
import type { Entry, TranscriptItem } from "./transcript.js";
import { hasResponseDetails } from "./responseMetadata.js";
import { hasAssistantContent } from "./agentLabels.js";

export const activityLabels: Record<Exclude<ActivityCategory, "reasoning">, { label: string; icon: IconName }> = {
  files: { label: "File changes", icon: "edit" },
  agents: { label: "Agent activity", icon: "team" }, notices: { label: "Notices", icon: "clock" },
  tools: { label: "Tools", icon: "tools" },
};
export function activityCategory(item: TranscriptItem): Exclude<ActivityCategory, "reasoning"> | undefined {
  if (item.kind !== "entry") return "agents";
  const entry = item.entry;
  if (entry.delegation) return "agents";
  if (entry.delivery || entry.liveCaption || entry.uploads?.length || entry.artifacts?.length || entry.artifactError) return undefined;
  if (entry.kind === "tool") {
    const family = toolPresentation(entry.title || "", entry.remoteReview).family;
    return ["edit", "write"].includes(family) ? "files"
      : family === "team" ? "agents" : ["schedule", "compact"].includes(family) ? "notices" : "tools";
  }
  if (entry.kind === "task") return "agents";
  if (["context", "status", "notification", "wakeup", "agent_change", "retained_tasks"].includes(entry.kind)) return "notices";
  return undefined;
}
export function hasDisplayableReasoning(entry: Entry, appearance?: ChatAppearance): boolean {
  return appearance?.activity.reasoning.placement !== "hidden" && hasResponseDetails(entry.responseMetadata) ||
    !!entry.responseMetadata && ["failed", "cancelled"].includes(entry.responseMetadata.status);
}
export function visibleTranscriptItems(items: TranscriptItem[], appearance?: ChatAppearance): TranscriptItem[] {
  return items.filter(item => {
    if (item.kind !== "entry" || item.entry.kind !== "assistant") return true;
    return hasAssistantContent(item.entry) || hasDisplayableReasoning(item.entry, appearance);
  });
}
export function autoExpandActivity(item: TranscriptItem): boolean {
  return item.kind === "entry" ? !!item.entry.error || item.entry.kind === "error" ||
    ["error", "warning"].includes(item.entry.level || "") ||
    ["Error", "Failed", "Approval denied", "Interrupted", "No result recorded"].includes(item.entry.state || "")
    : item.kind === "thread" && item.thread.state.toLowerCase() === "failed";
}
// The review dialog owns the decision. Keep a waiting row visible even in
// Messages only, without changing the reader's disclosure preferences.
export function importantActivity(item: TranscriptItem): boolean {
  return autoExpandActivity(item) || (item.kind === "entry"
    ? ["Waiting for approval", "Approval required"].includes(item.entry.state || "")
    : item.kind === "thread" && item.thread.state.toLowerCase() === "waiting");
}
function scope(item: TranscriptItem): string {
  return item.kind === "entry" ? `${item.entry.runId || ""}:${item.entry.taskId || ""}:${item.entry.activation || 0}` : "agents";
}
export function itemKey(item: TranscriptItem): string {
  return item.kind === "entry" ? item.entry.id : item.kind === "thread" ? `task:${item.thread.id}` : item.id;
}
export type ActivityGroup = { kind: "activity_group"; id: string; category: Exclude<ActivityCategory, "reasoning">; scope: string; items: TranscriptItem[] };
export type PresentationItem = TranscriptItem | ActivityGroup;

/** Keep revealed activity visible while deriving groups from current content. */
export class ActivityLayout {
  private appearance = "";
  private shown = new Set<string>();

  render(items: TranscriptItem[], appearance?: ChatAppearance, insideGroup = false): PresentationItem[] {
    const signature = JSON.stringify([appearance, insideGroup]);
    if (signature !== this.appearance) {
      this.appearance = signature;
      this.shown.clear();
    }
    const visibleItems = visibleTranscriptItems(items, appearance);
    if (!visibleItems.length) this.shown.clear();
    return groupActivity(visibleItems, appearance, insideGroup, this.shown);
  }
}

/** Derive reading layout without changing transcript identities or execution state. */
export function activityLayout(items: TranscriptItem[], appearance?: ChatAppearance, insideGroup = false): PresentationItem[] {
  return groupActivity(visibleTranscriptItems(items, appearance), appearance, insideGroup);
}
function groupActivity(items: TranscriptItem[], appearance?: ChatAppearance, insideGroup = false, shown = new Set<string>()): PresentationItem[] {
  const result: PresentationItem[] = [];
  items.forEach((item) => {
    const category = activityCategory(item), rule = category && appearance?.activity[category];
    const key = itemKey(item);
    const hidden = rule?.placement === "hidden" && !importantActivity(item) && !shown.has(key);
    if (!hidden) {
      shown.add(key);
      const lifecycle = item.kind === "entry" && (item.entry.delegation || item.entry.wakeupRow);
      if (category && rule?.placement === "grouped" && !insideGroup && !lifecycle) {
        const previous = result.at(-1), itemScope = scope(item);
        if (previous?.kind === "activity_group" && previous.category === category && previous.scope === itemScope) previous.items.push(item);
        else result.push({ kind: "activity_group", id: `activity:${itemKey(item)}`, category, scope: itemScope, items: [item] });
      } else result.push(item);
    }
  });
  return result;
}
/** The label and target must describe the same call, including parallel batches. */
export function activitySummary(items: TranscriptItem[]) {
  const attention = items.findLast(importantActivity);
  const executing = items.findLast(item => item.kind === "entry" && item.entry.kind === "tool" &&
    ["Starting", "Running", "Receiving output", "Awaiting execution result"].includes(item.entry.state || ""));
  // While a batch is being assembled follow the newest preview. Between
  // executions show the next queued call, not the last one in the batch.
  const active = executing ||
    items.findLast(item => item.kind === "entry" && item.entry.kind === "tool" && item.entry.state === "Preparing") ||
    items.find(item => item.kind === "entry" && item.entry.kind === "tool" && item.entry.state === "Requested");
  const failed = items.findLast(item => item.kind === "entry" && item.entry.commandOutcome && executionStatus(item.entry).tone === "error");
  const focus = attention || active || failed || items.at(-1);
  const tool = focus?.kind === "entry" && focus.entry.kind === "tool" ? focus.entry : undefined;
  const status = tool && executionStatus(tool);
  const target = tool ? [toolPresentation(tool.title || "Tool call", tool.remoteReview).label, executionTarget(tool)].filter(Boolean).join(" · ")
    : focus?.kind === "thread" ? focus.thread.name : "";
  const summary = { target, key: focus && itemKey(focus), live: !!tool?.runId && !tool.recorded };
  if (attention) return { ...summary, state: "Needs attention", tone: status?.tone === "error" ? "error" : "pending" };
  if ((active || failed) && status) return { ...summary, state: status.label, tone: status.tone };
  if (items.some(item => item.kind === "entry" ? item.entry.streaming || ["Running", "Starting", "Preparing", "Requested"].includes(item.entry.state || "")
    : item.kind === "thread" && ["running", "starting", "queued"].includes(item.thread.state.toLowerCase())))
    return { ...summary, state: "Running", tone: "active" };
  if (items.length && items.every(item => item.kind === "entry" ? item.entry.state === "Completed" :
    item.kind === "thread" && ["completed", "done", "returned"].includes(item.thread.state.toLowerCase())))
    return { ...summary, state: "Done", tone: "complete" };
  return { ...summary, state: "", tone: "neutral" };
}

/** Temporary feedback belongs to the current turn, never to saved history. */
export function turnProgress(entries: Entry[], runId: string, appearance?: ChatAppearance): string {
  if (!runId) return "";
  const last = entries.findLast(entry => entry.runId === runId && !entry.taskId &&
    ["user", "assistant", "tool", "error"].includes(entry.kind));
  if (last?.kind === "user" && !last.queued) return "Preparing";
  if (last?.kind !== "assistant" || !last.streaming || hasAssistantContent(last) || hasDisplayableReasoning(last, appearance)) return "";
  return last.responseMetadata?.status === "thinking" ? "Thinking" : "Responding";
}
