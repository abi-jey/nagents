import type { ActiveRun, Snapshot, WireEvent } from "../../types.js";
import type { Position, SessionFrame } from "../../api/subscription.js";
import type { QueuedMessage } from "../../api/messages.js";
import { appendEvent, fromHistory, sameLiveCaption, sameTranscriptUser, type Entry } from "./transcript.js";
import { latestResponseMetadata } from "./responseMetadata.js";
import { artifactState } from "./artifactImageData.js";
import { scheduleReceipt } from "./wakeupFlow.js";

export type LiveTranscript = {
  entries: Entry[];
  position?: Position;
  activeRun?: ActiveRun;
  history?: Snapshot["history"];
  runHistory?: { runId: string; history: Snapshot["history"] };
  completedRuns?: { runId: string; cursor: number; epoch: string }[];
};
const finished = (status: string) => ["completed", "cancelled", "failed", "interrupted"].includes(status);
export function pendingApprovals(run?: ActiveRun): WireEvent[] {
  const pending = new Map<string, WireEvent>();
  for (const event of run?.events || []) {
    if (event.event === "approval" && typeof event.approval_id === "string") pending.set(event.approval_id, event);
    if (event.event === "approval_closed" && typeof event.approval_id === "string") pending.delete(event.approval_id);
  }
  for (const event of [...(run?.pending_approvals || []), ...(run?.approval ? [run.approval] : [])])
    if (typeof event.approval_id === "string") pending.set(event.approval_id, { ...event, event: "approval", run_id: event.run_id || run?.id });
  return [...pending.values()];
}
function compatible(saved: Entry, previous: Entry): boolean {
  if (saved.activationOmission || previous.activationOmission) return saved.kind === "status" && previous.kind === "status" &&
    !!saved.activationOmission && saved.activationOmission.sessionId === previous.activationOmission?.sessionId;
  if (saved.kind === "live_caption" || previous.kind === "live_caption") return sameLiveCaption(saved, previous);
  if (saved.kind === "tool_change" || previous.kind === "tool_change") return saved.kind === previous.kind &&
    !!saved.historyId && saved.historyId === previous.historyId && (saved.taskId || "") === (previous.taskId || "");
  if (saved.delivery || previous.delivery) return !!saved.delivery && saved.delivery.delivery_id === previous.delivery?.delivery_id;
  if (saved.abandoned || previous.abandoned) return false;
  if (saved.toolProgress || previous.toolProgress || saved.unattributed || previous.unattributed) return false;
  if (saved.callPosition !== undefined && previous.callPosition !== undefined && saved.callPosition !== previous.callPosition) return false;
  if (saved.kind !== previous.kind || previous.taskId || (previous.recorded && previous.kind !== "context")) return false;
  if (saved.responseId || previous.responseId) return saved.responseId === previous.responseId &&
    (!saved.responseSessionId || !previous.responseSessionId || saved.responseSessionId === previous.responseSessionId) &&
    (!saved.responseMetadata || !previous.responseMetadata ||
      saved.responseMetadata.response_session_id === previous.responseMetadata.response_session_id);
  return saved.kind !== "tool" || saved.callId === previous.callId;
}

