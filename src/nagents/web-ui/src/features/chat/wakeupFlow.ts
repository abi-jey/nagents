import type { Entry } from "./transcript.js";

type Receipt = { wakeup_id: string; run_id: string; due_at: string; reason: string };
export type WakeupRow = { stage: "schedule" | "fire"; sources: Entry[] };

/** Only a successful local scheduling tool can supply an acknowledgement. */
export function scheduleReceipt(entry: Entry, root: string): Receipt | undefined {
  if (entry.kind !== "tool" || !["schedule_wakeup", "wake_up_in"].includes(entry.title || "") ||
    entry.taskId || entry.error || entry.unattributed || entry.remoteReview || entry.approval === "Denied" ||
    !["Completed", "Recorded result"].includes(entry.state || "") || !entry.result) return;
  try {
    const value = JSON.parse(entry.result);
    if (value?.status === "scheduled" && value.root_session_id === root && value.session_id === "" &&
      typeof value.wakeup_id === "string" && value.wakeup_id && typeof value.run_id === "string" && value.run_id &&
      (!entry.runId || entry.runId === value.run_id) && typeof value.reason === "string" &&
      typeof value.due_at === "string" && Number.isFinite(Date.parse(value.due_at))) return value;
  } catch { /* Unstructured or legacy results keep their original tool view. */ }
}

type Timer = {
  request?: Entry;
  receipt?: Receipt;
  scheduled?: Entry;
  lifecycle?: Entry;
  context?: Entry;
  related: Entry[];
};

/** A reconnect can deliver the saved firing or cancellation without its live event. */
export function pendingWakeups(entries: Entry[]): number {
  const scheduled = entries.filter(entry => entry.kind === "wakeup" && entry.state === "Scheduled");
  if (!scheduled.length) return 0;
  const resolved = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === "context" && entry.wakeupId && entry.firedAt) resolved.add(entry.wakeupId);
    if (typeof entry.wakeupOutcome?.wakeup_id === "string") resolved.add(entry.wakeupOutcome.wakeup_id);
  }
  return scheduled.filter(entry => !entry.wakeupId || !resolved.has(entry.wakeupId)).length;
}

/** Project two stable reading positions without changing the underlying event log.
 * A reason is untrusted display data; it never links a context row to a timer. */
export function wakeupRows(entries: Entry[], root: string): Entry[] {
  const timers = new Map<string, Timer>();
  for (const entry of entries) {
    if (entry.taskId || entry.delegation) continue;
    const receipt = scheduleReceipt(entry, root);
    const id = receipt?.wakeup_id || entry.wakeupId;
    if (!id) continue;
    const timer: Timer = timers.get(id) || { related: [] };
    if (receipt) {
      timer.request = entry;
      timer.receipt = receipt;
    } else if (entry.kind === "wakeup") {
      if (entry.scheduledRunId !== undefined || entry.state === "Scheduled") timer.scheduled = entry;
      if (entry.state !== "Scheduled") timer.lifecycle = entry;
    } else if (entry.kind === "context" && entry.historyId && entry.firedAt && entry.runId) {
      timer.context = entry;
    } else if (entry.kind === "error" || (entry.kind === "notification" && entry.cause === "wakeup" && !entry.sourceTaskId)) {
      timer.related.push(entry);
    }
    timers.set(id, timer);
  }
  if (!timers.size) return entries;
  const positions = new Map(entries.map((entry, index) => [entry.id, index]));
  const folded = new Set<Entry>();
  const rows: { entry: Entry; position: number }[] = [];
  for (const [id, timer] of timers) {
    const { request, receipt, scheduled, lifecycle, context } = timer;
    const schedule = request || scheduled;
    const firing = context || (lifecycle?.state === "Fired" || lifecycle?.firedAt !== undefined ? lifecycle : undefined);
    if (!schedule && !firing?.runId) continue;
    const outcome = context?.wakeupOutcome || request?.wakeupOutcome;
    const terminal = lifecycle?.state === "Cancelled" || lifecycle?.state === "Failed" ? lifecycle.state
      : outcome?.status === "cancelled" ? "Cancelled" : outcome?.status === "failed" ? "Failed" : undefined;
    // A diagnostic belongs in the row only after the host confirms failure.
    // Unrelated and recoverable errors keep their own visible records.
    const related = timer.related.filter(entry => !!entry.runId && (entry.kind === "error"
      ? terminal === "Failed" && entry.runId === (lifecycle?.runId || outcome?.run_id)
      : entry.runId === firing?.runId));
    const dueAt = receipt?.due_at || scheduled?.dueAt || firing?.dueAt;
    const reason = receipt?.reason || scheduled?.text || lifecycle?.text || "";
    function stage(stage: WakeupRow["stage"], position: number, state: string, runId: string | undefined, sources: Entry[]) {
      for (const source of sources) folded.add(source);
      rows.push({ position, entry: {
        id: `wakeup:${id}:${stage}`, kind: "wakeup", title: "Wake-up", state, text: reason, wakeupId: id,
        runId, dueAt, firedAt: stage === "fire" ? firing?.firedAt : undefined,
        wakeupRow: { stage, sources }, activity: Math.max(...sources.map(source => source.activity || 0)),
      } });
    }
    if (schedule) {
      const sources = [schedule];
      if (scheduled && scheduled !== request && scheduled !== firing && scheduled !== lifecycle) sources.push(scheduled);
      if (!firing && lifecycle && lifecycle !== schedule) sources.push(lifecycle);
      if (!firing) sources.push(...related);
      stage("schedule", positions.get(schedule.id)!, !firing && terminal || "Scheduled",
        receipt?.run_id || scheduled?.scheduledRunId, sources);
    }
    if (firing) {
      const sources = [firing, ...related];
      if (lifecycle && lifecycle !== firing) sources.push(lifecycle);
      // The reducer updates a live timer in place. Anchor its second stage
      // at the observed firing boundary, then the persisted input on reload.
      const after = lifecycle?.firedAfterId && positions.get(lifecycle.firedAfterId);
      const position = context ? positions.get(context.id)! : typeof after === "number" ? after + .5 : positions.get(firing.id)!;
      stage("fire", position, terminal || "Fired", firing.runId, sources);
    }
  }
  if (!rows.length) return entries;
  entries.forEach((entry, position) => { if (!folded.has(entry)) rows.push({ entry, position }); });
  return rows.sort((a, b) => a.position - b.position).map(row => row.entry);
}
