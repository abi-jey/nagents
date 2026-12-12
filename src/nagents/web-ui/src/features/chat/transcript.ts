import { agentUpdates, savedWakeup } from "./backgroundUpdates.js";
import { preview, text } from "../../api/events.js";
import type { ActivityReply, ArtifactImageRef, MessagePart, Snapshot, WireEvent } from "../../types.js";
import type { ChannelMeta } from "./channelMessageData.js";
import type { LocalDelivery } from "./deliveries.js";
import { uploadedAttachments } from "./uploads.js";
import { channelMessage, sameUserMessage } from "./channelMessageData.js";
import { responseMetadata, sameResponse, type ResponseMetadata } from "./responseMetadata.js";
import { artifactImages, artifactParts, artifactState } from "./artifactImageData.js";
import { scheduleReceipt, type WakeupRow } from "./wakeupFlow.js";

export type LiveCaption = {
  sessionId: string;
  seq: number;
  speaker: "user" | "assistant";
  start: number;
  end: number;
  anchorHistoryId: string;
  fragmentIds?: string[];
};

export type CommandOutcome =
  | { kind: "exited"; exitCode: number }
  | { kind: "timed_out"; exitCode?: number };

function commandOutcome(value: unknown): CommandOutcome | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const result = value as Record<string, unknown>;
  const exitCode = Object.hasOwn(result, "exit_code") && typeof result.exit_code === "number" && Number.isSafeInteger(result.exit_code)
    ? result.exit_code : undefined;
  if (Object.hasOwn(result, "timed_out") && result.timed_out === true)
    return { kind: "timed_out", ...(exitCode === undefined ? {} : { exitCode }) };
  return exitCode === undefined ? undefined : { kind: "exited", exitCode };
}

export type ResponseReference = { responseId: string; sessionId: string };

function parentGeneration(responseId: unknown, responseSession: unknown, parentSession: string): ResponseReference | undefined {
  return parentSession && typeof responseId === "string" && responseId && responseSession === parentSession
    ? { responseId, sessionId: parentSession } : undefined;
}

export type Entry = {
  delegation?: import("./delegationFlow.js").DelegationPresentation;
  activationOmission?: { sessionId: string; count: number };
  completionAfterId?: string;
  completionGeneration?: ResponseReference;
  completedAt?: number;
  responseOwner?: ResponseReference;
  id: string;
  kind:
    | "user"
    | "assistant"
    | "tool"
    | "task"
    | "status"
    | "error"
    | "notification"
    | "wakeup"
    | "followup"
    | "context"
    | "delivery"
    | "live_caption"
    | "agent_change"
    | "tool_change"
    | "retained_tasks";
  delivery?: LocalDelivery;
  uploads?: Snapshot["history"][number]["uploads"];
  text: string;
  title?: string;
  callId?: string;
  generationId?: string;
  responseId?: string;
  responseSessionId?: string;
  responseMetadata?: ResponseMetadata;
  artifacts?: ArtifactImageRef[];
  artifactError?: string;
  toolIndex?: number;
  toolProgress?: "streaming" | "ready" | "abandoned";
  inputsTruncated?: boolean;
  unattributed?: boolean;
  streaming?: boolean;
  inputs?: string;
  result?: string;
  commandOutcome?: CommandOutcome;
  error?: string;
  state?: string;
  durationMs?: number;
  runId?: string;
  taskId?: string;
  taskName?: string;
  taskProfile?: string;
  taskProvider?: string;
  taskModel?: string;
  detailsTruncated?: boolean;
  parentTaskId?: string;
  originHistoryId?: string;
  activationHistoryId?: string;
  activationRunId?: string;
  activationCallId?: string;
  activationCallPosition?: number;
  depth?: number;
  followup?: number;
  activation?: number;
  trigger?: string;
  started?: boolean;
  approvalId?: string;
  approval?: string;
  remoteReview?: { agent: string; tool: string };
  provisional?: boolean;
  delegatedTaskId?: string;
  notificationId?: string;
  sourceTaskId?: string;
  sourceActivation?: number;
  sourceName?: string;
  cause?: string;
  wakeupId?: string;
  scheduledRunId?: string;
  dueAt?: string;
  firedAt?: string;
  firedAfterId?: string;
  wakeupOutcome?: WireEvent;
  wakeupRow?: WakeupRow;
  level?: string;
  compacting?: boolean;
  activity?: number;
  recorded?: boolean;
  recordedStatus?: string;
  messageId?: string;
  origin?: string;
  originId?: string;
  provenance?: string;
  channelContext?: boolean;
  channel?: ChannelMeta;
  parts?: MessagePart[];
  queued?: boolean;
  admission?: "sending" | "queued" | "unconfirmed";
  historyIndex?: number;
  historyId?: string;
  callPosition?: number;
  transcriptEventId?: string;
  abandoned?: boolean;
  resultHistoryId?: string;
  ingressId?: string;
  sourceVerified?: boolean;
  voice?: boolean;
  voiceSessionId?: string;
  agentName?: string;
  previousAgentName?: string;
  liveCaption?: LiveCaption;
  // Local saved-row boundary, not an inferred run/task or source identity.
  historyTurn?: number;
};

export function sameLiveCaption(left: Entry, right: Entry): boolean {
  return left.kind === "live_caption" && right.kind === "live_caption" &&
    !!left.liveCaption && !!right.liveCaption && !!left.historyId && left.historyId === right.historyId &&
    left.liveCaption.sessionId === right.liveCaption.sessionId && left.liveCaption.seq === right.liveCaption.seq;
}

function liveCaptionEntry(event: WireEvent): Entry | undefined {
  const { history_id, voice_session_id, caption_seq, speaker, start_ms, end_ms, anchor_history_id } = event;
  const content = event.text === undefined ? event.content : event.text;
  if (event.source !== "live_caption" || typeof history_id !== "string" || !/^live-caption:[1-9]\d*$/.test(history_id) ||
      typeof voice_session_id !== "string" || !voice_session_id ||
      typeof caption_seq !== "number" || !Number.isSafeInteger(caption_seq) || caption_seq < 1 ||
      (speaker !== "user" && speaker !== "assistant") || typeof content !== "string" || !content ||
      typeof start_ms !== "number" || !Number.isFinite(start_ms) || start_ms < 0 ||
      typeof end_ms !== "number" || !Number.isFinite(end_ms) || end_ms < start_ms ||
      typeof anchor_history_id !== "string") return undefined;
  return { id: history_id, kind: "live_caption", text: content, historyId: history_id,
    liveCaption: { sessionId: voice_session_id, seq: caption_seq, speaker, start: start_ms, end: end_ms, anchorHistoryId: anchor_history_id },
    ...(typeof event.history_index === "number" && Number.isSafeInteger(event.history_index) && event.history_index >= 0
      ? { historyIndex: event.history_index } : {}),
  };
}