function rowIds(entry: Entry): string[] { return [entry.historyId, entry.resultHistoryId].filter((id): id is string => !!id); }
function conflictingRows(left: Entry, right: Entry): boolean {
  const a = rowIds(left), b = rowIds(right);
  return !!a.length && !!b.length && !a.some((id) => b.includes(id));
}
function sameSavedEntry(saved: Entry, previous: Entry): boolean {
  if (!compatible(saved, previous)) return false;
  if (saved.delivery || saved.activationOmission) return true;
  if (saved.kind === "user" && sameTranscriptUser(saved, previous)) return true;
  if (saved.responseId && saved.responseId === previous.responseId) return true;
  const a = rowIds(saved), b = rowIds(previous);
  if (a.length && b.length) return a.some((id) => b.includes(id));
  if (a.length || b.length || saved.messageId || previous.messageId || saved.ingressId || previous.ingressId || saved.originId || previous.originId) return false;
  return saved.historyIndex !== undefined && saved.historyIndex === previous.historyIndex;
}
function sameTurn(left?: Entry, right?: Entry): boolean {
  return !!left && !!right && (sameTranscriptUser(left, right) || sameSavedEntry(left, right));
}
function turnOwners(entries: Entry[]): Map<Entry, Entry> {
  const owners = new Map<Entry, Entry>();
  const inputs = new Map<string, Entry>();
  let savedInput: Entry | undefined;
  for (const entry of entries) {
    if (entry.kind === "live_caption") continue;
    if (!entry.taskId && (entry.kind === "user" || entry.kind === "context")) {
      if (entry.historyIndex !== undefined) savedInput = entry;
      if (entry.runId && (entry.kind === "user" || entry.wakeupId)) inputs.set(entry.runId, entry);
    } else {
      // A wakeup/unlinked run must not inherit the last unrelated saved user.
      const owner = entry.runId ? inputs.get(entry.runId) : savedInput;
      if (owner) owners.set(entry, owner);
    }
  }
  return owners;
}
function newRow(entry: Entry, history?: Snapshot["history"]): boolean {
  if (!history) return false;
  const ids = rowIds(entry);
  return ids.length ? ids.some((id) => !history.some((row) => row.history_id === id))
    : entry.historyIndex !== undefined && entry.historyIndex >= history.length;
}

