import { AGENT_UPDATES_PREFIX } from "./backgroundUpdates.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { defaultAppearance } from "../settings/appearance.js";
import { taskAgent, type TaskActivity, type TeamAgent } from "../team/model.js";
import type { RetainedTask, Snapshot, WireEvent } from "../../types.js";
import { Conversation } from "./Conversation.js";
import { DelegationFlow, delegationPreview } from "./delegationFlow.js";
import { appendEvent, fromHistory, type Entry } from "./transcript.js";
import { applySnapshot } from "./liveTranscript.js";

const runId = "root-run";
const prompt = "Check the session read and close paths.";

function agent(id: string, parentId = "", phase: TeamAgent["phase"] = "running"): TeamAgent {
  return {
    id, name: id === "child" ? "gentle willow" : "bright reed", profile: id === "child" ? "mini" : "verifier",
    parentId, prompt, phase, reason: "", provider: "", providerKind: "", model: "", startedAt: 1, updatedAt: 2,
    canMessage: true, messageReason: "",
  };
}

function options(agents: TeamAgent[], activity: TaskActivity[] = [], parentId = "") {
  return { agents, activity, parentId, inspect: (_id: string) => undefined };
}

function delegateCall(entries: Entry[], id = "delegate-call", taskId = ""): Entry[] {
  return appendEvent(entries, {
    event: "tool_call", run_id: runId, ...(taskId ? { session_id: taskId } : {}), id, name: "to_agent",
    arguments: { agent: "mini", prompt },
  });
}

function delegateResult(entries: Entry[], taskId = "child", id = "delegate-call", parentTaskId = ""): Entry[] {
  return appendEvent(entries, {
    event: "tool_result", run_id: runId, ...(parentTaskId ? { session_id: parentTaskId } : {}), id, name: "to_agent",
    result: { session_id: taskId, status: "running" },
  });
}

function taskStarted(entries: Entry[], taskId = "child", parentTaskId = ""): Entry[] {
  return appendEvent(entries, {
    event: "task_started", run_id: runId, session_id: taskId, parent_session_id: parentTaskId,
    activation: 0, title: taskId === "child" ? "gentle willow" : "bright reed", prompt,
  });
}

function taskCompleted(entries: Entry[], taskId = "child", parentTaskId = ""): Entry[] {
  return appendEvent(entries, {
    event: "task_completed", run_id: runId, session_id: taskId, parent_session_id: parentTaskId,
    activation: 0, title: taskId === "child" ? "gentle willow" : "bright reed",
    status: "completed", result: "The focused checks passed.",
  });
}

function activity(taskId: string, sequence: number, payload: TaskActivity["payload"], activation = 0): TaskActivity {
  return { event: "task_activity", root_session_id: "root", parent_session_id: "", session_id: taskId, activation, sequence, timestamp: sequence, payload };
}

function delegationRows(entries: Entry[]): Entry[] {
  return entries.filter(entry => entry.delegation !== undefined);
}

function savedContext(taskId: string): Entry {
  const payload = { sessions: [{ session_id: taskId, status: "completed", result: "Done" }], human_messages: [] };
  return { id: "saved-context", kind: "context", text: AGENT_UPDATES_PREFIX + JSON.stringify(payload) };
}