// Presentation only: raw entries retain one identity per durable speech
// fragment so history refreshes and replay never consume model messages.
export function groupLiveCaptions(entries: readonly Entry[]): Entry[] {
  const grouped: Entry[] = [];
  let previous: LiveCaption | undefined;
  for (const entry of entries) {
    const caption = entry.liveCaption, last = grouped.at(-1), prior = last?.liveCaption;
    if (entry.kind === "live_caption" && caption && previous && last?.kind === "live_caption" && prior &&
        caption.sessionId === prior.sessionId && caption.speaker === prior.speaker && caption.seq > previous.seq &&
        caption.anchorHistoryId === prior.anchorHistoryId && caption.start >= previous.start && caption.start - previous.end < 1600 &&
        last.text.length + entry.text.length <= 2000) {
      grouped[grouped.length - 1] = { ...last, text: last.text + entry.text,
        liveCaption: { ...prior, end: Math.max(prior.end, caption.end), fragmentIds: [...(prior.fragmentIds || [last.id]), entry.id] } };
    } else grouped.push(entry.kind === "live_caption" && caption
      ? { ...entry, liveCaption: { ...caption, fragmentIds: [entry.id] } } : entry);
    previous = entry.kind === "live_caption" ? caption : undefined;
  }
  return grouped;
}

export function ingressIdentity(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? String(value) : "";
}

// Only well-formed backend parts become previewable attachments; anything else is
// dropped rather than rendered, so a forged event cannot inject markup or URLs.
export function messageParts(event: WireEvent): MessagePart[] | undefined {
  if (!Array.isArray(event.parts)) return undefined;
  const parts = event.parts.flatMap((part): MessagePart[] => {
    if (!part || typeof part !== "object" || Array.isArray(part)) return [];
    const value = part as Record<string, unknown>;
    if (value.type === "artifact_image") {
      try { return artifactImages([value]); } catch { return []; }
    }
    if (value.type === "text" && typeof value.text === "string") return [{ type: "text", text: value.text }];
    if (value.type === "image" && typeof value.media_type === "string" && typeof value.data_base64 === "string")
      return [{ type: "image", media_type: value.media_type, data_base64: value.data_base64 }];
    if (value.type === "document" && typeof value.media_type === "string" && typeof value.data_base64 === "string")
      return [{ type: "document", media_type: value.media_type, title: typeof value.title === "string" ? value.title : "", data_base64: value.data_base64 }];
    if (value.type === "audio" && typeof value.format === "string" && typeof value.data_base64 === "string")
      return [{ type: "audio", format: value.format, data_base64: value.data_base64 }];
    return [];
  });
  return parts.length ? parts : undefined;
}

export function sameTranscriptUser(left: Pick<Entry, "historyId" | "ingressId" | "messageId" | "originId" | "taskId">,
  right: Pick<Entry, "historyId" | "ingressId" | "messageId" | "originId" | "taskId">): boolean {
  if ((left.taskId || "") !== (right.taskId || "")) return false;
  if (left.historyId && right.historyId) return left.historyId === right.historyId;
  if (left.ingressId && right.ingressId) return left.ingressId === right.ingressId;
  return sameUserMessage(left, right);
}