// History IDs identify saved rows; ingress/message IDs identify user turns.
// A live response can join only its own turn, in order. Text/prefix equality is
// never an identity; complete replay or a history baseline must establish a
// still-streaming response's place before it can claim a committed row.
export function reconcileHistory(previous: Entry[], snapshot: Snapshot & { root_session_id?: string }, announceNewUsers = false,
  knownHistory?: Snapshot["history"], canonicalRuns: ReadonlySet<string> = new Set(), preserveObserved = false): Entry[] {
  const saved = fromHistory(snapshot);
  const roots = saved.filter((item) => item.kind !== "task" && item.kind !== "retained_tasks");
  const oldOwners = turnOwners(previous), savedOwners = turnOwners(roots);
  const matched = new Set<number>();
  const turnPositions = new Map<Entry, number>();
  const matches = roots.map((entry) => {
    const owner = savedOwners.get(entry);
    let index = previous.findIndex((item, index) => !matched.has(index) && sameSavedEntry(entry, item));
    // The scheduler can acknowledge the tool before the transcript anchor
    // arrives. Its receipt also identifies the call on a reconnect with no
    // user-turn baseline. Never match on the reason or on the call ID alone.
    const receipt = index < 0 && entry.callId && scheduleReceipt(entry, snapshot.session_id);
    if (receipt) {
      index = previous.findIndex((item, i) => !matched.has(i) && item.callId === entry.callId &&
        item.runId === receipt.run_id && !conflictingRows(entry, item) &&
        scheduleReceipt(item, snapshot.session_id)?.wakeup_id === receipt.wakeup_id);
    }
    if (index < 0 && entry.kind !== "user" && owner) {
      index = previous.findIndex((item, i) => !matched.has(i) && i > (turnPositions.get(owner) ?? -1) &&
        compatible(entry, item) && !conflictingRows(entry, item) && sameTurn(owner, oldOwners.get(item)) &&
        // A complete active replay identifies response slots within this user
        // turn even on a cold reconnect. Its still-streaming slot may already
        // have committed a row before the final event reaches the web consumer.
        (!item.streaming || !!snapshot.active_run?.events || newRow(entry, knownHistory)));
    }
    if (index >= 0) {
      matched.add(index);
      if (owner) turnPositions.set(owner, index);
    }
    return index;
  });
  const matchedIds = new Set([...matched].map((index) => previous[index].id));
  const next: Entry[] = [];
  const used = new Set<string>();
  let after = 0;
  let serial = 0;
  const id = () => {
    let candidate: string;
    do { candidate = `saved-${serial++}`; } while (previous.some((item) => item.id === candidate) || next.some((item) => item.id === candidate));
    return candidate;
  };
  function keep(entry: Entry) {
    if (used.has(entry.id) || matchedIds.has(entry.id)) return;
    // Only a checkpoint ordered after a successful root finish makes saved
    // history authoritative over unbound assistant stream copies. Never assign
    // those copies to a row by text, run order, or a stale history baseline.
    if (entry.kind === "assistant" && !entry.taskId && !entry.historyId && canonicalRuns.has(entry.runId || "")) return;
    const freshCaption = ["live_caption", "agent_change", "tool_change"].includes(entry.kind) && !knownHistory?.some((row) => row.history_id === entry.historyId);
    const owner = oldOwners.get(entry);
    const observed = preserveObserved && !entry.recorded && (!rowIds(entry).length || rowIds(entry).some(id =>
      !knownHistory?.some(row => row.history_id === id))) && (!owner || roots.some(saved => sameTurn(owner, saved)));
    if (entry.kind === "context" && entry.wakeupId) return; // The saved input can be compacted away.
    if (!entry.delivery && (observed || freshCaption || entry.runId || entry.queued || (!entry.recorded && entry.taskId))) { next.push(entry); used.add(entry.id); }
  }
  for (const [position, entry] of roots.entries()) {
    const index = matches[position];
    if (index < 0) {
      const activity = (entry.origin || entry.liveCaption) && announceNewUsers ? [...previous, ...next].reduce((latest, item) => Math.max(latest, item.activity || 0), 0) + 1 : entry.activity;
      next.push({ ...entry, id: entry.delivery || ["live_caption", "tool_change"].includes(entry.kind) ? entry.id : id(), activity }); continue;
    }
    for (let i = after; i < index; i++) keep(previous[i]);
    const old = previous[index];
    next.push(entry.delivery || entry.activationOmission ? { ...entry, id: old.id } : entry.kind === "live_caption"
      ? { ...entry, id: old.id, activity: old.activity } : entry.kind === "user"
      ? { ...old, ...entry, id: old.id, runId: old.runId, queued: false, admission: undefined, state: undefined, activity: old.activity,
          voice: entry.voice, voiceSessionId: entry.voiceSessionId,
          origin: entry.origin, originId: entry.originId, provenance: entry.provenance, channelContext: entry.channelContext,
           channel: entry.channel, parts: entry.parts, uploads: entry.uploads }
      : { ...entry, ...old, historyId: entry.historyId, resultHistoryId: entry.resultHistoryId,
          wakeupOutcome: entry.wakeupOutcome ?? old.wakeupOutcome,
          responseId: entry.responseId || old.responseId,
          responseSessionId: entry.responseSessionId || old.responseSessionId,
          ...artifactState(entry.artifacts, old.artifacts),
          artifactError: entry.artifactError || old.artifactError,
          responseMetadata: latestResponseMetadata(entry.responseMetadata, old.responseMetadata),
          callPosition: entry.callPosition,
          historyIndex: entry.historyIndex, historyTurn: entry.historyTurn,
          // A response-metadata checkpoint carries identity and usage, not an
          // answer body. It may arrive after text_done but before the assistant
          // row is committed. Only an actual assistant history row replaces the
          // observed text, including an intentionally empty saved answer.
          text: entry.kind === "assistant" && snapshot.history[entry.historyIndex ?? -1]?.role !== "response_metadata"
            ? entry.text : old.text,
          // A committed row can reach a checkpoint before the consumer has
          // published its final text event. Keep that same live slot open until
          // the event arrives, or aggregated active chunks create a second row.
          streaming: entry.kind === "assistant"
            ? !!old.streaming && (preserveObserved && !finished(entry.responseMetadata?.status || "") ||
                !!snapshot.active_run && snapshot.active_run.id === old.runId && !finished(snapshot.active_run.status))
            : old.streaming,
          result: entry.result ?? old.result, queued: false });
    if (entry.kind === "tool" && entry.result !== undefined &&
        ["Requested", "Starting", "Running", "Receiving output", "Waiting for approval", "Awaiting execution result", "No result recorded", "Disconnected", "Interrupted", "Cancelled"].includes(old.state || ""))
      next[next.length - 1] = { ...next[next.length - 1], state: entry.state };
    used.add(old.id); after = Math.max(after, index + 1);
  }
  for (let i = after; i < previous.length; i++) keep(previous[i]);
  for (const entry of saved.filter((item) => item.kind === "task" || item.kind === "retained_tasks")) {
    const old = previous.find((item) => item.recorded && item.kind === entry.kind && item.taskId === entry.taskId &&
      (item.activation || 0) === (entry.activation || 0));
    next.push({ ...entry, id: old?.id || id() });
  }
  return next;
}

