import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import type { Snapshot, WireEvent } from "../../types.js";
import { defaultAppearance, type ChatAppearance } from "../settings/appearance.js";
import type { ArrivalTimes } from "../team/TeamTree.js";
import { TaskTimeline } from "../team/TaskTimeline.js";
import { TeamTree } from "../team/TeamTree.js";
import { TaskConversation } from "../team/TaskConversation.js";
import type { TeamController } from "../team/useTeam.js";
import type { TaskActivity, TaskDetail } from "../team/model.js";
import type { TeamAgent } from "../team/model.js";
import { appendEvent, type Entry, type TaskThread } from "./transcript.js";
import { Conversation } from "./Conversation.js";
import { applySnapshot, LiveSessions } from "./liveTranscript.js";

type HistoryRow = Snapshot["history"][number];
const row = (history_id: string, role: string, content: string, extra: Partial<HistoryRow> = {}): HistoryRow => ({
  history_id, role, content, name: "", tool_call_id: "", tool_calls: [], ...extra,
});
const snapshot = (history: HistoryRow[], active_run?: Snapshot["active_run"]): Snapshot => ({
  session_id: "root", sessions: [], retained_tasks: [], history, active_run,
});

function fixture() {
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
  const renderElement = (element: ReactNode) => act(async () => root.render(element));
  const render = (entries: Entry[], options: {
    appearance?: ChatAppearance;
    activeRunId?: string;
    renderTask?: (thread: TaskThread) => ReactNode;
  } = {}) => act(async () => root.render(createElement(Conversation, {
    entries,
    sessionId: "root",
    demo: false,
    canSubmit: false,
    submit() {},
    ...options,
  })));
  return {
    dom,
    container,
    render, renderElement,
    async close() {
      await act(async () => root.unmount());
      dom.window.close();
      for (const key of ["window", "document", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT", "requestAnimationFrame", "cancelAnimationFrame"])
        if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
        else Reflect.deleteProperty(globalThis, key);
    },
  };
}

test("a tool row stays mounted when late canonical data changes its activity category and group", async () => {
  const ui = fixture();
  let entries: Entry[] = [];
  entries = appendEvent(entries, {
    event: "tool_call_progress", run_id: "run", generation_id: "generation", index: 0,
    id: "first", name: "lookup", status: "streaming", arguments_text: "{}",
  });
  entries = appendEvent(entries, {
    event: "tool_call_progress", run_id: "run", generation_id: "generation", index: 1,
    id: "second", name: "lookup", status: "streaming", arguments_text: "{}",
  });
  const second = entries.find(entry => entry.kind === "tool" && entry.toolIndex === 1)!;
  const secondKey = second.id;
  try {
    await ui.render(entries, { appearance: defaultAppearance });
    const record = ui.container.querySelector<HTMLElement>(`[data-record-key="${secondKey}"]`);
    assert.ok(record);
    const member = record.closest<HTMLElement>("[data-activity-group]")!;
    assert.ok(member);
    const group = [...ui.container.querySelectorAll<HTMLDetailsElement>("details.chat-activity-group")]
      .find(header => header.dataset.recordKey === member.dataset.activityGroup)!;
    assert.ok(group.querySelector("summary")?.getAttribute("aria-controls")?.split(" ").includes(member.id));

    entries = appendEvent(entries, {
      event: "tool_call", run_id: "run", generation_id: "generation", index: 1,
      id: "second", name: "shell", arguments: { command: "true" },
    });
    await ui.render(entries, { appearance: defaultAppearance });
    assert.equal(ui.container.querySelector(`[data-record-key="${secondKey}"]`), record,
      "a canonical name/category update must not remount the already shown tool row");
  } finally { await ui.close(); }
});

function agent(id: string, parentId: string, phase: TeamAgent["phase"]): TeamAgent {
  return {
    id, name: id === "parent" ? "Parent" : "Child", profile: "assistant", parentId,
    prompt: `Work for ${id}`, phase, reason: phase, provider: "", providerKind: "", model: "",
    startedAt: 1, updatedAt: 1, canMessage: false, messageReason: "",
  };
}

test("task timeline rows render from observed threads and keep identity as the registry enriches them", async () => {
  const ui = fixture();
  let entries: Entry[] = [];
  entries = appendEvent(entries, {
    event: "task_started", run_id: "run", session_id: "parent", activation: 0,
    title: "Parent", prompt: "Work for parent", depth: 1,
  });
  entries = appendEvent(entries, {
    event: "task_started", run_id: "run", session_id: "child", parent_session_id: "parent", activation: 0,
    title: "Child", prompt: "Work for child", depth: 2,
  });
  const agents: TeamAgent[] = [];
  const inspect = (_id: string) => {};
  const renderTask = (thread: TaskThread) => createElement(TaskTimeline, {
    key: thread.id, id: thread.id, thread, agents, inspect, arrivals: {},
  });
  try {
    await ui.render(entries, { renderTask });
    const timeline = ui.container.querySelector<HTMLOListElement>('[data-record-key="task:parent"]');
    const childRow = ui.container.querySelector<HTMLElement>('.task-timeline-node[data-task-id="child"]');
    assert.ok(timeline, "observed tasks should have their timeline before registry polling completes");
    assert.ok(childRow, "nested task lifecycle rows should appear from observed task state");

    agents.push(agent("parent", "", "running"), agent("child", "parent", "running"));
    await ui.render(entries, { renderTask });
    assert.equal(ui.container.querySelector('[data-record-key="task:parent"]'), timeline);
    assert.equal(ui.container.querySelector('.task-timeline-node[data-task-id="child"]'), childRow,
      "registry enrichment changes status and metadata without replacing the visible task row");

    entries = appendEvent(entries, {
      event: "task_completed", run_id: "run", session_id: "child", parent_session_id: "parent", activation: 0,
      title: "Child", status: "completed", result: "Finished",
    });
    agents[1] = agent("child", "parent", "done");
    await ui.render(entries, { renderTask });
    assert.equal(ui.container.querySelector('.task-timeline-node[data-task-id="child"]'), childRow,
      "active-to-terminal task state must update the existing row");
  } finally { await ui.close(); }
});

test("new TeamTree siblings do not evict previously revealed rows or nested children", async () => {
  const ui = fixture();
  const rootAgent = { ...agent("", "", "running"), name: "Assistant", startedAt: 0 };
  const oldParents = Array.from({ length: 8 }, (_, index) => ({
    ...agent("old-" + (index + 1), "", "running"), name: "Old " + (index + 1), startedAt: 8 - index,
  }));
  const nested = { ...agent("nested-old-1", "old-1", "running"), name: "Nested old child", startedAt: 9 };
  let agents: TeamAgent[] = [rootAgent, ...oldParents, nested];
  const render = () => ui.renderElement(createElement(TeamTree, {
    agents, profiles: [], selected: "", inspect() {}, configure() {}, arrivals: {}, error: "", refresh() {},
  }));
  try {
    await render();
    const tree = ui.container.querySelector<HTMLOListElement>("ol.team-grouped-tree")!;
    const main = tree.querySelector<HTMLElement>(':scope > li.team-tree-branch[data-run-id="main"]')!;
    const children = main.querySelector<HTMLOListElement>(":scope > ol.team-tree-children")!;
    assert.equal(children.querySelectorAll(':scope > li.team-definition-group[data-profile="assistant"]').length, 1,
      "direct children share one parent-scoped definition group");
    const oldNodes = oldParents.slice(0, 6).map(item => {
      const node = children.querySelector<HTMLElement>(':scope > li.team-tree-branch[data-run-id="' + item.id + '"]');
      assert.ok(node, item.id + " should be in the initial visible sibling window");
      return [item.id, node] as const;
    });
    const nestedNode = tree.querySelector<HTMLElement>('[data-agent-id="nested-old-1"]');
    assert.ok(nestedNode, "a nested child of a revealed parent should be rendered");
    assert.equal(children.querySelectorAll(':scope > li.team-tree-branch[data-bucket="running"]').length, 6);
    assert.match(children.querySelector(":scope > li.team-group-more button")?.textContent || "", /2/);

    const newParents = [
      { ...agent("new-1", "", "running"), name: "New 1", startedAt: 10 },
      { ...agent("new-2", "", "running"), name: "New 2", startedAt: 9 },
    ];
    agents = [rootAgent, ...newParents, ...oldParents, nested];
    await render();

    for (const [id, node] of oldNodes) assert.equal(
      children.querySelector(':scope > li.team-tree-branch[data-run-id="' + id + '"]'), node,
      id + " should remain mounted when new siblings arrive ahead of it",
    );
    assert.equal(tree.querySelector('[data-agent-id="nested-old-1"]'), nestedNode,
      "a previously shown nested child should not disappear when its parent branch shifts");
    assert.ok(tree.querySelector('[data-agent-id="new-1"]'));
    assert.ok(tree.querySelector('[data-agent-id="new-2"]'));
    assert.equal(children.querySelectorAll(':scope > li.team-tree-branch[data-bucket="running"]').length, 8);
    assert.match(children.querySelector(":scope > li.team-group-more button")?.textContent || "", /2/,
      "the two older siblings that were never shown remain behind the lazy More button");
  } finally { await ui.close(); }
});

test("TeamTree keeps run and nested subtree DOM stable as a child moves running → past → resumed", async () => {
  const ui = fixture();
  const rootAgent = { ...agent("", "", "running"), name: "Assistant", startedAt: 0 };
  const worker = { ...agent("worker", "", "running"), name: "Worker", startedAt: 10 };
  const nested = { ...agent("nested", "worker", "running"), name: "Nested child", startedAt: 11 };
  let agents = [rootAgent, worker, nested];
  const render = () => ui.renderElement(createElement(TeamTree, {
    agents, profiles: [], selected: "nested", inspect() {}, configure() {}, arrivals: {}, error: "", refresh() {},
  }));
  try {
    await render();
    const tree = ui.container.querySelector<HTMLOListElement>("ol.team-grouped-tree")!;
    const branch = () => tree.querySelector<HTMLElement>('li.team-tree-branch[data-run-id="worker"]');
    const workerNode = branch()!;
    const childList = workerNode.querySelector<HTMLOListElement>(":scope > ol.team-tree-children")!;
    const nestedNode = childList.querySelector<HTMLElement>(':scope > li.team-tree-branch[data-run-id="nested"]')!;
    assert.ok(nestedNode, "explicitly selected nested recipient materializes the revealed path");

    const toggle = workerNode.querySelector<HTMLButtonElement>(".team-tree-toggle")!;
    await act(async () => toggle.click());
    assert.equal(childList.hidden, true, "manual collapse hides the subtree");
    agents = [rootAgent, { ...worker, phase: "done" }, nested];
    await render();
    assert.equal(branch(), workerNode, "the direct child's keyed row survives the running-to-past bucket move");
    assert.equal(workerNode.querySelector(":scope > ol.team-tree-children"), childList);
    assert.equal(childList.hidden, true, "the manual collapse remains in force after completion");
    assert.equal(childList.querySelector(':scope > li.team-tree-branch[data-run-id="nested"]'), nestedNode);
    assert.equal(workerNode.dataset.bucket, "past");
    assert.equal(workerNode.hasAttribute("hidden"), false, "the selected child's completed row stays visible in the Past bucket");
    const pastToggle = tree.querySelector<HTMLButtonElement>('.team-run-bucket[data-parent-id=""][data-profile="assistant"][data-bucket-heading="past"] button')!;
    assert.equal(pastToggle.getAttribute("aria-expanded"), "true", "focused child path opens its Past bucket");
    await act(async () => pastToggle.click());
    assert.equal(workerNode.hasAttribute("hidden"), true, "manual Past collapse hides the row despite selected focus");

    const earlierPast = { ...agent("earlier-past", "", "done"), name: "Earlier past run", startedAt: 20 };
    agents = [rootAgent, earlierPast, { ...worker, phase: "done" }, nested];
    await render();
    assert.equal(branch(), workerNode, "a new earlier past run does not evict the revealed row");
    assert.equal(workerNode.hasAttribute("hidden"), true, "a stream update preserves the manual Past collapse");
    assert.equal(tree.querySelector('[data-agent-id="nested"]'), nestedNode.querySelector(".team-agent-row"),
      "the previously revealed nested conversation stays mounted");

    agents = [rootAgent, earlierPast, worker, nested];
    await render();
    assert.equal(branch(), workerNode, "resuming moves the same keyed row back to Running");
    assert.equal(workerNode.dataset.bucket, "running");
    assert.equal(workerNode.querySelector(":scope > ol.team-tree-children"), childList);
    assert.equal(childList.hidden, true, "resume does not overwrite the manual collapse choice");
    await act(async () => toggle.click());
    assert.equal(childList.hidden, false);
    assert.equal(childList.querySelector(':scope > li.team-tree-branch[data-run-id="nested"]'), nestedNode);
  } finally { await ui.close(); }
});

test("reasoning stays absent until readable summary text, then keeps its node through completion and history", async () => {
  const ui = fixture();
  let entries: Entry[] = [];
  const metadata = (revision: number, status: "thinking" | "responding" | "completed", summary: string): WireEvent => ({
    event: "response_metadata", run_id: "run", response_id: "response", response_session_id: "root",
    revision, round_number: 0, history_id: "", status, summary,
    summary_truncated: false, summary_expired: false, usage_reported: true,
    usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16, reasoning_tokens: 0,
      prompt_reported: true, completion_reported: true, total_reported: true,
      reasoning_reported: false, reasoning_in_output: "unknown" },
  });
  try {
    let id = "";
    for (const [index, summary] of ["", " \n\t", "## \n** **"].entries()) {
      entries = appendEvent(entries, metadata(index + 1, "thinking", summary));
      id ||= entries[0]!.id;
      assert.equal(entries[0]!.id, id, "hidden metadata keeps its response identity in the transcript model");
      assert.equal(entries[0]!.responseMetadata?.summary, summary);
      await ui.render(entries);
      assert.equal(ui.container.querySelector("article.entry.assistant"), null);
      assert.equal(ui.container.querySelector(".response-details, .response-thinking, .response-reasoning-settled"), null);
    }
    const summary = "## Plan\n\nInspect the input before answering.";
    entries = appendEvent(entries, metadata(4, "thinking", summary));
    await ui.render(entries);
    const article = ui.container.querySelector<HTMLElement>("article.entry.assistant")!;
    const reasoning = article.querySelector<HTMLDetailsElement>("details.response-reasoning")!;
    const control = reasoning.querySelector<HTMLElement>("summary")!;
    assert.ok(article && reasoning);
    assert.equal(article.dataset.recordKey, id);
    assert.match(article.textContent || "", /Inspect the input before answering/);
    await act(async () => { reasoning.open = true; reasoning.dispatchEvent(new ui.dom.window.Event("toggle")); });
    control.focus();
    entries = appendEvent(entries, metadata(5, "responding", summary));
    entries = appendEvent(entries, { event: "text_chunk", run_id: "run", response_id: "response", chunk: "The answer is ready." });
    entries = appendEvent(entries, { event: "text_done", run_id: "run", response_id: "response", text: "The answer is ready." });
    await ui.render(entries);
    assert.equal(ui.container.querySelector("article.entry.assistant"), article);
    assert.equal(article.querySelector("details.response-reasoning"), reasoning);
    assert.equal(reasoning.open, true);
    assert.equal(ui.dom.window.document.activeElement, control);
    assert.match(article.textContent || "", /The answer is ready/);
    entries = appendEvent(entries, metadata(6, "completed", summary));
    await ui.render(entries);
    assert.equal(ui.container.querySelector("article.entry.assistant"), article);
    assert.equal(article.querySelector("details.response-reasoning"), reasoning);
    assert.equal(reasoning.open, true);
    assert.equal(ui.dom.window.document.activeElement, control);
    assert.equal(article.querySelector(".response-thinking, .response-reasoning-settled"), null);
    assert.equal(appendEvent(entries, { event: "text_chunk", run_id: "run", response_id: "response", chunk: " stale replay" }), entries,
      "terminal response metadata still rejects late streaming deltas");
    entries = applySnapshot({ entries }, snapshot([row("42", "assistant", "The answer is ready.", {
      response_id: "response", response_metadata: { ...metadata(7, "completed", summary), history_id: "42" },
    })])).entries;
    await ui.render(entries);
    assert.equal(ui.container.querySelector("article.entry.assistant"), article);
    assert.equal(article.querySelector("details.response-reasoning"), reasoning);
    assert.equal(reasoning.open, true);
    assert.equal(ui.dom.window.document.activeElement, control);
    assert.equal(entries[0]!.responseMetadata?.response_id, "response");
    assert.equal(entries[0]!.responseMetadata?.usage?.total_tokens, 16);
  } finally { await ui.close(); }
});

test("empty completion leaves no marker and later canonical history reveals its summary and answer", async () => {
  const ui = fixture();
  let entries: Entry[] = [];
  const metadata = (revision: number, summary: string): WireEvent => ({ event: "response_metadata", run_id: "run",
    response_id: "late", response_session_id: "root", revision, round_number: 0, history_id: "", status: "completed",
    summary, summary_truncated: false, summary_expired: false, usage_reported: false });
  try {
    entries = appendEvent(entries, metadata(1, " \t"));
    const responseKey = entries[0]!.id;
    await ui.render(entries);
    assert.equal(ui.container.querySelector("article.entry.assistant"), null);
    assert.equal(ui.container.querySelector(".response-reasoning-meta"), null);
    entries = applySnapshot({ entries }, snapshot([row("42", "response_metadata", "", {
      response_id: "late", response_metadata: { ...metadata(2, "A late provider summary."), history_id: "42" },
    })])).entries;
    await ui.render(entries);
    const article = ui.container.querySelector("article.entry.assistant");
    assert.ok(article);
    assert.equal(article.getAttribute("data-record-key"), responseKey);
    assert.match(article.textContent || "", /A late provider summary/);
    entries = applySnapshot({ entries }, snapshot([row("42", "assistant", "A late answer.", {
      response_id: "late", response_metadata: { ...metadata(3, "A late provider summary."), history_id: "42" },
    })])).entries;
    await ui.render(entries);
    assert.equal(ui.container.querySelector("article.entry.assistant"), article);
    assert.match(article.textContent || "", /A late answer/);
    entries = appendEvent(entries, { ...metadata(1, ""), response_id: "no-summary", status: "responding" });
    const answerOnlyId = entries.find(entry => entry.responseId === "no-summary")!.id;
    await ui.render(entries);
    assert.equal(ui.container.querySelector(`[data-record-key="${answerOnlyId}"]`), null);
    entries = appendEvent(entries, { event: "text_chunk", run_id: "run", response_id: "no-summary", chunk: "Answer without a summary." });
    entries = appendEvent(entries, { event: "text_done", run_id: "run", response_id: "no-summary", text: "Answer without a summary." });
    await ui.render(entries);
    const answerOnly = ui.container.querySelector(`[data-record-key="${answerOnlyId}"]`)!;
    assert.ok(answerOnly);
    assert.match(answerOnly.textContent || "", /Answer without a summary/);
    assert.equal(answerOnly.querySelector(".response-details, .response-reasoning-meta"), null);
    entries = appendEvent(entries, { ...metadata(2, ""), response_id: "no-summary" });
    await ui.render(entries);
    assert.equal(ui.container.querySelector(`[data-record-key="${answerOnlyId}"]`), answerOnly);
    assert.equal(answerOnly.querySelector(".response-details, .response-reasoning-meta"), null);
    assert.equal(ui.container.querySelector(`[data-record-key="${article.getAttribute("data-record-key")}"]`), article);
  } finally { await ui.close(); }
});

test("the wait indicator hands off to actual text, reasoning or tools and never replays from history", async () => {
  const ui = fixture();
  const chat = new LiveSessions();
  const input = { session_id: "root", prompt: "Check status", message_id: "message" };
  let cursor = 0;
  const send = (record: WireEvent) => chat.receive({ type: "event", epoch: "one", cursor: ++cursor, session_id: "root",
    record: { run_id: "run", ...record } });
  const render = () => ui.render(chat.get("root").entries, { activeRunId: chat.get("root").activeRun?.id, appearance: defaultAppearance });
  const status = () => ui.container.querySelector(".turn-progress")?.textContent;
  const metadata = { event: "response_metadata", response_id: "r", response_session_id: "root", round_number: 0,
    revision: 1, status: "thinking", summary: "", history_id: "" };
  try {
    chat.enqueue(input);
    await render();
    assert.equal(status(), undefined, "queued input is not yet running");
    send({ event: "run_started", message_id: input.message_id });
    await render();
    assert.equal(status(), "Preparing");
    send({ event: "user_message", text: input.prompt, message_id: input.message_id, history_id: "1" });
    send(metadata);
    await render();
    assert.equal(status(), "Thinking");
    await ui.render(chat.get("root").entries);
    assert.equal(status(), undefined, "a disconnected or historical view has no live indicator");
    send({ ...metadata, summary: "Checking the status", revision: 2 });
    await render();
    assert.equal(status(), undefined);
    send({ ...metadata, response_id: "next", round_number: 1 });
    send({ event: "tool_call_progress", generation_id: "generation", index: 0, status: "streaming", name: "search" });
    await render();
    assert.equal(status(), undefined);
    assert.equal(ui.container.querySelector(".chat-activity-state")?.textContent, "Preparing");
    send({ event: "tool_result", generation_id: "generation", index: 0, name: "search", result: "ok" });
    send({ ...metadata, response_id: "final", round_number: 2 });
    await render();
    assert.equal(status(), "Thinking");
    send({ event: "text_chunk", response_id: "final", response_session_id: "root", chunk: "Ready" });
    await render();
    assert.equal(status(), undefined);
    assert.match(ui.container.textContent!, /Ready/);
  } finally { await ui.close(); }
});

test("approval-forced visibility is sticky for a tool under hidden activity appearance", async () => {
  const ui = fixture();
  let entries: Entry[] = [];
  const appearance: ChatAppearance = {
    ...defaultAppearance,
    activity: { ...defaultAppearance.activity, tools: { ...defaultAppearance.activity.tools, placement: "hidden" } },
  };
  const call = { event: "tool_call" as const, run_id: "run", id: "call", name: "lookup", arguments: { query: "x" } };
  try {
    entries = appendEvent(entries, call);
    entries = appendEvent(entries, {
      event: "approval", run_id: "run", id: "call", tool: "lookup", approval_id: "approval", arguments: call.arguments,
    });
    await ui.render(entries, { appearance });
    const row = ui.container.querySelector<HTMLElement>("article.entry.tool");
    assert.ok(row, "a required approval must reveal the hidden tool record");
    assert.equal(row.querySelector(".execution-state")?.textContent, "Needs approval");
    assert.equal(row.querySelector<HTMLDetailsElement>(".tool-record")?.open, false);

    entries = appendEvent(entries, { event: "approval_closed", run_id: "run", approval_id: "approval", decision: "allow" });
    await ui.render(entries, { appearance });
    assert.equal(ui.container.querySelector("article.entry.tool"), row,
      "approval completion must not hide a row that was already shown");

    entries = appendEvent(entries, { event: "tool_result", run_id: "run", id: "call", result: "Done" });
    await ui.render(entries, { appearance });
    assert.equal(ui.container.querySelector("article.entry.tool"), row,
      "completion changes the existing row instead of removing it");
  } finally { await ui.close(); }
});

test("an approval flags the group without expanding it or its tool, even after completion", async () => {
  const ui = fixture();
  const call = appendEvent([], { event: "tool_call", run_id: "run", id: "approval-call", name: "lookup", arguments: { query: "x" } });
  const pending = appendEvent(call, {
    event: "approval", run_id: "run", id: "approval-call", tool: "lookup", approval_id: "approval-grouped", arguments: { query: "x" },
  });
  const allowed = appendEvent(pending, { event: "approval_closed", run_id: "run", approval_id: "approval-grouped", decision: "allow" });
  const done = appendEvent(allowed, { event: "tool_result", run_id: "run", id: "approval-call", result: "Done" });
  const render = (entries: Entry[]) => ui.render(entries, { appearance: defaultAppearance });
  try {
    await render(call);
    const group = ui.container.querySelector<HTMLDetailsElement>('details.chat-activity-group[data-category="tools"]')!;
    const details = ui.container.querySelector<HTMLDetailsElement>("details.tool-record")!;
    for (const entries of [pending, allowed, done]) {
      await render(entries);
      assert.equal(ui.container.querySelector(".chat-activity-group"), group);
      assert.equal(ui.container.querySelector(".tool-record"), details);
      assert.equal(group.open, false);
      assert.equal(details.open, false);
      if (entries === pending) assert.equal(group.querySelector('[role="status"]')?.textContent, "Needs attention");
    }
    assert.equal(group.dataset.state, "Done");
  } finally { await ui.close(); }
});

test("manual disclosure choices survive approval updates and reset with the transcript", async () => {
  const ui = fixture();
  const pending = appendEvent([], {
    event: "approval", run_id: "run", call_id: "call", tool: "shell", approval_id: "approval", arguments: { command: "pwd" },
  });
  const render = (entries: Entry[]) => ui.render(entries, { appearance: defaultAppearance });
  const group = () => ui.container.querySelector<HTMLDetailsElement>(".chat-activity-group")!;
  const details = () => ui.container.querySelector<HTMLDetailsElement>(".tool-record")!;
  const toggle = (element: HTMLDetailsElement) => act(async () => {
    element.open = !element.open;
    element.dispatchEvent(new ui.dom.window.Event("toggle"));
  });
  try {
    await render(pending);
    await toggle(group());
    assert.equal(details().open, false, "opening the group does not open the inspector");
    await toggle(details());
    const allowed = appendEvent(pending, { event: "approval_closed", run_id: "run", approval_id: "approval", decision: "allow" });
    await render(allowed);
    assert.equal(group().open, true);
    assert.equal(details().open, true);
    await toggle(details());
    await toggle(group());
    await render(appendEvent(allowed, { event: "tool_output", run_id: "run", id: "call", text: "Late diagnostic output" }));
    assert.equal(group().open, false);
    assert.equal(details().open, false);

    await toggle(group());
    await toggle(details());
    await render([]);
    await render(pending);
    assert.equal(group().open, false, "a replayed approval starts with a fresh group");
    assert.equal(details().open, false, "a replayed approval starts with a fresh inspector");
  } finally { await ui.close(); }
});

test("optimistic user row stays mounted through admission, canonical history and active checkpoint", async () => {
  const ui = fixture();
  const cache = new LiveSessions();
  let cursor = 0;
  const receive = (record: WireEvent) => cache.receive({
    type: "event", session_id: "root", epoch: "one", cursor: ++cursor, record,
  });
  const prompt = "Continue the current response";
  const message = { session_id: "root", message_id: "followup", prompt };
  cache.set("root", applySnapshot({ entries: [] }, snapshot([row("earlier", "user", "Earlier", { message_id: "earlier" })]), false));
  try {
    cache.enqueue(message);
    cache.admission(message, "queued");
    await ui.render(cache.get("root").entries);
    const rowElement = [...ui.container.querySelectorAll<HTMLElement>("article.entry.user")]
      .find(item => item.textContent?.includes(prompt));
    assert.ok(rowElement);
    const key = rowElement.dataset.recordKey;

    receive({ event: "run_started", run_id: "run", message_id: message.message_id });
    receive({ event: "input_admitted", run_id: "run", root_session_id: "root", message_id: message.message_id, channel: "" });
    await ui.render(cache.get("root").entries);
    assert.equal(ui.container.querySelector(`[data-record-key="${key}"]`), rowElement);

    receive({ event: "user_message", run_id: "run", history_id: "saved-followup", message_id: message.message_id, text: prompt });
    await ui.render(cache.get("root").entries);
    assert.equal(ui.container.querySelector(`[data-record-key="${key}"]`), rowElement);

    const checkpoint = snapshot([
      row("earlier", "user", "Earlier", { message_id: "earlier" }),
      row("saved-followup", "user", prompt, { message_id: message.message_id }),
    ], { id: "run", status: "running", message_id: message.message_id, events: [
      { event: "run_started", run_id: "run", message_id: message.message_id },
      { event: "input_admitted", run_id: "run", root_session_id: "root", message_id: message.message_id, channel: "" },
      { event: "user_message", run_id: "run", history_id: "saved-followup", message_id: message.message_id, text: prompt },
    ] });
    cache.receive({ type: "snapshot", session_id: "root", epoch: "one", cursor: ++cursor, snapshot: checkpoint });
    await ui.render(cache.get("root").entries);
    assert.equal(ui.container.querySelector(`[data-record-key="${key}"]`), rowElement);
    assert.equal(ui.container.querySelectorAll("article.entry.user").length, 2);
  } finally { await ui.close(); }
});

test("checkpointed live answer reconciles to durable history without moving or replacing its row", async () => {
  const ui = fixture();
  const cache = new LiveSessions();
  let cursor = 0;
  const receive = (record: WireEvent) => cache.receive({
    type: "event", session_id: "root", epoch: "one", cursor: ++cursor, record,
  });
  const prior = [row("user-before", "user", "Before", { message_id: "before" })];
  cache.set("root", applySnapshot({ entries: [] }, snapshot(prior), false));
  try {
    await ui.render(cache.get("root").entries);
    receive({ event: "run_started", run_id: "run", message_id: "current" });
    receive({ event: "user_message", run_id: "run", history_id: "user-current", message_id: "current", text: "Current" });
    receive({ event: "text_chunk", run_id: "run", chunk: "Checkpointed answer" });
    await ui.render(cache.get("root").entries);
    const answer = ui.container.querySelector<HTMLElement>('article.entry.assistant[data-run-id="run"]');
    assert.ok(answer);
    const key = answer.dataset.recordKey;

    const checkpoint = snapshot([
      ...prior,
      row("user-current", "user", "Current", { message_id: "current" }),
      row("answer", "assistant", "Checkpointed answer"),
    ], { id: "run", status: "running", message_id: "current", events: [
      { event: "run_started", run_id: "run", message_id: "current" },
      { event: "user_message", run_id: "run", history_id: "user-current", message_id: "current", text: "Current" },
      { event: "text_chunk", run_id: "run", chunk: "Checkpointed answer" },
    ] });
    cache.receive({ type: "snapshot", session_id: "root", epoch: "one", cursor: ++cursor, snapshot: checkpoint });
    await ui.render(cache.get("root").entries);
    assert.equal(ui.container.querySelector(`[data-record-key="${key}"]`), answer);
    assert.equal(answer.textContent?.includes("Checkpointed answer"), true);

    receive({ event: "text_done", run_id: "run", text: "Checkpointed answer" });
    await ui.render(cache.get("root").entries);
    assert.equal(ui.container.querySelector(`[data-record-key="${key}"]`), answer);
  } finally { await ui.close(); }
});


test("task conversation polling reconciles streamed tool and answer rows to canonical history", async () => {
  const ui = fixture();
  const childSession = "child";
  const task = {
    session_id: "child", title: "Gentle Brook", status: "completed" as const, result: "Found it", error: "",
    root_session_id: "root", prompt: "Find one result",  parent_session_id: "",
     depth: 1, profile: "assistant", mode: "", followups: 0, activation: 0, trigger: "delegation" as const,
  };
  const call = { id: "find-call", name: "find", arguments: { query: "one result" } };
  const activity: TaskActivity[] = [
    { event: "task_activity", root_session_id: "root", parent_session_id: "", session_id: "child", activation: 0, sequence: 1, timestamp: 1, payload: { type: "tool_call", id: "find-call", name: "find", arguments: { query: "one result" } } },
    { event: "task_activity", root_session_id: "root", parent_session_id: "", session_id: "child", activation: 0, sequence: 2, timestamp: 2, payload: { type: "tool_result", id: "find-call", name: "find", result: { matches: ["result"] } } },
    { event: "task_activity", root_session_id: "root", parent_session_id: "", session_id: "child", activation: 0, sequence: 3, timestamp: 3, payload: { type: "response_metadata", response_id: "child-response", response_session_id: childSession, run_id: "child-run", revision: 1, round_number: 0, history_id: "", status: "responding", summary: "", summary_truncated: false, summary_expired: false, usage_reported: false } },
    { event: "task_activity", root_session_id: "root", parent_session_id: "", session_id: "child", activation: 0, sequence: 4, timestamp: 4, payload: { type: "text_done", response_id: "child-response", response_session_id: childSession, run_id: "child-run", text: "Found one result." } },
  ];
  const userRow: TaskDetail["history"][number] = { role: "user", content: "Find one result", name: "", tool_call_id: "", tool_calls: [], history_id: "task-user", message_id: "task-user-message" };
  const responseMetadata = { response_id: "child-response", response_session_id: childSession, run_id: "child-run", revision: 2, round_number: 0, history_id: "assistant-history", status: "completed", summary: "", summary_truncated: false, summary_expired: false, usage_reported: false };
  const detail = (history: TaskDetail["history"], activityRows: TaskActivity[], activityCursor: number): TaskDetail => ({
    task, history, activity: activityRows, activity_cursor: activityCursor,
  });
  const team = {
    selected: "child", loaded: true, profile: undefined, detail: detail([userRow], activity, 0), activity: [],
    loading: false, loadingEarlier: false, select() {}, loadEarlier: async () => {}, startNotice: "",
  } as unknown as TeamController;
  const render = () => ui.renderElement(createElement(TaskConversation, {
    team, agents: [], arrivals: {}, token: "", sessionId: "root", back() {},
  }));
  try {
    await render();
    const tool = [...ui.container.querySelectorAll<HTMLElement>("article.entry.tool")].find(row => row.textContent?.includes("find"));
    const answer = [...ui.container.querySelectorAll<HTMLElement>("article.entry.assistant")].find(row => row.textContent?.includes("Found one result."));
    assert.ok(tool, "live task activity should show the completed tool call");
    assert.ok(answer, "live task activity should show the assistant reply");
    const initialToolKey = tool.dataset.recordKey;
    const initialAnswerKey = answer.dataset.recordKey;

    const history: TaskDetail["history"] = [
      userRow,
      { role: "assistant", content: "", name: "", tool_call_id: "", tool_calls: [call], history_id: "tool-call-row" },
      { role: "tool", content: "{\"matches\":[\"result\"]}", name: "find", tool_call_id: "find-call", tool_calls: [], history_id: "tool-result-row" },
      { role: "assistant", content: "Found one result.", name: "", tool_call_id: "", tool_calls: [], history_id: "assistant-history", response_id: "child-response", response_metadata: responseMetadata },
    ];
    team.detail = detail(history, [], 4);
    await render();
    assert.equal(ui.container.querySelector(`[data-record-key="${initialToolKey}"]`), tool,
      "canonical saved tool output must reconcile into the already-mounted live tool row");
    assert.equal(ui.container.querySelector(`[data-record-key="${initialAnswerKey}"]`), answer,
      "canonical saved reply must reconcile into the already-mounted live answer row");

    team.detail = detail(history, [], 4);
    await render();
    assert.equal(ui.container.querySelectorAll("article.entry.tool").length, 1);
    assert.equal(ui.container.querySelectorAll("article.entry.assistant").length, 1);
    assert.equal(answer.textContent?.match(/Found one result\./g)?.length, 1,
      "polling the same saved history must not append the streamed answer again");

    const afterClear: TaskActivity[] = [
      { event: "task_activity", root_session_id: "root", parent_session_id: "", session_id: "child", activation: 1, sequence: 5, timestamp: 5, payload: { type: "tool_call", id: "find-next", name: "lookup", arguments: { query: "fresh" } } },
      { event: "task_activity", root_session_id: "root", parent_session_id: "", session_id: "child", activation: 1, sequence: 6, timestamp: 6, payload: { type: "tool_result", id: "find-next", name: "lookup", result: "Fresh result" } },
      { event: "task_activity", root_session_id: "root", parent_session_id: "", session_id: "child", activation: 1, sequence: 7, timestamp: 7, payload: { type: "response_metadata", response_id: "child-response-next", response_session_id: childSession, run_id: "child-run-next", revision: 1, round_number: 0, history_id: "", status: "responding", summary: "", summary_truncated: false, summary_expired: false, usage_reported: false } },
      { event: "task_activity", root_session_id: "root", parent_session_id: "", session_id: "child", activation: 1, sequence: 8, timestamp: 8, payload: { type: "text_chunk", response_id: "child-response-next", response_session_id: childSession, run_id: "child-run-next", chunk: "Fresh response." } },
    ];
    team.detail = detail([], afterClear, 4);
    await render();
    assert.notEqual(ui.container.querySelector(`[data-record-key="${initialToolKey}"]`), tool,
      "a cleared history must not preserve the old tool DOM node, even if a new row reuses its key");
    assert.notEqual(ui.container.querySelector(`[data-record-key="${initialAnswerKey}"]`), answer,
      "a cleared history must not preserve the old answer DOM node, even if a new row reuses its key");
    const freshTool = [...ui.container.querySelectorAll<HTMLElement>("article.entry.tool")].find(row => row.textContent?.includes("Fresh result"));
    const freshAnswer = [...ui.container.querySelectorAll<HTMLElement>("article.entry.assistant")].find(row => row.textContent?.includes("Fresh response."));
    assert.ok(freshTool, "new tool activity delivered alongside history clear must remain visible");
    assert.ok(freshAnswer, "new response delivered alongside history clear must remain visible");
    team.detail = detail([], afterClear, 4);
    await render();
    assert.equal(ui.container.querySelector(`[data-record-key="${freshTool.dataset.recordKey}"]`), freshTool);
    assert.equal(ui.container.querySelector(`[data-record-key="${freshAnswer.dataset.recordKey}"]`), freshAnswer);
    assert.equal(ui.container.querySelectorAll("article.entry.tool").length, 1);
    assert.equal(ui.container.querySelectorAll("article.entry.assistant").length, 1);
  } finally { await ui.close(); }
});

test("child followup metadata and text without a followup counter stay in one activation row", async () => {
  const ui = fixture();
  const childSession = "child";
  const task = {
    session_id: "child", title: "Calm Otter", status: "completed" as const, result: "Done", error: "",
    root_session_id: "root", prompt: "First request",  parent_session_id: "parent",
     depth: 2, profile: "assistant", mode: "", followups: 1, activation: 1, trigger: "delegation" as const,
  };
  const priorResponseMetadata = {
    response_id: "first-response", response_session_id: childSession, revision: 2, round_number: 0,
    history_id: "first-answer-history", status: "completed", summary: "", summary_truncated: false,
    summary_expired: false, usage_reported: false,
  };
  const priorUser: TaskDetail["history"][number] = {
    role: "user", content: "First request", name: "", tool_call_id: "", tool_calls: [],
    history_id: "first-user-history", message_id: "first-message",
  };
  const followupUser: TaskDetail["history"][number] = {
    role: "user", content: "Find one current result", name: "", tool_call_id: "", tool_calls: [],
    history_id: "followup-user-history", message_id: "followup-message",
  };
  const priorAssistant: TaskDetail["history"][number] = {
    role: "assistant", content: "The first answer.", name: "", tool_call_id: "", tool_calls: [],
    history_id: "first-answer-history", response_id: "first-response", response_metadata: priorResponseMetadata,
  };
  const detail = (history: TaskDetail["history"], activity: TaskActivity[], activityCursor: number): TaskDetail => ({
    task, history, activity, activity_cursor: activityCursor,
  });
  const team = {
    selected: "child", loaded: true, profile: undefined,
    detail: detail([priorUser, priorAssistant, followupUser], [], 100), activity: [],
    loading: false, loadingEarlier: false, select() {}, loadEarlier: async () => {}, startNotice: "",
  } as unknown as TeamController;
  const render = () => ui.renderElement(createElement(TaskConversation, {
    team, agents: [], arrivals: {}, token: "", sessionId: "root", back() {},
  }));
  const event = (sequence: number, payload: TaskActivity["payload"]): TaskActivity => ({
    event: "task_activity", root_session_id: "root", parent_session_id: "", session_id: "child", activation: 1, sequence, timestamp: sequence, payload,
  });
  const findAnswer = () => [...ui.container.querySelectorAll<HTMLElement>("article.entry.assistant")]
    .find(item => item.textContent?.includes("A current result is ready.")) || null;
  const assertSingleFollowup = (expected: HTMLElement) => {
    assert.equal(ui.container.querySelectorAll("article.entry.assistant").length, 2,
      "the earlier activation and current followup must each have one assistant row");
    assert.equal(findAnswer(), expected, "the followup response row must keep its DOM identity");
    assert.ok([...ui.container.querySelectorAll("article.entry.assistant")]
      .some(item => item.textContent?.includes("The first answer.")),
    "the earlier activation remains a separate, intact response");
  };
  try {
    await render();
    assert.equal(ui.container.querySelectorAll("article.entry.assistant").length, 1,
      "the earlier completed response is present before the followup starts");

    const chunks = [
      event(101, { type: "text_chunk", response_id: "followup-response", response_session_id: childSession, chunk: "A current " }),
      event(102, { type: "text_chunk", response_id: "followup-response", response_session_id: childSession, chunk: "result is ready." }),
    ];
    team.detail = detail([priorUser, priorAssistant, followupUser], chunks, 100);
    await render();
    const answer = findAnswer();
    assert.ok(answer, "text chunks create the live followup row before its enriched metadata arrives");
    assertSingleFollowup(answer);

    const metadata = event(103, {
      type: "response_metadata", response_id: "followup-response", response_session_id: childSession,
      run_id: "root-run", session_id: "parent", parent_session_id: "root", followup: 1,
      revision: 1, round_number: 0, history_id: "", status: "responding", summary: "",
      summary_truncated: false, summary_expired: false, usage_reported: false,
    });
    team.detail = detail([priorUser, priorAssistant, followupUser], [...chunks, metadata], 100);
    await render();
    assertSingleFollowup(answer);
    assert.match(answer.textContent || "", /A current result is ready\./);

    const textDone = event(104, {
      type: "text_done", response_id: "followup-response", response_session_id: childSession,
      text: "A current result is ready.",
    });
    team.detail = detail([priorUser, priorAssistant, followupUser], [...chunks, metadata, textDone], 100);
    await render();
    assertSingleFollowup(answer);

    const canonicalMetadata = {
      response_id: "followup-response", response_session_id: childSession, revision: 3, round_number: 0,
      history_id: "followup-answer-history", status: "completed", summary: "", summary_truncated: false,
      summary_expired: false, usage_reported: false,
    };
    const canonicalHistory: TaskDetail["history"] = [priorUser, priorAssistant, followupUser, {
      role: "assistant", content: "A current result is ready.", name: "", tool_call_id: "", tool_calls: [],
      history_id: "followup-answer-history", response_id: "followup-response", response_metadata: canonicalMetadata,
    }];
    team.detail = detail(canonicalHistory, [], 104);
    await render();
    assertSingleFollowup(answer);
    assert.equal(ui.container.querySelectorAll("article.entry.assistant").length, 2,
      "canonical polling leaves one response for each activation");
  } finally { await ui.close(); }
});


test("whitespace-only assistant deltas stay hidden until real text without trimming the eventual message", async () => {
  const ui = fixture();
  let entries = appendEvent([], { event: "response_metadata", run_id: "whitespace-run", response_id: "whitespace-response",
    response_session_id: "root", revision: 1, round_number: 0, history_id: "", status: "responding", summary: " \n",
    summary_truncated: false, summary_expired: false, usage_reported: false });
  try {
    entries = appendEvent(entries, { event: "text_chunk", run_id: "whitespace-run", response_id: "whitespace-response", chunk: " \n" });
    const id = entries[0]!.id;
    await ui.render(entries);
    assert.equal(entries[0]!.text, " \n");
    assert.equal(entries[0]!.responseMetadata?.response_id, "whitespace-response");
    assert.equal(ui.container.querySelector("article.entry.assistant, .entry-label, .entry-content, .response-details"), null);
    const next = "    const answer = 1;\n";
    entries = appendEvent(entries, { event: "text_chunk", run_id: "whitespace-run", response_id: "whitespace-response", chunk: next });
    await ui.render(entries);
    const article = ui.container.querySelector<HTMLElement>(`[data-record-key="${id}"]`)!;
    assert.ok(article);
    assert.equal(entries[0]!.text, ` \n${next}`, "the original whitespace and indentation remain in the display string");
    assert.equal(article.querySelector(".entry-label:not([hidden])")?.textContent, "Assistant");
    assert.equal(article.querySelector("pre code")?.textContent, "const answer = 1;\n", "leading indentation reaches Markdown unchanged");
    assert.equal(article.classList.contains("reasoning-only"), false);
    assert.equal(article.querySelector(".response-details"), null);
    entries = appendEvent(entries, { event: "text_done", run_id: "whitespace-run", response_id: "whitespace-response", text: ` \n${next}` });
    await ui.render(entries);
    assert.equal(ui.container.querySelector(`[data-record-key="${id}"]`), article);
    assert.equal(entries[0]!.text, ` \n${next}`);
  } finally { await ui.close(); }
});