export function appendEvent(entries: Entry[], event: WireEvent): Entry[] {
  // Provider events carry execution identity in extra; harness events use
  // top-level fields. Normalize only known identity fields, never payload data.
  if (event.extra && typeof event.extra === "object" && !Array.isArray(event.extra)) {
    const extra = event.extra as Record<string, unknown>;
    event = { ...event };
    for (const key of ["session_id", "activation", "followup", "generation_id", "response_id", "response_session_id", "index"])
      if (event[key] === undefined && extra[key] !== undefined) event[key] = extra[key];
  }
  if (event.event === "agent_changed") {
    const historyId = text(event, "history_id"), agent = text(event, "agent");
    if (!/^agent-change-[1-9]\d*$/.test(historyId) || !agent || text(event, "session_id")) return entries;
    if (entries.some(entry => entry.kind === "agent_change" && entry.historyId === historyId)) return entries;
    const marker: Entry = { id: historyId, kind: "agent_change", text: `Agent: ${agent}`, historyId, agentName: agent,
      previousAgentName: text(event, "previous_agent") || undefined,
      title: [text(event, "provider"), text(event, "model")].filter(Boolean).join(" · "),
      ...(event.saved === true ? { recorded: true } : {}),
      ...(typeof event.history_index === "number" ? { historyIndex: event.history_index } : {}),
    };
    if (event.saved !== true) {
      const anchor = text(event, "anchor_history_id");
      const position = entries.findLastIndex(entry => !!anchor && (entry.historyId === anchor || entry.resultHistoryId === anchor));
      if (anchor === "0") return [marker, ...entries];
      if (position >= 0) return [...entries.slice(0, position + 1), marker, ...entries.slice(position + 1)];
    }
    return [...entries, marker];
  }
  if (event.event === "live_caption") {
    const caption = liveCaptionEntry(event);
    if (!caption?.liveCaption) return entries;
    const source = caption.liveCaption;
    const index = entries.findIndex((entry) => entry.kind === "live_caption" &&
      (entry.historyId === caption.historyId || entry.liveCaption?.sessionId === source.sessionId && entry.liveCaption?.seq === source.seq));
    if (index < 0) return [...entries, { ...caption, ...(event.saved === true ? {} : {
      activity: entries.reduce((latest, entry) => Math.max(latest, entry.activity || 0), 0) + 1,
    }) }];
    const previous = entries[index];
    if (!sameLiveCaption(previous, caption)) return entries;
    if (previous.text === caption.text && JSON.stringify(previous.liveCaption) === JSON.stringify(caption.liveCaption)) return entries;
    return entries.map((entry, i) => i === index ? { ...entry, ...caption, id: entry.id } : entry);
  }
  const runId = text(event, "run_id");
  const taskId = text(event, "session_id");
  if (["task_started", "task_completed", "task_message"].includes(event.event) && !taskId) return entries;
  const activation =
    typeof event.activation === "number" ? event.activation : 0;
  const followup = typeof event.followup === "number" ? event.followup : 0;
  const historyId = text(event, "history_id") || undefined;
  const historyTurn = typeof event.history_turn === "number" ? event.history_turn : undefined;
  const scope = { runId, taskId, activation, followup,
    ...(historyTurn === undefined ? {} : { historyTurn, historyIndex: typeof event.history_index === "number" ? event.history_index : undefined }),
  };
  if (event.event === "tool_added") {
    if (!historyId) return entries;
    const index = entries.findIndex(entry => entry.kind === "tool_change" && entry.historyId === historyId && (entry.taskId || "") === taskId);
    const entry: Entry = { id: `tool-added:${taskId}:${historyId}`, kind: "tool_change", text: text(event, "text"),
      ...scope, historyId, recorded: event.saved === true };
    return index < 0 ? [...entries, entry] : entries.map((previous, i) => i === index ? { ...previous, ...entry, id: previous.id } : previous);
  }
  const actor = (entry: Entry) =>
    (entry.runId || "") === runId && (entry.taskId || "") === taskId &&
    (historyTurn === undefined || entry.historyTurn === historyTurn);
  const execution = (entry: Entry) =>
    actor(entry) &&
    (entry.activation || 0) === activation &&
    (entry.followup || 0) === followup;
  const generationId = text(event, "generation_id");
  const responseId = text(event, "response_id");
  const responseSessionId = text(event, "response_session_id");
  const toolIndex = typeof event.index === "number" && Number.isSafeInteger(event.index) && event.index >= 0 ? event.index : undefined;
  const sameProgress = (entry: Entry) => !!generationId && toolIndex !== undefined &&
    entry.generationId === generationId && entry.toolIndex === toolIndex && execution(entry);
  if (event.event === "error" || event.event === "task_completed") {
    entries = entries.map((entry) => {
      if (entry.kind !== "tool" || !execution(entry)) return entry;
      if (entry.toolProgress && entry.toolProgress !== "abandoned")
        return { ...entry, streaming: false, toolProgress: "abandoned", state: event.event === "error" ? "Interrupted" : "Not run" };
      if (event.event === "task_completed" && entry.result === undefined &&
        ["Requested", "Starting", "Running", "Receiving output", "Waiting for approval", "Awaiting execution result"].includes(entry.state || ""))
        return { ...entry, state: event.status === "cancelled" ? "Cancelled" : event.status === "failed" || event.error ? "Interrupted" : "No result recorded" };
      return entry;
    });
  }
  if (["transcript_anchor", "transcript_abandoned"].includes(event.event) && Array.isArray(event.calls)) {
    const calls = event.calls as { event_id: string; call_position: number }[];
    return entries.map((entry) => {
      const call = calls.find((call) => call.event_id === entry.transcriptEventId);
      if (!call || entry.runId !== runId || entry.taskId) return entry;
      return event.event === "transcript_abandoned" ? { ...entry, abandoned: true, state: "Cancelled" }
        : { ...entry, historyId, callPosition: call.call_position };
    });
  }
  if (event.event === "input_admitted") {
    const messageId = text(event, "message_id");
    if (!runId || !messageId || taskId || text(event, "channel")) return entries;
    const matches = entries.filter(entry => entry.kind === "user" && entry.queued && !entry.runId &&
      !entry.historyId && !entry.ingressId && sameTranscriptUser(entry, { messageId, taskId: "" }));
    return matches.length === 1 ? entries.map(entry => entry === matches[0]
      ? { ...entry, runId, queued: false, admission: undefined, state: "Preparing" } : entry) : entries;
  }
  if (event.event === "run_started") {
    const ingressId = ingressIdentity(event.ingress_id);
    const input = { historyId, ingressId, messageId: !text(event, "channel") ? text(event, "message_id") : "", taskId };
    const matches = entries.filter((entry) => entry.kind === "user" && sameTranscriptUser(entry, input));
    return matches.length === 1 ? entries.map((entry) => entry === matches[0] ? { ...entry, runId, queued: false, admission: undefined,
      // Initial admission announces the run before persisting the input. Keep
      // this optimistic row through checkpoints whose replay has no user yet.
      ...(entry.queued && !entry.historyId && !entry.ingressId ? { state: "Preparing" } : {}),
    } : entry) : entries;
  }
  function save(
    value: Omit<Entry, "id"> & { id?: string },
    index = -1,
    announce = false,
  ): Entry[] {
    let id = `entry-${entries.length}`;
    for (let suffix = entries.length; entries.some((item) => item.id === id); suffix++) id = `entry-${suffix + 1}`;
    const entry: Entry = {
      ...value,
      id: index < 0 ? id : entries[index].id,
    };
    if (
      index >= 0 &&
      Object.entries(entry).every(
        ([key, value]) => entries[index][key as keyof Entry] === value,
      )
    )
      return entries;
    if (announce)
      entry.activity =
        entries.reduce(
          (latest, item) => Math.max(latest, item.activity || 0),
          0,
        ) + 1;
    return index < 0
      ? [...entries, entry]
      : entries.map((previous, i) => (i === index ? entry : previous));
  }

  if (event.event === "response_metadata") {
    const metadata = responseMetadata(event);
    if (!metadata) return entries;
    const index = entries.findIndex(entry => entry.kind === "assistant" &&
      (!entry.responseSessionId || entry.responseSessionId === metadata.response_session_id) &&
      (entry.responseMetadata ? sameResponse(entry.responseMetadata, metadata)
        : entry.responseId === metadata.response_id && execution(entry) ||
          !entry.responseId && !!metadata.history_id && entry.historyId === metadata.history_id && (entry.taskId || "") === taskId));
    const previous = entries[index];
    if (previous?.responseMetadata && previous.responseMetadata.revision >= metadata.revision) return entries;
    return save({ ...previous, kind: "assistant", text: previous?.text || "", ...scope,
      responseId: metadata.response_id, responseMetadata: metadata,
      responseSessionId: metadata.response_session_id,
      historyId: metadata.history_id || previous?.historyId,
      streaming: ["thinking", "responding"].includes(metadata.status),
    }, index);
  }
  if (event.event === "remote_artifacts") {
    if (!responseId || !responseSessionId || !historyId || !/^[1-9]\d*$/.test(historyId)) return entries;
    const index = entries.findLastIndex(entry => entry.kind === "assistant" &&
      (!entry.responseId || entry.responseId === responseId) &&
      (!(entry.responseSessionId || entry.responseMetadata?.response_session_id) ||
        (entry.responseSessionId || entry.responseMetadata?.response_session_id) === responseSessionId) &&
      (entry.responseId === responseId && execution(entry) || entry.historyId === historyId && (entry.taskId || "") === taskId));
    const previous = entries[index];
    return save({ ...previous, kind: "assistant", text: previous?.text || "", ...scope,
      responseId, responseSessionId, historyId,
      ...artifactState(event.artifacts, previous?.artifacts), streaming: previous?.streaming ?? false }, index, true);
  }

  if (["run_finished", "client_disconnected", "done"].includes(event.event)) {
    const activity =
      entries.reduce(
        (latest, entry) => Math.max(latest, entry.activity || 0),
        0,
      ) + 1;
    return entries.map((entry) => {
      if ((entry.runId || "") !== runId) return entry;
      if (event.event === "done" && !execution(entry)) return entry;
      if (event.event === "done")
        return entry.streaming || entry.toolProgress === "ready" ? { ...entry, streaming: false,
          ...(entry.toolProgress && entry.toolProgress !== "abandoned" ? { toolProgress: "abandoned" as const, state: "Not run" } : {}) } : entry;
      const pending = [
        "Preparing",
        "Starting",
        "Requested",
        "Running",
        "Receiving output",
        "Waiting for approval",
        "Follow-up requested",
        "Awaiting execution result",
      ].includes(entry.state || "");
      const state = !pending
        ? entry.state
        : event.event === "client_disconnected"
          ? "Disconnected"
          : event.status === "cancelled"
            ? "Cancelled"
            : event.status === "failed"
              ? "Interrupted"
                : event.status === "completed" || event.status === "unknown"
                ? "No result recorded"
                : entry.state;
      const metadata = entry.responseMetadata;
      const responseStatus = metadata && ["thinking", "responding"].includes(metadata.status) && event.event === "run_finished" &&
        ["completed", "cancelled", "failed"].includes(text(event, "status"))
        ? text(event, "status") as ResponseMetadata["status"] : undefined;
      return entry.streaming || state !== entry.state || entry.queued || responseStatus
        ? {
            ...entry,
            streaming: false,
            ...(entry.toolProgress && entry.toolProgress !== "abandoned" ? { toolProgress: "abandoned" as const } : {}),
            queued: false,
            state,
            ...(responseStatus && metadata ? { responseMetadata: { ...metadata, status: responseStatus } } : {}),
            activity: state !== entry.state ? activity : entry.activity,
          }
        : entry;
    });
  }
  if (event.event === "user_message") {
    const uploads = uploadedAttachments(event.uploads) ? event.uploads : undefined;
    const messageId = text(event, "message_id");
    const ingressId = ingressIdentity(event.ingress_id) || undefined;
    // IDs establish message identity, not channel provenance. Only an explicit
    // backend verification flag permits the source annotation to supply a badge.
    const voice = event.voice_verified === true;
    const voiceSessionId = voice ? text(event, "voice_session_id") || undefined : undefined;
    const message = voice ? { text: text(event, "text") }
      : channelMessage(text(event, "text"), event.source_verified === true ? event.source : undefined, messageId);
    const sourceVerified = typeof event.source_verified === "boolean" ? event.source_verified : undefined;
    const index = entries.findIndex((entry) => entry.kind === "user" && sameTranscriptUser(entry, { ...message, historyId, ingressId, messageId, taskId }));
    if (index >= 0 && !entries[index].queued) {
      const previous = entries[index];
      return save({ ...previous, historyId: previous.historyId || historyId, ingressId: previous.ingressId || ingressId,
        state: undefined, admission: undefined,
        text: typeof event.text === "string" ? message.text : previous.text,
        sourceVerified, origin: message.origin, originId: message.originId,
        ...(voice || previous.voice ? { voice: voice || undefined } : {}),
        voiceSessionId,
        provenance: message.provenance, channelContext: message.channelContext,
        // A stable row keeps the same metadata object so identical replays stay value-equal.
         channel: previous.channel ?? message.channel, parts: previous.parts ?? messageParts(event), uploads: uploads ?? previous.uploads,
         ...(artifactParts(event.parts).length ? artifactState(artifactParts(event.parts), previous.artifacts) : {}),
        runId: previous.runId || runId }, index);
    }
    return save({ ...entries[index], kind: "user", ...message, ...scope, historyId, ingressId,
       sourceVerified, parts: messageParts(event), uploads, ...artifactState(artifactParts(event.parts)),
       ...(voice || entries[index]?.voice ? { voice: voice || undefined, voiceSessionId } : {}),
      messageId: messageId || entries[index]?.messageId,
      queued: event.queued === true }, index, !!message.origin && index < 0 && !event.saved);
  }
  if (event.event === "text_chunk" || event.event === "text_done") {
    const compaction = entries.findLast(
      (entry) => execution(entry) && entry.compacting !== undefined,
    );
    if (compaction?.compacting) return entries;
    const index = entries.findLastIndex(
      (entry) => entry.kind === "assistant" && (responseId
        ? entry.responseId === responseId && (!responseSessionId || !(entry.responseSessionId || entry.responseMetadata?.response_session_id) ||
          (entry.responseSessionId || entry.responseMetadata?.response_session_id) === responseSessionId) && (execution(entry) ||
          !!responseSessionId && entry.responseMetadata?.response_session_id === responseSessionId || !!historyId && entry.historyId === historyId)
        : entry.streaming && !entry.responseId && execution(entry)),
    );
    const previous = index >= 0 ? entries[index] : undefined;
    if (previous && responseId && event.event === "text_chunk" && previous.responseMetadata &&
      ["completed", "cancelled", "failed"].includes(previous.responseMetadata.status)) return entries;
    const imageParts = event.artifacts ?? (artifactParts(event.parts).length ? artifactParts(event.parts) : undefined);
    if (event.event === "text_done" && !text(event, "text") && !previous && imageParts === undefined) return entries;
    return save(
      {
        ...previous,
        kind: "assistant",
        ...scope,
        ...(responseId ? { responseId } : {}),
        ...(responseSessionId ? { responseSessionId } : {}),
        ...(imageParts !== undefined ? artifactState(imageParts, previous?.artifacts) : {}),
        historyId: historyId || previous?.historyId,
        text:
          event.event === "text_chunk"
            ? (previous?.text || "") + text(event, "chunk")
            : text(event, "text") || previous?.text || "",
        streaming: event.event === "text_chunk",
      },
      index,
    );
  }
  if (event.event === "tool_call_progress") {
    if (!generationId || toolIndex === undefined || !["streaming", "ready", "abandoned"].includes(text(event, "status"))) return entries;
    const index = entries.findLastIndex((entry) => entry.kind === "tool" && sameProgress(entry));
    const previous = entries[index];
    // A late preview cannot roll back a committed call, an abandoned attempt,
    // or a response that already finished validation.
    if (previous && (!previous.toolProgress || previous.toolProgress === "abandoned" ||
      previous.toolProgress === "ready" && event.status === "streaming")) return entries;
    const raw = text(event, "arguments_text");
    const inputs = Array.from(raw).slice(0, 16384).join("");
    const status = event.status as "streaming" | "ready" | "abandoned";
    return save({ ...previous, kind: "tool", text: "", ...scope, generationId, toolIndex,
      responseOwner: responseId && responseSessionId ? { responseId, sessionId: responseSessionId } : previous?.responseOwner,
      callId: text(event, "id") || previous?.callId,
      title: text(event, "name") || previous?.title,
      inputs, inputsTruncated: event.arguments_truncated === true || inputs.length < raw.length,
      toolProgress: status, streaming: status === "streaming", provisional: true,
      state: status === "abandoned" ? "Not run" : "Preparing",
    }, index);
  }
  if (
    ["tool_call", "tool_execution_started", "tool_output", "tool_result", "approval"].includes(
      event.event,
    )
  ) {
    const callId = text(event, "call_id") || text(event, "id");
    const sameSavedCall = (entry: Entry) => event.event === "tool_call" && !!historyId && !taskId && !entry.taskId &&
      !entry.runId && entry.callId === callId && entry.historyId === historyId &&
      (entry.callPosition === undefined || event.call_position === undefined || entry.callPosition === event.call_position);
    const matches = (entry: Entry) =>
        entry.kind === "tool" && !entry.unattributed &&
        (sameSavedCall(entry) || (generationId && toolIndex !== undefined ? sameProgress(entry) : entry.callId === callId && execution(entry))) &&
        (event.event !== "approval" || generationId || (entry.result === undefined && !entry.abandoned &&
          entry.toolProgress !== "abandoned" && !["Cancelled", "Interrupted", "Not run", "No result recorded", "Approval denied"].includes(entry.state || ""))) &&
        (event.event !== "tool_call" || sameSavedCall(entry) || sameProgress(entry) || (entry.provisional && (historyTurn === undefined || entry.result === undefined))) &&
        (event.event !== "tool_result" || historyTurn === undefined || entry.result === undefined ||
          (!!historyId && entry.resultHistoryId === historyId));
    // Old servers can omit invocation identity. Reused call IDs then cannot
    // distinguish late background output from a newer execution. Retain that
    // evidence neutrally instead of completing either possible call.
    if (!generationId && ["tool_output", "tool_result", "tool_execution_started"].includes(event.event) && entries.filter(matches).length > 1) {
      const index = entries.findLastIndex((entry) => entry.unattributed && entry.callId === callId && execution(entry));
      const previous = index >= 0 ? entries[index] : undefined;
      return save({ ...previous, kind: "tool", ...scope, callId, unattributed: true, provisional: true, streaming: false,
        title: text(event, "name") || text(event, "tool") || previous?.title || "Tool activity",
        state: event.event === "tool_result" ? "Unattributed result" : previous?.state || "Unattributed output",
        text: (previous?.text || "") + (event.event === "tool_output" ? text(event, "text") : ""),
        ...(event.event === "tool_result" ? { result: preview(event.error ? { result: event.result, error: event.error } : event.result) } : {}),
      }, index, true);
    }
    const index = entries.findLastIndex(matches);
    const previous = index >= 0 ? entries[index] : undefined;
    const entry: Omit<Entry, "id"> = {
      kind: "tool",
      text: "",
      ...previous,
      ...scope,
      responseOwner: responseId && responseSessionId ? { responseId, sessionId: responseSessionId } : previous?.responseOwner,
      ...(generationId && toolIndex !== undefined ? { generationId, toolIndex } : {}),
      callId,
      title: text(event, "name") || text(event, "tool") || previous?.title,
      taskName: text(event, "title") || previous?.taskName,
    };
    if (["tool_call", "approval"].includes(event.event) && previous?.toolProgress === "abandoned") return entries;
    if (event.event === "approval" && previous?.result !== undefined) return entries;
    if (event.event === "tool_call") {
      entry.historyId = historyId || previous?.historyId;
      entry.transcriptEventId = text(event, "transcript_event_id") || undefined;
      entry.callPosition = typeof event.call_position === "number" ? event.call_position : undefined;
      if (!previous?.approvalId || previous.inputs === undefined) entry.inputs = preview(event.arguments);
      entry.inputsTruncated = false;
      entry.generationId = generationId || previous?.generationId;
      entry.toolIndex = toolIndex ?? previous?.toolIndex;
      entry.toolProgress = undefined;
      entry.streaming = false;
      entry.provisional = false;
      entry.state = previous?.toolProgress ? "Requested" : previous?.state || "Requested";
    } else if (event.event === "tool_execution_started") {
      if (entry.result === undefined && !["Approval denied", "Waiting for approval", "Awaiting execution result", "Receiving output", "Running", "Cancelled", "Interrupted", "Not run"].includes(entry.state || "")) entry.state = "Starting";
      entry.started = true;
      entry.toolProgress = undefined;
      entry.streaming = false;
      entry.provisional = previous?.provisional ?? !previous;
    } else if (event.event === "approval") {
      // The executor's real request may arrive before queued previews or the
      // canonical call. Its exact generation/slot can already bind an empty-ID
      // preview; later progress must not reset its nonce, inputs or decision.
      if (event.arguments !== undefined) entry.inputs = preview(event.arguments);
      entry.toolProgress = undefined;
      entry.streaming = false;
      entry.inputsTruncated = false;
      entry.approvalId = text(event, "approval_id");
      if (entry.title === "to_agent" && event.arguments && typeof event.arguments === "object" && !Array.isArray(event.arguments)) {
        const args = event.arguments as Record<string, unknown>;
        const operation = args.remote_operation;
        if (operation && typeof operation === "object" && !Array.isArray(operation)) {
          const tool = (operation as Record<string, unknown>).tool;
          entry.remoteReview = { agent: typeof args.agent === "string" ? args.agent : "remote agent",
            tool: typeof tool === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(tool) ? tool : "operation" };
        }
      }
      if (entry.result === undefined && (!previous?.approval || previous.approvalId !== entry.approvalId)) {
        entry.state = "Waiting for approval";
        entry.approval = undefined;
      }
      entry.provisional = previous?.provisional ?? !previous;
    } else if (event.event === "tool_output") {
      entry.text += text(event, "text");
      if (entry.result === undefined && !["Approval denied", "Cancelled", "Interrupted", "Not run"].includes(entry.state || "")) entry.state = "Receiving output";
      entry.provisional = previous?.provisional ?? !previous;
    } else {
      entry.resultHistoryId = historyId || previous?.resultHistoryId;
      entry.historyId ||= historyId;
      // Preserve structured process evidence before formatting the result. A
      // saved string is not proof of an execution outcome and is never parsed.
      const outcome = event.saved ? undefined : commandOutcome(event.result);
      entry.commandOutcome = outcome && previous?.commandOutcome?.kind === outcome.kind && previous.commandOutcome.exitCode === outcome.exitCode
        ? previous.commandOutcome : outcome;
      entry.result = preview(event.result);
      entry.toolProgress = undefined;
      entry.streaming = false;
      entry.error = text(event, "error");
      entry.state = event.saved
        ? "Recorded result"
        : event.error
          ? "Error"
          : "Completed";
      entry.durationMs =
        typeof event.duration_ms === "number" ? event.duration_ms : undefined;
      entry.provisional = previous?.provisional ?? !previous;
      if (
        entry.title === "to_agent" &&
        event.result &&
        typeof event.result === "object" &&
        "session_id" in event.result &&
        typeof event.result.session_id === "string"
      )
        entry.delegatedTaskId = event.result.session_id;
    }
    return save(
      entry,
      index,
      event.event === "approval" || (event.event === "tool_result" && !event.saved),
    );
  }
  if (event.event === "approval_closed") {
    const index = entries.findLastIndex(
      (entry) =>
        entry.kind === "tool" &&
        (entry.runId || "") === runId &&
        !!entry.approvalId &&
        entry.approvalId === event.approval_id,
    );
    if (index < 0) return entries;
    const entry = entries[index];
    return save(
      {
        ...entry,
        state:
          entry.result !== undefined
            ? entry.state
            : (event.decision === "allow" || event.decision === "allow_tool")
              ? entry.remoteReview ? "Review approved" : "Awaiting execution result"
              : "Approval denied",
        approval:
          event.decision === "allow_tool"
            ? "Always allowed in workspace"
            : event.decision === "allow"
            ? "Allowed once"
            : event.expired
              ? "Expired; denied"
              : "Denied",
      },
      index,
      true,
    );
  }
  if (event.event === "task_message") {
    if (
      entries.some(
        (entry) =>
          entry.kind === "followup" &&
          actor(entry) &&
          entry.followup === followup,
      )
    )
      return entries;
    return save(
      {
        kind: "followup",
        ...scope,
        taskName: text(event, "title"),
        text: text(event, "prompt"),
        parentTaskId:
          typeof event.parent_session_id === "string"
            ? event.parent_session_id
            : undefined,
      },
      -1,
      true,
    );
  }
  if (["task_started", "task_completed"].includes(event.event)) {
    const index = entries.findLastIndex(
      (entry) => entry.kind === "task" && !entry.recorded && execution(entry),
    );
    const previous = index >= 0 ? entries[index] : undefined;
    const entry: Omit<Entry, "id"> = {
      kind: "task",
      text: "",
      ...scope,
      ...previous,
    };
    entry.title = text(event, "title") || taskId;
    if (typeof event.profile === "string") entry.taskProfile = event.profile;
    if (typeof event.provider === "string") entry.taskProvider = event.provider;
    if (typeof event.model === "string") entry.taskModel = event.model;
    if (typeof event.parent_session_id === "string")
      entry.parentTaskId = event.parent_session_id;
    if (typeof event.origin_history_id === "string" && event.origin_history_id)
      entry.originHistoryId = event.origin_history_id;
    if (typeof event.activation_history_id === "string") entry.activationHistoryId = event.activation_history_id;
    if (typeof event.activation_run_id === "string") entry.activationRunId = event.activation_run_id;
    if (typeof event.activation_call_id === "string") entry.activationCallId = event.activation_call_id;
    if (typeof event.activation_call_position === "number") entry.activationCallPosition = event.activation_call_position;
    if (typeof event.depth === "number") entry.depth = event.depth;
    if (typeof event.trigger === "string") entry.trigger = event.trigger;
    if (event.event === "task_completed") {
      if (!entry.completionAfterId) {
        entry.completionAfterId = entries.at(-1)?.id;
      }
      // Checkpoints may already contain a later parent revision when this
      // queued completion arrives. Only the host can identify the generation
      // active at the actual child completion; current UI state cannot.
      entry.completionGeneration ??= parentGeneration(event.parent_response_id, event.parent_response_session_id,
        text(event, "parent_session_id") || text(event, "root_session_id"));
      if (typeof event.completed_at === "number" && Number.isFinite(event.completed_at) && event.completed_at > 0)
        entry.completedAt = event.completed_at;
      entry.result = text(event, "result");
      entry.error = text(event, "error");
      if (event.artifacts !== undefined) Object.assign(entry, artifactState(event.artifacts, previous?.artifacts));
      entry.state =
        event.status === "cancelled"
          ? "Cancelled"
          : entry.error || event.status === "failed"
            ? "Error"
            : "Completed";
    } else {
      if (typeof event.prompt === "string") entry.inputs = event.prompt;
      if (event.event === "task_started") entry.started = true;
      if (
        entry.result === undefined &&
        ![
          "Cancelled",
          "Interrupted",
          "Disconnected",
          "No result recorded",
        ].includes(entry.state || "")
      ) {
        entry.state = entry.started ? "Running" : "Follow-up requested";
      }
    }
    return save(entry, index, true);
  }
  if (event.event === "task_notification") {
    const recipient = text(event, "recipient_session_id");
    const source = text(event, "source_session_id");
    const notificationId = text(event, "notification_id");
    if (
      notificationId &&
      entries.some(
        (entry) =>
          entry.kind === "notification" &&
          entry.notificationId === notificationId &&
          entry.taskId === recipient &&
          entry.sourceTaskId === source,
      )
    )
      return entries;
    return save(
      {
        kind: "notification",
        ...scope,
        taskId: recipient,
        notificationId,
        wakeupId: text(event, "wakeup_id") || undefined,
        sourceTaskId: source,
        sourceActivation: typeof event.source_activation === "number" && Number.isSafeInteger(event.source_activation) && event.source_activation >= 0 ? event.source_activation : undefined,
        sourceName: text(event, "source_title") || (source ? source : "Main"),
        taskName:
          text(event, "recipient_title") || (recipient ? recipient : "Main"),
        cause: text(event, "cause"),
        text: text(event, "text"),
        ...(event.artifacts !== undefined ? artifactState(event.artifacts) : {}),
        state: "Delivered",
      },
      -1,
      true,
    );
  }
  if (event.event === "wakeup") {
    const wakeupId = text(event, "wakeup_id");
    const index = entries.findLastIndex(
      (entry) =>
        entry.kind === "wakeup" && !!wakeupId && entry.wakeupId === wakeupId && entry.taskId === taskId,
    );
    const previous = index >= 0 ? entries[index] : undefined;
    const status = text(event, "status");
    if (previous && previous.state !== "Scheduled" && (status === "scheduled" || status === "fired"))
      return entries;
    const states: Record<string, string> = {
      scheduled: "Scheduled",
      fired: "Fired",
      cancelled: "Cancelled",
      failed: "Failed",
    };
    return save(
      {
        ...previous,
        kind: "wakeup",
        ...scope,
        runId: runId || previous?.runId || "",
        wakeupId,
        title: "Wake-up",
        text: text(event, "reason") || previous?.text || "",
        dueAt: text(event, "due_at") || previous?.dueAt,
        ...(status === "scheduled" ? { scheduledRunId: runId } : {}),
        ...(status === "fired" ? {
          firedAt: text(event, "occurred_at"),
          firedAfterId: previous ? entries.at(-1)?.id : undefined,
        } : {}),
        state: states[status] || "Unknown wake-up state",
      },
      index,
      true,
    );
  }
  if (event.event === "notice" && ["workspace_tool_allow", "channel_auto_reply"].includes(text(event, "policy"))) {
    const index = entries.findLastIndex((entry) => entry.kind === "tool" && !entry.unattributed && (generationId && toolIndex !== undefined
      ? sameProgress(entry) : execution(entry) && entry.callId === text(event, "call_id") && entry.title === text(event, "tool") &&
        entry.result === undefined && !entry.abandoned && entry.toolProgress !== "abandoned" &&
        !["Cancelled", "Interrupted", "Not run", "No result recorded", "Approval denied"].includes(entry.state || "")));
    const previous = index >= 0 ? entries[index] : undefined;
    if (previous?.toolProgress !== "abandoned" && text(event, "call_id") && text(event, "tool")) entries = save({
      kind: "tool", text: "", ...previous, ...scope,
      ...(generationId && toolIndex !== undefined ? { generationId, toolIndex } : {}),
      callId: text(event, "call_id"), title: text(event, "tool"),
      approval: event.policy === "workspace_tool_allow" ? "Always allowed in workspace" : "Allowed by channel policy",
      toolProgress: undefined, streaming: false,
      provisional: previous?.provisional ?? true,
      state: !previous || previous.toolProgress ? "Awaiting execution result" : previous.state,
    }, index);
    // Policy evidence belongs to its tool card, including on replay. Never
    // duplicate an automatic approval as a standalone chat notice.
    return entries;
  }
  if (
    [
      "notice",
      "error",
      "compaction_started",
      "compaction_done",
      "rate_limit",
    ].includes(event.event)
  ) {
    const messages: Record<string, string> = {
      compaction_started: "Compacting context",
      compaction_done: "Context compacted",
      rate_limit: "Provider rate limit; waiting for its retry",
    };
    return save(
      {
        kind: event.event === "error" ? "error" : "status",
        ...scope,
        ...(event.event === "error" && !event.recoverable && text(event, "wakeup_id")
          ? { wakeupId: text(event, "wakeup_id") } : {}),
        text:
          messages[event.event] ||
          text(event, event.event === "error" ? "message" : "text"),
        level: text(event, "level"),
        compacting:
          event.event === "compaction_started"
            ? true
            : event.event === "compaction_done"
              ? false
              : undefined,
      },
      -1,
      event.event === "error" || event.level === "warning",
    );
  }
  return entries;
}