export function applySnapshot(current: LiveTranscript, snapshot: Snapshot, announceUpdates = current.history !== undefined,
  canonicalRuns: ReadonlySet<string> = new Set()): LiveTranscript {
  let entries = current.entries;
  const supplied = snapshot.active_run;
  const run = supplied && !finished(supplied.status) && (!supplied.session_id || supplied.session_id === snapshot.session_id)
    ? supplied : undefined;
  const runHistory = run && current.runHistory?.runId !== run.id ? { runId: run.id, history: snapshot.history } : current.runHistory;
  if (run?.events) {
    // A receipt has no message text: it can admit an existing optimistic row,
    // but cannot recreate that row while replaying an otherwise empty log.
    for (const record of run.events) if (record.event === "input_admitted" &&
        (!record.run_id || record.run_id === run.id) && (!record.root_session_id || record.root_session_id === snapshot.session_id))
      entries = appendEvent(entries, { ...record, run_id: record.run_id || run.id });
    // A timer updated in place belongs to the earlier scheduling turn. It
    // must not move this run's replay back ahead of intervening messages.
    const earlierTimer = (entry: Entry) => entry.kind === "wakeup" &&
      entry.scheduledRunId !== undefined && entry.scheduledRunId !== run.id;
    let replay: Entry[] = [];
    for (const record of run.events) {
      const event = { ...record, run_id: record.run_id || run.id, ...(record.event === "user_message" ? { saved: true } : {}) };
      if (record.event === "wakeup" && record.wakeup_id && entries.some(entry => earlierTimer(entry) &&
          entry.wakeupId === record.wakeup_id && entry.taskId === (record.session_id || ""))) {
        entries = appendEvent(entries, event);
      } else replay = appendEvent(replay, event);
    }
    for (const record of pendingApprovals(run)) replay = appendEvent(replay, record);
    // Replace the active run's replayable records, rather than append chunks again.
    // Map equivalent scopes back to stable local IDs for expanded disclosures.
    const claimed = new Set<string>();
    const replayIds = new Map<string, string>();
    const oldOwners = turnOwners(entries), replayOwners = turnOwners(replay);
    const positions = new Map<Entry, number>();
    replay = replay.map((entry, index) => {
      const owner = replayOwners.get(entry);
      const scoped = entries.find((item) => !claimed.has(item.id) && item.runId === entry.runId && item.taskId === entry.taskId &&
        item.activation === entry.activation && (item.followup || 0) === (entry.followup || 0) &&
        item.kind === entry.kind && !!item.unattributed === !!entry.unattributed && (entry.generationId && item.generationId
          ? entry.generationId === item.generationId && entry.toolIndex === item.toolIndex : item.callId === entry.callId) && !conflictingRows(entry, item) &&
        (!(entry.responseId || item.responseId) || entry.responseId === item.responseId) &&
        entry.wakeupId === item.wakeupId &&
        (!entry.responseMetadata || !item.responseMetadata || entry.responseMetadata.response_session_id === item.responseMetadata.response_session_id) &&
        (!entry.streaming || !!item.streaming || !!entry.responseId) &&
        (entry.kind !== "user" || sameTranscriptUser(entry, item)) &&
        (!owner || !oldOwners.has(item) || sameTurn(owner, oldOwners.get(item))));
      // A complete replay identifies every response slot within its own user
      // turn, including a row committed before that slot's final event arrived.
      // Truncated snapshots never enter this replay path.
      const identified = entry.kind === "tool_change" ? entries.find(item => !claimed.has(item.id) && compatible(entry, item)) : undefined;
      const old = identified || scoped || entries.find((item, i) => !claimed.has(item.id) && !item.runId && compatible(entry, item) &&
        (entry.kind === "user" ? sameTranscriptUser(entry, item)
          : !!owner && i > (positions.get(owner) ?? -1) &&
            !conflictingRows(entry, item) && sameTurn(owner, oldOwners.get(item))));
      if (old) { claimed.add(old.id); if (owner) positions.set(owner, entries.indexOf(old)); }
      const stableId = old?.id || (["live_caption", "tool_change"].includes(entry.kind) ? entry.id : `run:${run.id}:${index}`);
      replayIds.set(entry.id, stableId);
      return { ...entry, id: stableId,
        ...artifactState(entry.artifacts, old?.artifacts), artifactError: entry.artifactError || old?.artifactError,
        responseSessionId: entry.responseSessionId || old?.responseSessionId,
        responseMetadata: latestResponseMetadata(entry.responseMetadata, old?.responseMetadata),
        historyId: entry.historyId || old?.historyId, resultHistoryId: entry.resultHistoryId || old?.resultHistoryId,
        historyIndex: old?.historyIndex, historyTurn: old?.historyTurn,
      };
    });
    replay = replay.map(entry => entry.completionAfterId
      ? { ...entry, completionAfterId: replayIds.get(entry.completionAfterId) || entry.completionAfterId } : entry);
    const first = entries.findIndex(entry => !earlierTimer(entry) && (entry.runId === run.id || claimed.has(entry.id)));
    const before = first < 0 ? entries : entries.slice(0, first);
    const keep = (entry: Entry) => !claimed.has(entry.id) && (entry.runId !== run.id || earlierTimer(entry) ||
      entry.kind === "user" && entry.state === "Preparing" && !entry.historyId && !entry.ingressId);
    entries = [...before.filter(keep), ...replay, ...(first < 0 ? [] : entries.slice(first).filter(keep))];
  }
  // A first/explicit history load establishes a baseline, even if React renders
  // it after the selected session mounts. Only later snapshot additions announce
  // source activity; matching saved rows retain their existing activity counter.
  entries = reconcileHistory(entries, snapshot, announceUpdates, current.history, canonicalRuns);
  if (run) entries = appendEvent(entries, { event: "run_started", run_id: run.id,
    history_id: run.history_id, ingress_id: run.ingress_id, message_id: run.message_id,
  });
  if (current.activeRun && !run) entries = appendEvent(entries, {
    event: "run_finished", run_id: current.activeRun.id, status: snapshot.active_run?.status || "unknown",
  });
  if (run && !run.events) for (const record of pendingApprovals(run)) entries = appendEvent(entries, record);
  // The backend's `records` are compact, aggregated *active* chunks, rather than
  // a full event log. Replace only those streams, retaining observed tool/task
  // evidence, provisional approvals and earlier activations in this connection.
  for (const record of run?.records || []) {
    if (["response_metadata", "remote_artifacts"].includes(record.event)) {
      entries = appendEvent(entries, { ...record, run_id: record.run_id || run?.id });
      continue;
    }
    if (!run?.events && ["tool_call_progress", "tool_call", "tool_execution_started"].includes(record.event)) {
      entries = appendEvent(entries, { ...record, run_id: record.run_id || run?.id });
      continue;
    }
    if (record.event !== "text_chunk") continue;
    const event = { ...record, run_id: record.run_id || run?.id, event: "text_done", text: record.chunk };
    entries = appendEvent(entries, event);
    const responseId = typeof record.response_id === "string" ? record.response_id
      : record.extra && typeof record.extra === "object" && "response_id" in record.extra ? record.extra.response_id : undefined;
    const index = entries.findLastIndex((entry) => entry.kind === "assistant" && (!responseId || entry.responseId === responseId) && entry.runId === event.run_id &&
      (entry.taskId || "") === (record.session_id || "") && (entry.activation || 0) === (record.activation || 0) &&
      (entry.followup || 0) === (record.followup || 0));
    entries = entries.map((entry, i) => i === index ? { ...entry, streaming: true } : entry);
  }
  return { ...current, entries, history: snapshot.history, activeRun: run, runHistory };
}