function browserFixture() {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: (callback: FrameRequestCallback) => dom.window.setTimeout(() => callback(0), 0),
    cancelAnimationFrame: (handle: number) => dom.window.clearTimeout(handle),
  });
  Object.assign(dom.window.HTMLElement.prototype, {
    attachEvent(this: HTMLElement, type: string, listener: EventListener) {
      this.addEventListener(type.replace(/^on/, ""), listener);
    },
    detachEvent(this: HTMLElement, type: string, listener: EventListener) {
      this.removeEventListener(type.replace(/^on/, ""), listener);
    },
  });
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const render = (entries: Entry[], agents: TeamAgent[] = [agent("child")], activity: TaskActivity[] = []) => act(async () => root.render(createElement(Conversation, {
    entries, sessionId: "root", demo: false, canSubmit: false, submit() {}, appearance: defaultAppearance,
    delegation: options(agents, activity),
  })));
  return {
    container,
    render,
    async close() {
      await act(async () => root.unmount());
      dom.window.close();
      for (const key of ["window", "document", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT", "requestAnimationFrame", "cancelAnimationFrame"] as const) {
        if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

function historyTask(id: string, name: string, profile: string, result: string): RetainedTask {
  return {
    session_id: id, title: name, status: "completed", result, error: "", root_session_id: "root", prompt: `Work for ${name}`,
     parent_session_id: "",  depth: 1,
    profile, mode: "build", followups: 0, activation: 0, trigger: "delegation",
  };
}

function savedDelegationHistory(): Snapshot["history"] {
  return [
    { role: "user", content: "Check two things.", name: "", tool_call_id: "", tool_calls: [] },
    { role: "assistant", content: "I will delegate both checks.", name: "", tool_call_id: "", tool_calls: [
      { id: "call-willow", name: "to_agent", arguments: { agent: "mini", prompt: "Check the session reader." } },
      { id: "call-reed", name: "to_agent", arguments: { agent: "verifier", prompt: "Check the session writer." } },
    ] },
    { role: "tool", content: JSON.stringify({ session_id: "task-willow", status: "running" }),
      name: "to_agent", tool_call_id: "call-willow", tool_calls: [] },
    { role: "tool", content: JSON.stringify({ session_id: "task-reed", status: "running" }),
      name: "to_agent", tool_call_id: "call-reed", tool_calls: [] },
  ];
}

test("a streamed status transfers its open inspection and keyboard focus to the verified delegation", async () => {
  const ui = browserFixture();
  let entries = delegateResult(delegateCall([]));
  entries = appendEvent(entries, {
    event: "tool_call_progress", run_id: runId, generation_id: "status-generation", index: 0,
    id: "status", name: "agent_status", status: "streaming", arguments_text: '{"session_id":',
  });
  const key = entries.at(-1)!.id;
  try {
    await ui.render(entries);
    const article = ui.container.querySelector<HTMLElement>(`[data-record-key="${key}"]`)!;
    assert.ok(article);
    const parent = article.parentElement!;
    const group = [...ui.container.querySelectorAll<HTMLDetailsElement>("details.chat-activity-group")]
      .find(header => header.dataset.recordKey === parent.dataset.activityGroup)!;
    await act(async () => { group.open = true; group.dispatchEvent(new ui.container.ownerDocument.defaultView!.Event("toggle")); });
    const details = article.querySelector<HTMLDetailsElement>("details.execution-record")!;
    await act(async () => { details.open = true; details.dispatchEvent(new ui.container.ownerDocument.defaultView!.Event("toggle")); });
    const summary = details.querySelector("summary")!;
    summary.focus();
    entries = appendEvent(entries, {
      event: "tool_call", run_id: runId, generation_id: "status-generation", index: 0,
      id: "status", name: "agent_status", arguments: { session_id: "child" },
    });
    entries = appendEvent(entries, {
      event: "tool_result", run_id: runId, id: "status", name: "agent_status", result: { session_id: "child", status: "running" },
    });
    entries = taskStarted(entries);
    await ui.render(entries);
    assert.equal(ui.container.querySelector(`[data-record-key="${key}"]`), null);
    assert.equal(ui.container.querySelector(".chat-activity-group"), null);
    const moved = ui.container.querySelector<HTMLElement>(`.delegation-evidence[open] [data-evidence-id="${key}"]`)!;
    assert.ok(moved);
    assert.equal(moved.closest<HTMLElement>(".delegation-details")?.hidden, false);
    assert.equal(ui.container.ownerDocument.activeElement, moved);
    assert.match(moved.textContent || "", /Status check/);
    await ui.render(entries);
    assert.equal(ui.container.ownerDocument.activeElement, moved);
    assert.ok(moved.closest(".delegation-evidence[open]"));
  } finally { await ui.close(); }
});

test("saved single-child status checks join the same retained result as live checks", () => {
  const task = historyTask("task-willow", "gentle willow", "mini", "Verified result");
  const entries = fromHistory({ session_id: "root", retained_tasks: [task], history: [
    ...savedDelegationHistory(),
    { role: "assistant", content: "", name: "", tool_call_id: "", tool_calls: [
      { id: "poll", name: "agent_status", arguments: { session_id: task.session_id } },
    ] },
    { role: "tool", content: JSON.stringify({ session_id: task.session_id, status: "completed", result: "Poll text" }),
      name: "agent_status", tool_call_id: "poll", tool_calls: [] },
  ] });
  const rows = new DelegationFlow().project(entries, options([taskAgent(task)]));
  assert.equal(rows.some(row => row.callId === "poll"), false);
  const results = rows.filter(row => row.delegation?.kind === "result");
  assert.deepEqual(results.map(row => row.text), ["Verified result"]);
  assert.equal(results[0].delegation?.sources.filter(source => source.callId === "poll").length, 1);
});

test("cold history joins string delegate acknowledgements to completed retained tasks without synthetic notices", () => {
  const tasks = [
    historyTask("task-willow", "gentle willow", "mini", "The session reader passed."),
    historyTask("task-reed", "bright reed", "verifier", "The session writer passed."),
  ];
  const entries = fromHistory({ session_id: "root", history: savedDelegationHistory(), retained_tasks: tasks });
  const projected = new DelegationFlow().project(entries, options(tasks.map(taskAgent)));
  const rows = delegationRows(projected);
  const starts = rows.filter(entry => entry.delegation?.kind === "start");
  const results = rows.filter(entry => entry.delegation?.kind === "result");
  assert.equal(rows.length, 4);
  assert.equal(starts.length, 2);
  assert.equal(results.length, 2);
  assert.deepEqual(results.map(entry => [entry.delegation?.name, entry.delegation?.profile, entry.delegation?.text]), [
    ["gentle willow", "mini", "The session reader passed."],
    ["bright reed", "verifier", "The session writer passed."],
  ]);
  assert.equal(projected.some(entry => entry.kind === "notification"), false);
  assert.equal(projected.some(entry => entry.kind === "context"), false);
});

test("a cold retained-task update enriches the existing delegate-call article", async () => {
  const ui = browserFixture();
  const history = savedDelegationHistory().slice(0, 3);
  const cold = fromHistory({ session_id: "root", history, retained_tasks: [] });
  const coldCall = cold.find(entry => entry.kind === "tool" && entry.title === "to_agent")!;
  const retained = historyTask("task-willow", "gentle willow", "mini", "The session reader passed.");
  try {
    await ui.render(cold, []);
    const article = ui.container.querySelector<HTMLElement>(`article[data-record-key="${coldCall.id}"]`);
    assert.ok(article, "the saved delegate call is visible before retained task data is loaded");

    const restored = fromHistory({ session_id: "root", history, retained_tasks: [retained] });
    await ui.render(restored, [taskAgent(retained)]);
    assert.equal(ui.container.querySelector(`article[data-record-key="${coldCall.id}"]`), article);
    assert.equal(article.querySelector(".delegation-activity")?.getAttribute("data-phase"), "done");
    assert.equal(article.querySelector(".delegation-tail")?.textContent, "Check the session reader.");
    const result = ui.container.querySelectorAll('[data-event="result"][data-task-id="task-willow"] .delegation-tail');
    assert.equal(result.length, 1);
    assert.equal(result[0].textContent, "The session reader passed.");
    assert.match(article.textContent || "", /gentle willow/);
  } finally { await ui.close(); }
});

test("the known delegate call owns one stable start row before acknowledgement and after lifecycle evidence arrives", () => {
  const flow = new DelegationFlow();
  let entries: Entry[] = [{ id: "request", kind: "user", text: "Check the session paths." }];
  entries = delegateCall(entries);
  const callId = entries[1].id;
  let projected = flow.project(entries, options([agent("child")]));
  let rows = delegationRows(projected);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, callId);
  assert.equal(rows[0].delegation?.kind, "start");
  assert.equal(rows[0].delegation?.taskId, "");

  entries = delegateResult(entries);
  entries = taskStarted(entries);
  projected = flow.project(entries, options([agent("child")]));
  rows = delegationRows(projected);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, callId);
  assert.equal(rows[0].delegation?.taskId, "child");
  assert.equal(rows[0].delegation?.name, "gentle willow");
  assert.equal(rows[0].delegation?.profile, "mini");
  assert.equal(rows[0].delegation?.sources.length, 2);
});

test("direct-child reasoning, tool arguments, and output update one line without adopting nested activity", () => {
  let entries = delegateCall([]);
  entries = delegateResult(entries);
  entries = taskStarted(entries);
  const callId = entries[0].id;
  const flow = new DelegationFlow();

  const reasoning = [activity("child", 1, { type: "text_done", text: "Tracing the session read path." })];
  let row = delegationRows(flow.project(entries, options([agent("child"), agent("nested", "child")], reasoning)))[0];
  assert.equal(row.id, callId);
  assert.equal(delegationPreview(row.delegation!).text, "Tracing the session read path.");

  const tool = [...reasoning, activity("child", 2, {
    type: "tool_call", id: "read-call", name: "read_file", arguments: { path: "src/session.py" },
  })];
  row = delegationRows(flow.project(entries, options([agent("child"), agent("nested", "child")], tool)))[0];
  assert.equal(delegationPreview(row.delegation!).tool, "read_file");
  assert.ok(delegationPreview(row.delegation!).text.includes("src/session.py"));

  const output = [...tool,
    activity("child", 3, { type: "tool_result", id: "read-call", name: "read_file", result: "Read completed." }),
    activity("child", 4, { type: "text_done", text: "The read finishes before connection closure." }),
    activity("nested", 1, { type: "text_done", text: "Nested verifier private activity." }),
  ];
  row = delegationRows(flow.project(entries, options([agent("child"), agent("nested", "child")], output)))[0];
  assert.equal(delegationPreview(row.delegation!).text, "The read finishes before connection closure.");
  assert.doesNotMatch(delegationPreview(row.delegation!).text, /Nested verifier/);
});

test("completion is appended at task_completed after intervening main and user messages", () => {
  const flow = new DelegationFlow();
  let entries = delegateCall([]);
  entries = delegateResult(entries);
  entries = taskStarted(entries);
  entries = appendEvent(entries, { event: "user_message", run_id: runId, history_id: "h2", message_id: "u2", text: "Any progress?" });
  entries = appendEvent(entries, { event: "text_done", run_id: runId, text: "The child is checking the read path." });
  const answerId = entries.at(-1)!.id;
  entries = appendEvent(entries, { event: "user_message", run_id: runId, history_id: "h3", message_id: "u3", text: "Thanks, continue." });
  const followUpId = entries.at(-1)!.id;
  entries = taskCompleted(entries);

  const projected = flow.project(entries, options([agent("child", "", "done")]));
  const rows = delegationRows(projected);
  assert.deepEqual(rows.map(entry => entry.delegation?.kind), ["start", "result"]);
  assert.ok(projected.findIndex(entry => entry.id === rows[1].id) > projected.findIndex(entry => entry.id === answerId));
  assert.ok(projected.findIndex(entry => entry.id === rows[1].id) > projected.findIndex(entry => entry.id === followUpId));
  assert.equal(rows[1].delegation?.text, "The focused checks passed.");
});

test("completion anchor survives an active checkpoint that rebinds the main acknowledgement ID", () => {
  const events: WireEvent[] = [
    { event: "user_message", run_id: runId, history_id: "h1", message_id: "u1", text: "Check the child result." },
    { event: "tool_call", run_id: runId, id: "delegate-call", name: "to_agent", arguments: { agent: "mini", prompt } },
    { event: "tool_result", run_id: runId, id: "delegate-call", name: "to_agent",
      result: { session_id: "child", status: "running" } },
    { event: "task_started", run_id: runId, session_id: "child", parent_session_id: "", activation: 0,
      title: "gentle willow", prompt },
    { event: "user_message", run_id: runId, history_id: "h2", message_id: "u2", text: "Still checking?" },
    { event: "text_done", run_id: runId, response_id: "main-ack", text: "I am waiting for the check." },
    { event: "task_completed", run_id: runId, session_id: "child", parent_session_id: "", activation: 0,
      title: "gentle willow", status: "completed", result: "The focused checks passed." },
  ];
  let preexisting: Entry[] = [];
  for (const event of events.slice(0, -1)) preexisting = appendEvent(preexisting, event);
  const mainAcknowledgement = preexisting.find(entry => entry.kind === "assistant" && entry.responseId === "main-ack")!;
  const checkpointed = applySnapshot({ entries: preexisting }, {
    session_id: "root", history: [], retained_tasks: [], sessions: [],
    active_run: { id: runId, status: "running", events },
  });
  const lifecycle = checkpointed.entries.find(entry => entry.kind === "task" && entry.taskId === "child")!;
  assert.equal(lifecycle.completionAfterId, mainAcknowledgement.id,
    "completion anchor must be rebound to the stable local main-ack ID, not a replay-local ID");

  const withFinalAnswer = appendEvent(checkpointed.entries, {
    event: "text_done", run_id: runId, response_id: "main-final", text: "The final answer after the check is ready.",
  });
  const finalAnswer = withFinalAnswer.find(entry => entry.kind === "assistant" && entry.responseId === "main-final")!;
  const projected = new DelegationFlow().project(withFinalAnswer, options([agent("child", "", "done")]));
  const result = delegationRows(projected).find(entry => entry.delegation?.kind === "result")!;
  assert.ok(projected.findIndex(entry => entry.id === result.id) > projected.findIndex(entry => entry.id === mainAcknowledgement.id));
  assert.ok(projected.findIndex(entry => entry.id === result.id) < projected.findIndex(entry => entry.id === finalAnswer.id));
});

test("a cached terminal result follows its canonical anchor after a later checkpoint", () => {
  const flow = new DelegationFlow();
  let entries = delegateCall([]);
  entries = delegateResult(entries);
  entries = taskStarted(entries);
  entries = appendEvent(entries, { event: "text_done", run_id: runId, response_id: "main-ack", text: "I am waiting." });
  const mainAcknowledgement = entries.at(-1)!;
  entries = taskCompleted(entries);
  entries = entries.map(entry => entry.kind === "task" ? { ...entry, completionAfterId: "stale-replay-main-ack" } : entry);

  const firstProjection = flow.project(entries, options([agent("child", "", "done")]));
  assert.equal(delegationRows(firstProjection).find(entry => entry.delegation?.kind === "result")?.id, "delegation-result:child:0");

  entries = entries.map(entry => entry.kind === "task" ? { ...entry, completionAfterId: mainAcknowledgement.id } : entry);
  entries = appendEvent(entries, {
    event: "text_done", run_id: runId, response_id: "main-final", text: "The later final response.",
  });
  const finalAnswer = entries.find(entry => entry.kind === "assistant" && entry.responseId === "main-final")!;
  const secondProjection = flow.project(entries, options([agent("child", "", "done")]));
  const result = delegationRows(secondProjection).find(entry => entry.delegation?.kind === "result")!;
  assert.ok(secondProjection.findIndex(entry => entry.id === result.id) > secondProjection.findIndex(entry => entry.id === mainAcknowledgement.id));
  assert.ok(secondProjection.findIndex(entry => entry.id === result.id) < secondProjection.findIndex(entry => entry.id === finalAnswer.id));
});

test("initial completion context and delivery fold into two stable delegation rows", () => {
  const flow = new DelegationFlow();
  let entries = delegateCall([]);
  entries = delegateResult(entries);
  entries = taskStarted(entries);
  entries = taskCompleted(entries);
  entries.push(savedContext("child"));
  entries = appendEvent(entries, {
    event: "task_notification", run_id: runId, notification_id: "completion-notice", source_session_id: "child", source_activation: 0,
    recipient_session_id: "", cause: "completion", text: "The focused checks passed.",
  });
  assert.equal(entries.length, 4);

  const projected = flow.project(entries, options([agent("child", "", "done")]));
  const rows = delegationRows(projected);
  assert.equal(projected.length, 2);
  assert.deepEqual(rows.map(entry => entry.delegation?.kind), ["start", "result"]);
  assert.deepEqual(rows.map(entry => delegationPreview(entry.delegation!).text), [prompt, "The focused checks passed."]);
  assert.equal(rows[0].delegation?.sources.length, 4);

  entries = taskCompleted(entries);
  entries = appendEvent(entries, {
    event: "task_notification", run_id: runId, notification_id: "completion-notice", source_session_id: "child", source_activation: 0,
    recipient_session_id: "", cause: "completion", text: "The focused checks passed.",
  });
  const replayed = flow.project(entries, options([agent("child", "", "done")]));
  assert.deepEqual(delegationRows(replayed).map(entry => entry.id), rows.map(entry => entry.id));
  assert.equal(replayed.length, 2);
});

test("nested work stays out of the root chat and appears in the selected parent's conversation", () => {
  const agents = [agent("child"), agent("nested", "child")];
  let entries = delegateCall([]);
  entries = delegateResult(entries, "child");
  entries = taskStarted(entries, "child");
  entries = delegateCall(entries, "nested-delegate", "child");
  entries = delegateResult(entries, "nested", "nested-delegate", "child");
  entries = taskStarted(entries, "nested", "child");
  const nestedActivity = [activity("nested", 1, { type: "text_done", text: "Nested verifier result." })];
  const root = new DelegationFlow().project(entries, options(agents, nestedActivity));
  assert.deepEqual(delegationRows(root).map(entry => entry.delegation?.taskId), ["child"]);
  assert.doesNotMatch(JSON.stringify(root), /Nested verifier result/);

  const childConversation = entries.filter(entry => entry.taskId === "child" || entry.taskId === "nested");
  const child = new DelegationFlow().project(childConversation, options(agents, nestedActivity, "child"));
  const childRows = delegationRows(child);
  assert.deepEqual(childRows.map(entry => entry.delegation?.taskId), ["nested"]);
  assert.equal(delegationPreview(childRows[0].delegation!).text, "Nested verifier result.");
});

test("genuine later wake-up and information notifications remain after the completion", () => {
  const flow = new DelegationFlow();
  let entries = delegateCall([]);
  entries = delegateResult(entries);
  entries = taskStarted(entries);
  entries = taskCompleted(entries);
  entries = appendEvent(entries, {
    event: "task_notification", run_id: runId, notification_id: "wake-notice", source_session_id: "child",
    recipient_session_id: "", cause: "wakeup", text: "A scheduled check woke up.",
  });
  entries = appendEvent(entries, {
    event: "task_notification", run_id: runId, notification_id: "info-notice", source_session_id: "child",
    recipient_session_id: "", cause: "additional_information", text: "The follow-up found no issues.",
  });

  const projected = flow.project(entries, options([agent("child", "", "done")]));
  assert.deepEqual(projected.filter(entry => entry.kind === "notification").map(entry => [entry.cause, entry.text]), [
    ["wakeup", "A scheduled check woke up."],
    ["additional_information", "The follow-up found no issues."],
  ]);
  assert.deepEqual(delegationRows(projected).map(entry => entry.delegation?.kind), ["start", "result"]);
});

test("errors and pending approvals remain visible while delegate calls are projected", () => {
  let entries = delegateCall([]);
  entries = appendEvent(entries, {
    event: "approval", run_id: runId, call_id: "delegate-call", tool: "to_agent", approval_id: "approval-1",
    arguments: { agent: "mini", prompt },
  });
  entries = appendEvent(entries, { event: "error", run_id: runId, message: "The parent run also encountered an error." });
  const projected = new DelegationFlow().project(entries, options([agent("child")]));
  const row = delegationRows(projected)[0];
  assert.equal(row.approvalId, "approval-1");
  assert.equal(row.state, "Waiting for approval");
  assert.ok(projected.some(entry => entry.kind === "error" && entry.text === "The parent run also encountered an error."));
});

test("a streamed tool becoming a delegate keeps its article mounted and leaves one visible line", async () => {
  const ui = browserFixture();
  let entries: Entry[] = [];
  entries = appendEvent(entries, {
    event: "tool_call_progress", run_id: runId, generation_id: "delegate-generation", index: 0,
    id: "delegate-call", name: "unresolved tool", status: "streaming",
    arguments_text: JSON.stringify({ agent: "mini", prompt }),
  });
  const sourceId = entries[0].id;
  try {
    await ui.render(entries);
    const article = ui.container.querySelector<HTMLElement>(`article[data-record-key="${sourceId}"]`);
    assert.ok(article, "the streamed tool line is visible before its canonical name arrives");
    assert.equal(article.querySelectorAll(".delegation-line").length, 0);

    entries = appendEvent(entries, {
      event: "tool_call", run_id: runId, generation_id: "delegate-generation", index: 0,
      id: "delegate-call", name: "to_agent", arguments: { agent: "mini", prompt },
    });
    await ui.render(entries);
    const updated = ui.container.querySelector<HTMLElement>(`article[data-record-key="${sourceId}"]`);
    assert.equal(updated, article, "canonical delegation metadata must not remount the visible source row");
    assert.equal(ui.container.querySelectorAll("article.delegation-entry").length, 1);
    assert.equal(article.querySelectorAll(".delegation-line").length, 1);
  } finally { await ui.close(); }
});


test("a streaming resume retains every Relay article and owns only its exact activation", async () => {
  const ui = browserFixture();
  let entries = taskCompleted(taskStarted(delegateResult(delegateCall([]))));
  const firstCall = entries[0].id;
  const articles = () => [...ui.container.querySelectorAll("article[data-record-key]")];
  const removed: Node[] = [];
  const observer = new window.MutationObserver(records => {
    for (const record of records) for (const node of record.removedNodes)
      if (node instanceof window.HTMLElement && (node.matches("article[data-record-key]") || node.querySelector("article[data-record-key]"))) removed.push(node);
  });
  try {
    await ui.render(entries, [agent("child", "", "done")]);
    const original = articles();
    assert.equal(original.length, 2);
    observer.observe(ui.container, { childList: true, subtree: true });
    entries = appendEvent(entries, { event: "tool_call_progress", run_id: runId, generation_id: "resume-generation", index: 0,
      id: "resume", name: "to_agent", status: "streaming", arguments_text: '{"session_id":' });
    const resumeId = entries.at(-1)!.id;
    await ui.render(entries, [agent("child", "", "done")]);
    const resumeArticle = ui.container.querySelector(`article[data-record-key="${resumeId}"]`);
    assert.ok(resumeArticle);
    entries = appendEvent(entries, { event: "tool_call", run_id: runId, generation_id: "resume-generation", index: 0,
      id: "resume", history_id: "resume-history", call_position: 1, name: "to_agent", arguments: { session_id: "child", prompt: "Next check", title: "Updated title" } });
    entries = appendEvent(entries, { event: "tool_result", run_id: runId, id: "resume", result: { session_id: "child", status: "running" } });
    await ui.render(entries, [agent("child", "", "done")]);
    assert.equal(ui.container.querySelector(`article[data-record-key="${resumeId}"]`), resumeArticle);
    assert.equal(ui.container.querySelectorAll('[data-event="result"]').length, 1, "the receipt cannot borrow the original result");
    entries = appendEvent(entries, { event: "task_started", run_id: runId, session_id: "child", parent_session_id: "", activation: 1,
      title: "Updated title", prompt: "Next check", activation_history_id: "resume-history", activation_run_id: runId,
      activation_call_id: "resume", activation_call_position: 1 });
    const renamed = { ...agent("child"), name: "Updated title" };
    await ui.render(entries, [renamed], [activity("child", 1, { type: "text_done", text: "Second activity" }, 1)]);
    assert.equal(ui.container.querySelector(`article[data-record-key="${resumeId}"]`), resumeArticle);
    assert.match(resumeArticle.textContent || "", /Second activity/);
    assert.doesNotMatch(original[0].textContent || "", /Updated title|Second activity/);
    entries = appendEvent(entries, { event: "task_completed", run_id: runId, session_id: "child", activation: 1, title: "Updated title", result: "Second result" });
    entries = appendEvent(entries, { event: "task_notification", run_id: runId, notification_id: "resume-complete", source_session_id: "child", source_activation: 1,
      recipient_session_id: "", cause: "completion", text: "Second result" });
    entries.push({ ...savedContext("child"), id: "resume-context" });
    await ui.render(entries, [{ ...renamed, phase: "done" }]);
    await Promise.resolve();
    assert.equal(ui.container.querySelector(`article[data-record-key="${firstCall}"]`), original[0]);
    assert.equal(ui.container.querySelector(`article[data-record-key="delegation-result:child:0"]`), original[1]);
    assert.equal(ui.container.querySelector(`article[data-record-key="${resumeId}"]`), resumeArticle);
    assert.equal(ui.container.querySelectorAll('[data-event="result"]').length, 2);
    assert.equal(ui.container.querySelectorAll("article[data-record-key]").length, 4, "completion delivery and saved context fold into activation evidence");
    assert.equal(removed.length, 0);
  } finally { observer.disconnect(); await ui.close(); }
});

test("reused call IDs bind by history row and call position without adopting another activation", () => {
  const flow = new DelegationFlow();
  const first: Entry = { id: "first", kind: "tool", title: "to_agent", text: "", callId: "same", historyId: "h1", callPosition: 0,
    inputs: JSON.stringify({ session_id: "child", prompt: "First" }), result: JSON.stringify({ session_id: "child", status: "running" }) };
  const wrongSlot: Entry = { ...first, id: "wrong-slot", historyId: "h2" };
  const wrongRun: Entry = { ...first, id: "wrong-run", historyId: "h2", callPosition: 1, runId: "other-run" };
  const second: Entry = { ...first, id: "second", historyId: "h2", callPosition: 1 };
  const lifecycle: Entry = { id: "activation", kind: "task", taskId: "child", text: "", activation: 2, title: "Review", result: "Exact result",
    activationHistoryId: "h2", activationCallId: "same", activationCallPosition: 1 };
  const projected = flow.project([first, wrongSlot, wrongRun, second, lifecycle], options([agent("child", "", "done")]));
  assert.equal(projected.find(entry => entry.id === "first")?.delegation?.accepted, false);
  assert.equal(projected.find(entry => entry.id === "wrong-slot")?.delegation?.accepted, false);
  assert.equal(projected.find(entry => entry.id === "wrong-run")?.delegation?.accepted, false);
  assert.equal(projected.find(entry => entry.id === "second")?.delegation?.activation, 2);
  assert.deepEqual(projected.filter(entry => entry.delegation?.kind === "result").map(entry => entry.delegation?.text), ["Exact result"]);
});


test("a completion-context checkpoint ahead of terminal events never inserts a Notice or replaces Relay rows", async () => {
  const ui = browserFixture();
  let entries = taskStarted(delegateResult(delegateCall([])));
  entries = delegateCall(entries, "second-call");
  entries = delegateResult(entries, "second", "second-call");
  entries = taskStarted(entries, "second");
  const ids = entries.filter(entry => entry.kind === "tool").map(entry => entry.id);
  const agents = [agent("child"), agent("second")];
  const addedNotices: Node[] = [], removedArticles: Node[] = [];
  const observer = new window.MutationObserver(records => {
    for (const record of records) {
      for (const node of record.addedNodes) if (node instanceof window.HTMLElement &&
        (node.matches('[data-category="notices"]') || node.querySelector('[data-category="notices"]'))) addedNotices.push(node);
      for (const node of record.removedNodes) if (node instanceof window.HTMLElement &&
        (node.matches("article[data-record-key]") || node.querySelector("article[data-record-key]"))) removedArticles.push(node);
    }
  });
  try {
    await ui.render(entries, agents);
    const calls = ids.map(id => ui.container.querySelector(`article[data-record-key="${id}"]`));
    assert.ok(calls.every(Boolean));
    observer.observe(ui.container, { childList: true, subtree: true });
    const checkpoint = fromHistory({ session_id: "root", retained_tasks: [], history: [{ role: "user", name: "", tool_call_id: "", tool_calls: [],
      history_id: "checkpoint-context", content: AGENT_UPDATES_PREFIX + JSON.stringify({ sessions: [
        { session_id: "second", status: "completed", result: "The focused checks passed." },
        { session_id: "child", status: "completed", result: "The focused checks passed." },
      ], human_messages: [] }) }] })[0];
    entries.push({ ...checkpoint, id: "checkpoint-context" });
    const pending = new DelegationFlow().project(entries, options(agents));
    assert.equal(pending.some(entry => entry.kind === "context"), false);
    assert.equal(pending.filter(entry => entry.delegation?.kind === "result").length, 0, "saved context does not authorize terminal state");
    assert.ok(pending.filter(entry => entry.delegation).every(entry => entry.delegation?.phase === "running" && entry.delegation.sources.some(source => source.id === "checkpoint-context")));
    await ui.render(entries, agents);
    assert.equal(ui.container.querySelector('[data-category="notices"]'), null);
    entries = appendEvent(entries, { event: "text_done", run_id: runId, text: "The parent has already used the saved checkpoint." });
    await ui.render(entries, agents);
    entries = taskCompleted(entries, "second");
    await ui.render(entries, agents);
    const firstResult = ui.container.querySelector('article[data-record-key="delegation-result:second:0"]');
    assert.ok(firstResult);
    assert.equal(ui.container.querySelector('[data-category="notices"]'), null);
    entries = taskCompleted(entries);
    await ui.render(entries, agents);
    await Promise.resolve();
    assert.equal(ui.container.querySelector('article[data-record-key="delegation-result:second:0"]'), firstResult);
    assert.equal(ui.container.querySelectorAll('[data-event="result"]').length, 2);
    for (const [index, id] of ids.entries()) assert.equal(ui.container.querySelector(`article[data-record-key="${id}"]`), calls[index]);
    assert.equal(addedNotices.length, 0);
    assert.equal(removedArticles.length, 0);
  } finally { observer.disconnect(); await ui.close(); }
});

test("early compact context remains visible for unknown or unaccepted targets, human notes and overflow", () => {
  const accepted = taskStarted(delegateResult(delegateCall([])));
  const context = savedContext("child");
  const variants = [
    { ...context, text: context.text.replace('"completed"', '"running"') },
    { ...context, text: context.text.replace('"child"', '"unknown"') },
    { ...context, text: AGENT_UPDATES_PREFIX + JSON.stringify({ sessions: [{ session_id: "child", status: "completed", result: "Done" }], human_messages: [{ session_id: "child", prompt: "Human note" }] }) },
    { ...context, text: AGENT_UPDATES_PREFIX + JSON.stringify({ sessions: [{ session_id: "child", status: "completed", result: "Done" }], human_messages: [], more: 1 }) },
  ];
  for (const variant of variants) assert.ok(new DelegationFlow().project([...accepted, variant], options([agent("child")])).some(entry => entry.id === context.id));
  const unaccepted = appendEvent([], { event: "tool_call", run_id: runId, id: "resume", name: "to_agent", arguments: { session_id: "child", prompt: "Continue" } });
  assert.ok(new DelegationFlow().project([...unaccepted, context], options([agent("child")])).some(entry => entry.id === context.id));
});


test("same-run native resumes fold their exact early completion notifications without inserting Notices", async () => {
  const ui = browserFixture();
  let entries = taskCompleted(taskStarted(delegateResult(delegateCall([]))));
  entries = appendEvent(entries, { event: "task_notification", run_id: runId, notification_id: "first-notice", source_session_id: "child",
    source_activation: 0, recipient_session_id: "", cause: "completion", text: "The focused checks passed." });
  const addedNotices: Node[] = [], removedArticles: Node[] = [];
  const observer = new window.MutationObserver(records => {
    for (const record of records) {
      for (const node of record.addedNodes) if (node instanceof window.HTMLElement &&
        (node.matches('[data-category="notices"]') || node.querySelector('[data-category="notices"]'))) addedNotices.push(node);
      for (const node of record.removedNodes) if (node instanceof window.HTMLElement &&
        (node.matches("article[data-record-key]") || node.querySelector("article[data-record-key]"))) removedArticles.push(node);
    }
  });
  try {
    await ui.render(entries, [agent("child")]);
    const original = [...ui.container.querySelectorAll("article[data-record-key]")];
    assert.equal(original.length, 2);
    observer.observe(ui.container, { childList: true, subtree: true });
    entries = appendEvent(entries, { event: "tool_call", run_id: runId, history_id: "same-run-resume", call_position: 0,
      id: "resume", name: "to_agent", arguments: { session_id: "child", prompt: "Next check" } });
    entries = delegateResult(entries, "child", "resume");
    entries = appendEvent(entries, { event: "task_started", run_id: runId, session_id: "child", activation: 1, title: "Next check",
      parent_session_id: "", activation_history_id: "same-run-resume", activation_run_id: runId, activation_call_id: "resume", activation_call_position: 0 });
    const resumeId = entries.find(entry => entry.callId === "resume")!.id;
    await ui.render(entries, [agent("child")]);
    const resumed = ui.container.querySelector(`article[data-record-key="${resumeId}"]`);
    assert.ok(resumed);
    entries = appendEvent(entries, { event: "task_notification", run_id: runId, notification_id: "early-resume-notice", source_session_id: "child",
      source_activation: 1, recipient_session_id: "", cause: "completion", text: "LATEST_REUSE_OK" });
    const pending = new DelegationFlow().project(entries, options([agent("child")]));
    assert.equal(pending.some(entry => entry.kind === "notification"), false);
    assert.equal(pending.filter(entry => entry.delegation?.kind === "result").length, 1, "notice does not grant terminal state");
    assert.equal(pending.find(entry => entry.callId === "resume")?.delegation?.phase, "running");
    assert.ok(pending.find(entry => entry.callId === "resume")?.delegation?.sources.some(source => source.notificationId === "early-resume-notice"));
    await ui.render(entries, [agent("child")]);
    assert.equal(ui.container.querySelector('[data-category="notices"]'), null);
    entries = appendEvent(entries, { event: "task_completed", run_id: runId, session_id: "child", activation: 1, title: "Next check", result: "LATEST_REUSE_OK" });
    await ui.render(entries, [agent("child", "", "done")]);
    await Promise.resolve();
    assert.equal(ui.container.querySelector(`article[data-record-key="${original[0]!.getAttribute("data-record-key")}"]`), original[0]);
    assert.equal(ui.container.querySelector('article[data-record-key="delegation-result:child:0"]'), original[1]);
    assert.equal(ui.container.querySelector(`article[data-record-key="${resumeId}"]`), resumed);
    assert.equal(ui.container.querySelectorAll('[data-event="result"]').length, 2);
    assert.equal(addedNotices.length, 0);
    assert.equal(removedArticles.length, 0);
  } finally { observer.disconnect(); await ui.close(); }
});

test("checkpointed native resumes fold exact completion notices before their saved call and parent boundary", async () => {
  const ui = browserFixture();
  const flow = new DelegationFlow();
  let entries = taskCompleted(taskStarted(delegateResult(delegateCall([]))));
  entries = appendEvent(entries, { event: "task_notification", run_id: runId, notification_id: "first-notice", source_session_id: "child",
    source_activation: 0, recipient_session_id: "", cause: "completion", text: "The focused checks passed." });
  const first = flow.project(entries, options([agent("child")]));
  assert.equal(first.some(entry => entry.kind === "notification"), false);
  const parentMetadata = (status: "thinking" | "completed", revision: number): WireEvent => ({
    event: "response_metadata", run_id: runId, response_id: "resume-parent", response_session_id: "root", history_id: "",
    round_number: 1, revision, status, summary: "", summary_truncated: false, summary_expired: false, usage_reported: false,
  });
  entries = appendEvent(entries, { event: "tool_call", run_id: runId, history_id: "resume-history", call_position: 0,
    id: "resume", name: "to_agent", arguments: { session_id: "child", prompt: "List the directory" } });
  entries = delegateResult(entries, "child", "resume");
  entries = appendEvent(entries, { event: "task_started", run_id: runId, session_id: "child", parent_session_id: "", activation: 1,
    activation_history_id: "resume-history", activation_run_id: runId, activation_call_id: "resume", activation_call_position: 0 });
  const resumeId = entries.find(entry => entry.callId === "resume")!.id;
  entries = appendEvent(entries, parentMetadata("thinking", 1));
  try {
    await ui.render(entries);
    const firstResult = ui.container.querySelector('article[data-record-key="delegation-result:child:0"]');
    const resume = ui.container.querySelector(`article[data-record-key="${resumeId}"]`);
    assert.ok(firstResult); assert.ok(resume);
    entries = appendEvent(entries, { event: "task_completed", run_id: runId, session_id: "child", parent_session_id: "", root_session_id: "root",
      activation: 1, status: "completed", result: "Directory listed", parent_response_id: "resume-parent", parent_response_session_id: "root" });
    entries = appendEvent(entries, { event: "task_notification", run_id: runId, notification_id: "resume-notice", source_session_id: "child",
      source_activation: 1, recipient_session_id: "", cause: "completion", text: "Directory listed" });
    const notice = entries.at(-1)!;
    // Real active checkpoints can retain a live notice before a later matched
    // saved call and parent response. Raw array position is not its ownership.
    entries = entries.filter(entry => entry !== notice);
    entries.splice(entries.findIndex(entry => entry.id === resumeId), 0, notice);
    const pending = flow.project(entries, options([agent("child")]));
    assert.equal(pending.some(entry => entry.kind === "notification"), false);
    assert.equal(pending.filter(entry => entry.delegation?.kind === "result").length, 1,
      "the notice cannot release the result before terminal parent metadata");
    assert.ok(pending.find(entry => entry.id === resumeId)?.delegation?.sources.some(source => source.notificationId === "resume-notice"));
    await ui.render(entries);
    assert.equal(ui.container.querySelector('[data-category="notices"]'), null);
    entries = appendEvent(entries, { event: "text_done", run_id: runId, response_id: "resume-parent", text: "I checked both results." });
    entries = appendEvent(entries, parentMetadata("completed", 2));
    const complete = flow.project(entries, options([agent("child", "", "done")]));
    assert.deepEqual(complete.filter(entry => entry.delegation?.kind === "result").map(entry => entry.delegation?.text),
      ["The focused checks passed.", "Directory listed"]);
    assert.equal(complete.some(entry => entry.kind === "notification"), false);
    assert.equal(new DelegationFlow().project(entries, options([agent("child", "", "done")])).some(entry => entry.kind === "notification"), false);
    await ui.render(entries, [agent("child", "", "done")]);
    assert.equal(ui.container.querySelector('[data-category="notices"]'), null);
    assert.equal(ui.container.querySelector('article[data-record-key="delegation-result:child:0"]'), firstResult);
    assert.equal(ui.container.querySelector(`article[data-record-key="${resumeId}"]`), resume);
  } finally { await ui.close(); }
});

test("checkpoint notice matching retains unscoped, unmatched, other-parent and noncompletion evidence", () => {
  const completed = taskCompleted(taskStarted(delegateResult(delegateCall([]))));
  for (const [label, values, agents] of [
    ["legacy activation", {}, [agent("child", "", "done")]],
    ["unmatched activation", { source_activation: 1 }, [agent("child", "", "done")]],
    ["nested child", { source_activation: 0 }, [agent("child", "other", "done")]],
    ["human follow-up", { source_activation: 0, cause: "additional_information" }, [agent("child", "", "done")]],
    ["wakeup", { source_activation: 0, cause: "wakeup" }, [agent("child", "", "done")]],
  ] as const) {
    const entries = appendEvent(completed, { event: "task_notification", run_id: runId, notification_id: label,
      source_session_id: "child", recipient_session_id: "", cause: "completion", text: "The focused checks passed.", ...values });
    const notice = entries.at(-1)!;
    const reordered = [notice, ...entries.slice(0, -1)];
    const projected = new DelegationFlow().project(reordered, options([...agents]));
    assert.equal(projected.find(entry => entry.id === notice.id)?.notificationId, label, label);
  }
  const otherRecipient = appendEvent(completed, { event: "task_notification", run_id: runId, notification_id: "other-recipient",
    source_session_id: "child", source_activation: 0, recipient_session_id: "other", cause: "completion", text: "The focused checks passed." });
  const rootProjection = new DelegationFlow().project(otherRecipient, options([agent("child", "", "done")]));
  assert.equal(rootProjection.some(entry => entry.notificationId === "other-recipient"), false, "another conversation's notice stays outside Main");
  assert.equal(delegationRows(rootProjection).some(entry => entry.delegation?.sources.some(source => source.notificationId === "other-recipient")), false,
    "another recipient's delivery cannot become Main's delegation evidence");
});

test("a genuinely visible unknown completion stays inspectable when its native binding arrives later", () => {
  const flow = new DelegationFlow();
  let entries = appendEvent([], { event: "task_notification", run_id: runId, notification_id: "unknown-notice", source_session_id: "child",
    source_activation: 0, recipient_session_id: "", cause: "completion", text: "The focused checks passed." });
  const notice = entries[0];
  assert.equal(flow.project(entries, options([]))[0], notice);
  entries = taskCompleted(taskStarted(delegateResult(delegateCall(entries))));
  const projected = flow.project(entries, options([agent("child", "", "done")]));
  assert.equal(projected.find(entry => entry.id === notice.id), notice);
  assert.equal(projected.filter(entry => entry.delegation?.kind === "result").length, 1);
});

test("host continuations without a matching native activation keep their own completion notification", () => {
  const flow = new DelegationFlow();
  let entries = taskCompleted(taskStarted(delegateResult(delegateCall([]))));
  // Identical text cannot let activation one's host notification claim the
  // original native activation zero, even when its earlier notice is absent.
  entries = appendEvent(entries, { event: "task_started", run_id: runId, session_id: "child", activation: 1, title: "Human continuation",
    parent_session_id: "", trigger: "human" });
  entries = appendEvent(entries, { event: "task_notification", run_id: runId, notification_id: "host-notice", source_session_id: "child",
    source_activation: 1, recipient_session_id: "", cause: "completion", text: "The focused checks passed." });
  const pending = flow.project(entries, options([agent("child")]));
  assert.deepEqual(pending.filter(entry => entry.kind === "notification").map(entry => entry.notificationId), ["host-notice"]);
  entries = appendEvent(entries, { event: "task_completed", run_id: runId, session_id: "child", activation: 1, title: "Human continuation", result: "The focused checks passed." });
  const complete = flow.project(entries, options([agent("child", "", "done")]));
  assert.deepEqual(complete.filter(entry => entry.kind === "notification").map(entry => entry.notificationId), ["host-notice"]);
  assert.equal(complete.filter(entry => entry.delegation?.kind === "result").length, 1);
});


test("polled completion ahead of lifecycle cannot freeze empty results across native same-run activations", async () => {
  const ui = browserFixture();
  let entries = taskStarted(delegateResult(delegateCall([])));
  entries = appendEvent(entries, { event: "task_started", run_id: runId, session_id: "child", activation: 0, title: "gentle willow",
    profile: "mini", provider: "provider-0", model: "model-0" });
  const firstCallId = entries[0]!.id;
  const poll = (activation: number, title: string, result: string) => taskAgent({
    ...historyTask("child", title, "mini", result), activation, model: `model-${activation}`,
  });
  const removed: Node[] = [], notices: Node[] = [];
  const observer = new window.MutationObserver(records => {
    for (const record of records) {
      for (const node of record.removedNodes) if (node instanceof window.HTMLElement &&
        (node.matches("article[data-record-key]") || node.querySelector("article[data-record-key]"))) removed.push(node);
      for (const node of record.addedNodes) if (node instanceof window.HTMLElement &&
        (node.matches('[data-category="notices"]') || node.querySelector('[data-category="notices"]'))) notices.push(node);
    }
  });
  const article = (key: string) => ui.container.querySelector(`article[data-record-key="${key}"]`);
  try {
    await ui.render(entries, [poll(0, "gentle willow", "SOURCE_ZERO_OK")], [activity("child", 1, { type: "text_done", text: "SOURCE_ZERO_OK" })]);
    const firstStart = article(firstCallId);
    assert.ok(firstStart);
    assert.equal(ui.container.querySelectorAll('[data-event="result"]').length, 0);
    assert.equal(firstStart.querySelector(".delegation-activity")?.getAttribute("data-phase"), "running");
    observer.observe(ui.container, { childList: true, subtree: true });
    entries = appendEvent(entries, { event: "task_notification", run_id: runId, notification_id: "poll-zero-notice", source_session_id: "child",
      source_activation: 0, recipient_session_id: "", cause: "completion", text: "SOURCE_ZERO_OK" });
    await ui.render(entries, [poll(0, "gentle willow", "SOURCE_ZERO_OK")]);
    assert.equal(article("delegation-result:child:0"), null);
    // The next registry activation can even overtake the old terminal event.
    await ui.render(entries, [poll(1, "Delivery check", "SOURCE_ONE_OK")]);
    assert.equal(article("delegation-result:child:0"), null);
    entries = appendEvent(entries, { event: "task_completed", run_id: runId, session_id: "child", activation: 0, title: "gentle willow",
      profile: "mini", provider: "provider-0", model: "model-0", result: "SOURCE_ZERO_OK" });
    await ui.render(entries, [poll(1, "Delivery check", "SOURCE_ONE_OK")]);
    const firstResult = article("delegation-result:child:0");
    assert.ok(firstResult);
    assert.match(firstResult.textContent || "", /SOURCE_ZERO_OK/);
    assert.match(firstResult.textContent || "", /model-0/);
    assert.doesNotMatch(firstResult.textContent || "", /model-1|Delivery check/);
    entries = appendEvent(entries, { event: "tool_call", run_id: runId, history_id: "polled-resume", call_position: 1, id: "poll-resume", name: "to_agent",
      arguments: { session_id: "child", title: "Delivery check", prompt: "Continue without replacing the original result" } });
    entries = delegateResult(entries, "child", "poll-resume");
    entries = appendEvent(entries, { event: "task_started", run_id: runId, session_id: "child", activation: 1, title: "Delivery check", parent_session_id: "",
      activation_history_id: "polled-resume", activation_run_id: runId, activation_call_id: "poll-resume", activation_call_position: 1,
      profile: "mini", provider: "provider-1", model: "model-1" });
    const secondCallId = entries.find(entry => entry.callId === "poll-resume")!.id;
    await ui.render(entries, [poll(1, "Delivery check", "SOURCE_ONE_OK")], [activity("child", 2, { type: "text_done", text: "SOURCE_ONE_OK" }, 1)]);
    const secondStart = article(secondCallId);
    assert.ok(secondStart);
    assert.equal(secondStart.querySelector(".delegation-activity")?.getAttribute("data-phase"), "running");
    assert.equal(article("delegation-result:child:1"), null);
    entries = appendEvent(entries, { event: "task_notification", run_id: runId, notification_id: "poll-one-notice", source_session_id: "child",
      source_activation: 1, recipient_session_id: "", cause: "completion", text: "SOURCE_ONE_OK" });
    await ui.render(entries, [poll(1, "Delivery check", "SOURCE_ONE_OK")]);
    assert.equal(article("delegation-result:child:1"), null);
    entries = appendEvent(entries, { event: "task_completed", run_id: runId, session_id: "child", activation: 1, title: "Delivery check", profile: "mini", provider: "provider-1", model: "model-1", result: "SOURCE_ONE_OK" });
    await ui.render(entries, [poll(1, "Delivery check", "SOURCE_ONE_OK")]);
    const secondResult = article("delegation-result:child:1");
    assert.ok(secondResult);
    assert.match(secondResult.textContent || "", /SOURCE_ONE_OK/);
    await ui.render(entries, [poll(2, "Unrelated later title", "UNRELATED_LATER_RESULT")]);
    await Promise.resolve();
    assert.equal(article(firstCallId), firstStart);
    assert.equal(article("delegation-result:child:0"), firstResult);
    assert.equal(article(secondCallId), secondStart);
    assert.equal(article("delegation-result:child:1"), secondResult);
    assert.match(firstResult.textContent || "", /SOURCE_ZERO_OK/);
    assert.match(secondResult.textContent || "", /SOURCE_ONE_OK/);
    assert.match(firstResult.textContent || "", /model-0/);
    assert.match(secondResult.textContent || "", /model-1/);
    assert.doesNotMatch(firstResult.textContent || "", /model-1|model-2/);
    assert.doesNotMatch(secondResult.textContent || "", /model-2/);
    assert.doesNotMatch(firstStart.textContent || "", /Delivery check|Unrelated later/);
    assert.equal(removed.length, 0);
    assert.equal(notices.length, 0);
  } finally { observer.disconnect(); await ui.close(); }
});

test("terminal team phases wait for own lifecycle while a verified empty completion remains empty", () => {
  for (const phase of ["done", "failed", "cancelled"] as const) {
    const flow = new DelegationFlow();
    let entries = taskStarted(delegateResult(delegateCall([])));
    const optionsWithTerminalPoll = options([{ ...agent("child", "", phase), reason: "UNRELATED_POLLED_RESULT" }]);
    const pending = flow.project(entries, optionsWithTerminalPoll);
    assert.equal(pending.find(entry => entry.delegation?.kind === "start")?.delegation?.phase, "running");
    assert.equal(pending.some(entry => entry.delegation?.kind === "result"), false);
    entries = appendEvent(entries, { event: "task_completed", run_id: runId, session_id: "child", activation: 0, result: "" });
    const completed = flow.project(entries, optionsWithTerminalPoll);
    const result = completed.find(entry => entry.delegation?.kind === "result")!.delegation!;
    assert.equal(result.phase, "done");
    assert.equal(result.text, "");
    assert.doesNotMatch(JSON.stringify(result), /UNRELATED_POLLED_RESULT/);
  }
});


test("a running retained record with preliminary text is not a terminal activation", () => {
  const flow = new DelegationFlow();
  let entries = taskStarted(delegateResult(delegateCall([]))).map(entry => entry.kind === "task" ? {
    ...entry, recorded: true, recordedStatus: "running", state: "Recorded result", result: "PRELIMINARY_RESULT",
  } : entry);
  const pending = flow.project(entries, options([agent("child", "", "done")]));
  assert.equal(pending.find(entry => entry.delegation?.kind === "start")?.delegation?.phase, "running");
  assert.equal(pending.some(entry => entry.delegation?.kind === "result"), false);
  entries = entries.map(entry => entry.kind === "task" ? { ...entry, recordedStatus: "completed", result: "SOURCE_FINAL_OK" } : entry);
  const completed = flow.project(entries, options([agent("child", "", "done")]));
  assert.equal(completed.find(entry => entry.delegation?.kind === "result")?.delegation?.text, "SOURCE_FINAL_OK");
});

test("early completion anchors cannot place a result before its later-bound request", async () => {
  const ui = browserFixture();
  let entries = appendEvent([], { event: "text_done", run_id: runId, response_id: "before-call", text: "Earlier saved parent response" });
  const earlierId = entries[0]!.id;
  entries = appendEvent(entries, { event: "task_started", run_id: runId, session_id: "child", activation: 2, title: "Late-bound request", parent_session_id: "",
    activation_history_id: "late-call-history", activation_run_id: runId, activation_call_id: "late-call", activation_call_position: 0 });
  entries = appendEvent(entries, { event: "task_completed", run_id: runId, session_id: "child", activation: 2, title: "Late-bound request", result: "EARLY_TERMINAL_OK" });
  entries = entries.map(entry => entry.kind === "task" ? { ...entry, completionAfterId: earlierId } : entry);
  entries = appendEvent(entries, { event: "tool_call_progress", run_id: runId, generation_id: "late-generation", index: 0,
    id: "late-call", name: "to_agent", status: "streaming", arguments_text: '{"session_id":' });
  const callId = entries.at(-1)!.id;
  const removed: Node[] = [];
  const observer = new window.MutationObserver(records => {
    for (const record of records) for (const node of record.removedNodes)
      if (node instanceof window.HTMLElement && (node.matches("article[data-record-key]") || node.querySelector("article[data-record-key]"))) removed.push(node);
  });
  const row = (id: string) => ui.container.querySelector(`article[data-record-key="${id}"]`);
  const order = () => [...ui.container.querySelectorAll("article[data-record-key]")].map(element => element.getAttribute("data-record-key"));
  try {
    await ui.render(entries, [agent("child", "", "done")]);
    const request = row(callId);
    assert.ok(request);
    assert.equal(row("delegation-result:child:2"), null, "partial caller identity cannot claim an activation");
    observer.observe(ui.container, { childList: true, subtree: true });
    entries = appendEvent(entries, { event: "tool_call", run_id: runId, generation_id: "late-generation", index: 0, id: "late-call",
      name: "to_agent", history_id: "late-call-history", call_position: 0, arguments: { session_id: "child", prompt: "Use the verified completion" } });
    entries = delegateResult(entries, "child", "late-call");
    const projected = new DelegationFlow().project(entries, options([agent("child", "", "done")]));
    assert.ok(projected.findIndex(entry => entry.id === callId) < projected.findIndex(entry => entry.id === "delegation-result:child:2"));
    await ui.render(entries, [agent("child", "", "done")]);
    const result = row("delegation-result:child:2");
    assert.ok(result);
    assert.match(result.textContent || "", /EARLY_TERMINAL_OK/);
    assert.equal(row(callId), request);
    assert.ok(order().indexOf(callId) < order().indexOf("delegation-result:child:2"));
    entries = appendEvent(entries, { event: "text_done", run_id: runId, response_id: "after-call", text: "The later parent answer" });
    await ui.render(entries, [agent("child", "", "done")]);
    await Promise.resolve();
    assert.equal(row(callId), request);
    assert.equal(row("delegation-result:child:2"), result);
    assert.ok(order().indexOf(callId) < order().indexOf("delegation-result:child:2"));
    assert.equal(removed.length, 0);
  } finally { observer.disconnect(); await ui.close(); }
});