export type TaskThread = {
  id: string;
  name: string;
  parentId?: string;
  issue: string;
  state: string;
  first: number;
  retained: boolean;
  items: TranscriptItem[];
};
export type TranscriptItem =
  | { kind: "entry"; entry: Entry }
  | { kind: "thread"; thread: TaskThread }
  | { kind: "retained"; id: string; items: TranscriptItem[] };

// Task identity survives runs; execution evidence remains scoped to its original run/activation.
export function groupTranscript(entries: Entry[], options: { inlineTasks?: boolean } = {}): TranscriptItem[] {
  const tasks = new Map<string, TaskThread>();
  const latest = new Map<string, Entry>();
  entries.forEach((entry, index) => {
    if (!entry.taskId) return;
    let task = tasks.get(entry.taskId);
    if (!task) {
      task = {
        id: entry.taskId,
        name: entry.taskName || entry.taskId,
        issue: "",
        state: "No execution recorded",
        first: index,
        retained: false,
        items: [],
      };
      tasks.set(task.id, task);
    }
    if (entry.taskName) task.name = entry.taskName;
    if (entry.parentTaskId !== undefined) task.parentId = entry.parentTaskId;
    if (entry.kind === "task") {
      if (entry.recorded) task.retained = true;
      if (entry.title) task.name = entry.title;
      const previous = latest.get(task.id);
      if (
        !previous ||
        (entry.activation || 0) > (previous.activation || 0) ||
        ((entry.activation || 0) === (previous.activation || 0) &&
          (entry.followup || 0) >= (previous.followup || 0))
      ) {
        latest.set(task.id, entry);
        task.state = entry.recorded
          ? `Recorded task state: ${entry.recordedStatus}`
          : entry.state || "No execution recorded";
      }
    }
  });
  if (options.inlineTasks) for (const task of tasks.values()) {
    task.retained = true;
    const origin = entries.find(entry => entry.taskId === task.id && entry.originHistoryId)?.originHistoryId;
    const anchor = origin ? entries.findLastIndex(entry => !entry.taskId && entry.historyId === origin) : -1;
    const observed = entries.findIndex(entry => entry.taskId === task.id && entry.kind === "task" && entry.started && !entry.recorded && (entry.activation || 0) === 0);
    // Keep an observed spawn at its original place through status changes and
    // later saved metadata. Cold history uses the exact saved root-row anchor;
    // an unrelated activation never supplies a creation position.
    if (anchor >= 0 || observed >= 0) { task.first = observed >= 0 ? observed : anchor + .5; task.retained = false; }
  }
  for (const task of tasks.values()) {
    const seen = new Set([task.id]);
    let parent = task.parentId;
    if (parent === undefined) task.issue = "Parent not recorded";
    while (parent) {
      if (seen.has(parent)) {
        task.issue = "Cyclic ancestry; relationship unresolved";
        break;
      }
      seen.add(parent);
      const ancestor = tasks.get(parent);
      if (!ancestor) {
        if (parent === task.parentId)
          task.issue = `Parent unavailable: ${parent}`;
        break;
      }
      parent = ancestor.parentId;
    }
  }
  // Propagate the first child's position so late parent metadata does not move a branch to the end.
  for (const task of tasks.values()) {
    let child = task;
    while (!child.issue && child.parentId) {
      const parent = tasks.get(child.parentId);
      if (!parent) break;
      parent.first = Math.min(parent.first, child.first);
      if (!options.inlineTasks) parent.retained ||= child.retained;
      child = parent;
    }
  }
  const root: TranscriptItem[] = [];
  const marker = entries.find((entry) => entry.kind === "retained_tasks");
  const retained: Extract<TranscriptItem, { kind: "retained" }> = {
    kind: "retained",
    id: marker?.id || "retained",
    items: [],
  };
  entries.forEach((entry) => {
    if (entry.kind === "retained_tasks") {
      root.push(retained);
      return;
    }
    (entry.taskId ? tasks.get(entry.taskId)!.items : root).push({
      kind: "entry",
      entry,
    });
  });
  for (const task of tasks.values()) {
    const parent =
      !task.issue && task.parentId ? tasks.get(task.parentId) : undefined;
    if (options.inlineTasks && !parent && task.retained) continue;
    (parent
      ? parent.items
      : task.retained && marker
        ? retained.items
        : root
    ).push({ kind: "thread", thread: task });
  }
  const positions = new Map(entries.map((entry, index) => [entry.id, index]));
  const position = (item: TranscriptItem) =>
    item.kind === "thread"
      ? item.thread.first
      : positions.get(item.kind === "retained" ? item.id : item.entry.id) || 0;
  root.sort((a, b) => position(a) - position(b));
  retained.items.sort((a, b) => position(a) - position(b));
  for (const task of tasks.values())
    task.items.sort((a, b) => position(a) - position(b));
  return root;
}