export function applyFrame(current: LiveTranscript, frame: SessionFrame): LiveTranscript {
  if (current.position?.epoch === frame.epoch && (frame.cursor < current.position.cursor || (frame.type === "event" && frame.cursor === current.position.cursor))) return current;
  if (frame.type === "event" && current.position && current.position.epoch !== frame.epoch) return current;
  let next = current;
  if (frame.type === "snapshot") {
    // Socket snapshots are checkpointed against this ordered event cursor.
    // Every published caption was already committed, so an absent row was
    // cleared/compacted. Only unversioned HTTP reads need to keep newer speech.
    const captions = new Set(frame.snapshot.history.filter(row => ["live_caption", "agent_changed"].includes(row.role)).map(row => row.history_id));
    const eligible = new Set((current.completedRuns || []).filter(run => run.epoch === frame.epoch && run.cursor <= frame.cursor).map(run => run.runId));
    next = applySnapshot({ ...current, entries: current.entries.filter(entry =>
      !["live_caption", "agent_change"].includes(entry.kind) || captions.has(entry.historyId)) }, frame.snapshot, current.history !== undefined, eligible);
    next.completedRuns = current.completedRuns?.filter(run => !eligible.has(run.runId));
  }
  else {
    const event = frame.record;
    let activeRun = current.activeRun;
    let runHistory = current.runHistory;
    let completedRuns = current.completedRuns;
    if (event.event === "run_started" && typeof event.run_id === "string") {
      activeRun = { id: event.run_id, status: "running" };
      runHistory = current.history ? { runId: event.run_id, history: current.history } : undefined;
    }
    if (event.event === "approval" && !activeRun && typeof event.run_id === "string") activeRun = { id: event.run_id, status: "approval" };
    if (event.event === "run_finished" && event.run_id === activeRun?.id) {
      if (event.status === "completed" && typeof event.run_id === "string") completedRuns = [
        ...(completedRuns || []).filter(run => run.runId !== event.run_id), { runId: event.run_id, cursor: frame.cursor, epoch: frame.epoch },
      ].slice(-64);
      activeRun = undefined;
    }
    if (event.event === "approval" && activeRun) activeRun = { ...activeRun, pending_approvals: [...pendingApprovals(activeRun), event] };
    if (event.event === "approval_closed" && activeRun) activeRun = { ...activeRun, pending_approvals: pendingApprovals(activeRun).filter((item) => item.approval_id !== event.approval_id), events: undefined, approval: undefined };
    const scopedInput = event.event !== "input_admitted" ||
      ((!event.root_session_id || event.root_session_id === frame.session_id) && (!activeRun || event.run_id === activeRun.id));
    next = { ...current, activeRun, runHistory, completedRuns, entries: scopedInput ? appendEvent(current.entries, event) : current.entries };
  }
  return { ...next, position: { cursor: frame.cursor, epoch: frame.epoch } };
}

export class LiveSessions {
  private roots = new Map<string, LiveTranscript>();
  forget(id: string) { this.roots.delete(id); }
  get(id: string): LiveTranscript { return this.roots.get(id) || { entries: [] }; }
  set(id: string, state: LiveTranscript): LiveTranscript { this.roots.set(id, state); return state; }
  receive(frame: SessionFrame): LiveTranscript {
    return this.set(frame.session_id, applyFrame(this.get(frame.session_id), frame));
  }
  enqueue(message: QueuedMessage): LiveTranscript {
    const state = this.get(message.session_id);
    this.set(message.session_id, { ...state, entries: appendEvent(state.entries, {
      event: "user_message", text: message.prompt, message_id: message.message_id, queued: true,
    }) });
    return this.admission(message, "sending");
  }
  admission(message: QueuedMessage, admission: Entry["admission"]): LiveTranscript {
    const state = this.get(message.session_id);
    return this.set(message.session_id, { ...state, entries: state.entries.map((entry) =>
      entry.queued && !entry.historyId && !entry.ingressId && !entry.runId && entry.messageId === message.message_id
        ? { ...entry, admission } : entry) });
  }
  reject(message: QueuedMessage): LiveTranscript {
    const state = this.get(message.session_id);
    return this.set(message.session_id, { ...state, entries: state.entries.filter((entry) =>
      !(entry.queued && !entry.historyId && !entry.ingressId && entry.messageId === message.message_id)) });
  }
}