export function appendActivity(
  entries: Entry[],
  reply: ActivityReply,
): Entry[] {
  let next = entries;
  if (reply.truncated)
    next = appendEvent(next, {
      event: "notice",
      level: "warning",
      text: "Background activity gap: older events are unavailable. Execution and notification outcomes may be missing; no work was replayed.",
    });
  for (const event of reply.events) next = appendEvent(next, event);
  for (const wakeup of reply.pending_wakeups) {
    if (!next.some((entry) => entry.kind === "wakeup" && entry.wakeupId === wakeup.wakeup_id))
      next = appendEvent(next, {
        event: "wakeup",
        ...wakeup,
        status: "scheduled",
      });
  }
  return next;
}

export function fromHistory({
  history: messages,
  session_id,
  retained_tasks = [],
  retained_activations = [],
  retained_activations_omitted = 0,
  wakeup_outcomes = [],
  root_session_id = session_id,
}: Pick<Snapshot, "history" | "session_id" | "retained_tasks" | "retained_activations" | "retained_activations_omitted" | "wakeup_outcomes"> & { root_session_id?: string }): Entry[] {
  let entries: Entry[] = [];
  let historyTurn = -1;
  function deliver(delivery: LocalDelivery) {
    if (delivery.session_id !== session_id || entries.some((entry) => entry.delivery?.delivery_id === delivery.delivery_id)) return;
    entries.push({ id: `delivery:${delivery.delivery_id}`, kind: "delivery", text: delivery.text, delivery });
  }
  for (const [historyIndex, message] of messages.entries()) {
    const metadata = responseMetadata(message.response_metadata);
    if (message.role === "agent_changed") {
      entries = appendEvent(entries, { ...message, event: "agent_changed", history_index: historyIndex, saved: true });
      continue;
    }
    if (message.role === "live_caption") {
      entries = appendEvent(entries, { ...message, event: "live_caption", text: message.content, history_index: historyIndex, saved: true });
      continue;
    }
    if (message.role === "local_delivery") {
      for (const delivery of message.deliveries || []) deliver(delivery);
      continue;
    }
    if (message.role === "user" && message.name === "ngn_tools_added") {
      entries = appendEvent(entries, { event: "tool_added", text: message.content, history_id: message.history_id,
        history_index: historyIndex, history_turn: historyTurn, saved: true });
      continue;
    }
    if (message.role === "user") historyTurn = historyIndex;
    const identity = { history_id: message.history_id, history_index: historyIndex, history_turn: historyTurn };
    const responseIdentity = { ...identity,
      ...(["assistant", "response_metadata"].includes(message.role) && message.response_id
        ? { response_id: message.response_id, response_session_id: session_id } : {}),
      ...(metadata?.response_session_id === session_id ? { response_id: metadata.response_id,
        response_session_id: metadata.response_session_id, run_id: metadata.run_id || "" } : {}) };
    if (message.role === "tool") {
      entries = appendEvent(entries, {
        event: "tool_result",
        id: message.tool_call_id,
        name: message.name,
        result: message.content,
        saved: true,
        ...identity,
      });
      continue;
    }
    if (message.content || message.uploads?.length || artifactParts(message.parts).length) {
      const wake = message.wakeup;
      const context = message.role === "user" && !message.source_verified && !message.voice_verified &&
        (agentUpdates(message.content) || savedWakeup(message.content));
      if (context)
        entries.push({
          id: `entry-${entries.length}`,
          kind: "context",
          title: "Recorded background context",
          text: message.content,
          state: "Saved context",
          recorded: true,
          // Only the host's out-of-band annotation can associate saved context
          // with a firing. The envelope is just untrusted display content.
          ...(wake && message.history_id && savedWakeup(message.content) &&
            typeof wake.wakeup_id === "string" && wake.wakeup_id && typeof wake.run_id === "string" && wake.run_id &&
            typeof wake.due_at === "string" && typeof wake.fired_at === "string" && wake.fired_at
            ? { wakeupId: wake.wakeup_id, runId: wake.run_id, dueAt: wake.due_at, firedAt: wake.fired_at } : {}),
          ...artifactState(artifactParts(message.parts)),
          historyId: message.history_id, historyIndex, historyTurn,
        });
      else {
        const previousLength = entries.length;
        entries = appendEvent(entries, {
          event: message.role === "user" ? "user_message" : "text_done",
          text: message.content,
          message_id: message.message_id,
          ingress_id: message.ingress_id,
          source_verified: message.source_verified,
          voice_verified: message.role === "user" ? message.voice_verified : undefined,
          voice_session_id: message.role === "user" ? message.voice_session_id : undefined,
          source: message.role === "user" ? message.source : undefined,
          parts: message.parts,
          uploads: message.role === "user" ? message.uploads : undefined,
          saved: true,
          ...responseIdentity,
        });
        // Anonymous persisted rows have only a snapshot position. This fallback
        // never identifies an optimistic or replayed message by its text.
        const entry = entries.at(-1);
        if (entry?.kind === "user" && entries.length > previousLength && !entry.messageId && !entry.originId)
          entries[entries.length - 1] = { ...entry, historyIndex };
      }
    }
    if (metadata?.response_session_id === session_id && ["assistant", "response_metadata"].includes(message.role)) {
      entries = appendEvent(entries, { ...identity, ...metadata, event: "response_metadata", saved: true });
      entries = entries.map(entry => entry.responseId === metadata.response_id && entry.responseMetadata?.response_session_id === session_id
        ? { ...entry, historyId: message.history_id || entry.historyId, historyIndex, historyTurn } : entry);
    }
    for (const [position, call] of message.tool_calls.entries()) {
      entries = appendEvent(entries, {
        event: "tool_call",
        id: call.id,
        name: call.name,
        arguments: call.arguments,
        call_position: position,
        ...(metadata?.response_session_id === session_id ? { response_id: metadata.response_id, response_session_id: session_id } : {}),
        ...identity,
      });
      for (const delivery of message.deliveries || [])
        if (delivery.anchor_message_id === message.history_id && delivery.call_position === position) deliver(delivery);
    }
  }
  if (wakeup_outcomes.length) {
    const outcomes = new Map(wakeup_outcomes.filter(record => record.event === "wakeup" &&
      record.root_session_id === session_id && !record.session_id && ["failed", "cancelled"].includes(text(record, "status")))
      .map(record => [text(record, "wakeup_id"), record]));
    for (const entry of entries) {
      const id = entry.wakeupId || scheduleReceipt(entry, session_id)?.wakeup_id;
      if (id && outcomes.has(id)) entry.wakeupOutcome = outcomes.get(id);
    }
  }
  entries = entries.map((entry) =>
    entry.state === "Requested"
      ? { ...entry, state: "No result recorded" }
      : entry,
  );
  if (retained_activations_omitted > 0) entries.push({
    id: `activation-history-omitted:${session_id}`, kind: "status", title: "Earlier agent activity",
    activationOmission: { sessionId: session_id, count: retained_activations_omitted },
    text: `${retained_activations_omitted} activation records are not included in this view. Open an agent conversation to inspect its recorded messages.`,
    recorded: true,
  });
  // Each host activation record owns its original identity and settings. The
  // current registry only fills activations not present in that manifest.
  const activations = new Map(retained_activations.filter(task => task.root_session_id === root_session_id && task.session_id)
    .map(task => [`${task.session_id}:${task.activation}`, task]));
  for (const task of retained_tasks) if (task.root_session_id === root_session_id && task.session_id &&
      !activations.has(`${task.session_id}:${task.activation}`)) activations.set(`${task.session_id}:${task.activation}`, task);
  const retained = [...activations.values()];
  if (retained.length)
    entries.push({
      id: `entry-${entries.length}`,
      kind: "retained_tasks",
      text: "Retained tasks",
      recorded: true,
    });
  // Only the backend registry establishes task identity/state; saved message JSON never does.
  for (const task of retained) {
    const result =
      task.status === "completed" || task.result ? task.result : undefined;
    entries.push({
      id: `entry-${entries.length}`,
      kind: "task",
      title: task.title || task.session_id,
      text: "",
      taskId: task.session_id,
      taskProfile: task.profile,
      taskProvider: task.provider,
      taskModel: task.model,
      detailsTruncated: task.details_truncated,
      parentTaskId: task.parent_session_id,
      originHistoryId: task.origin_history_id,
      activationHistoryId: task.activation_history_id,
      activationRunId: task.activation_run_id,
      activationCallId: task.activation_call_id,
      activationCallPosition: task.activation_call_position,
      completionGeneration: parentGeneration(task.parent_response_id, task.parent_response_session_id, task.parent_session_id || task.root_session_id),
      completedAt: task.completed_at,
      depth: task.depth,
      activation: task.activation,
      followup: task.followups,
      trigger: task.trigger,
      inputs: task.prompt,
      result,
      ...artifactState(task.artifacts),
      error: task.error,
      state: result !== undefined ? "Recorded result" : "Recorded task state",
      recorded: true,
      recordedStatus: task.status,
    });
  }
  return entries;
}
