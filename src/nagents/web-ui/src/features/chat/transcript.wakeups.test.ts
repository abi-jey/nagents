import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { defaultAppearance } from "../settings/appearance.js";
import { Conversation } from "./Conversation.js";
import { AGENT_WAKEUP_PREFIX } from "./backgroundUpdates.js";
import { applySnapshot } from "./liveTranscript.js";
import { appendEvent, fromHistory, type Entry } from "./transcript.js";
import { pendingWakeups, wakeupRows } from "./wakeupFlow.js";
import type { Snapshot } from "../../types.js";

const due_at = "2030-02-12T08:21:00Z";
const fired_at = "2030-02-12T08:22:00Z";
const reason = "Review the build <script>not markup</script>";
const ack = (id: string) => ({ wakeup_id: id, root_session_id: "root", session_id: "", run_id: "request",
  status: "scheduled", due_at, reason });
const notice = (id: string) => ({ event: "task_notification", cause: "wakeup", wakeup_id: id, run_id: `fire-${id}`,
  source_session_id: "", recipient_session_id: "", notification_id: `notice-${id}`, text: reason });
const lifecycle = (id: string, status: string) => ({ ...ack(id), event: "wakeup", status,
  run_id: `fire-${id}`, occurred_at: fired_at });
const project = (entries: Entry[]) => wakeupRows(entries, "root");
function schedule(entries: Entry[], id: string) {
  entries = appendEvent(entries, { event: "tool_call", id, run_id: "request", name: "schedule_wakeup", arguments: { reason, seconds: 30 } });
  entries = appendEvent(entries, { event: "wakeup", ...ack(id) });
  return appendEvent(entries, { event: "tool_result", id, run_id: "request", result: ack(id) });
}
function snapshot(id: string): Snapshot {
  const base = { name: "", tool_call_id: "", tool_calls: [], content: "" };
  return { session_id: "root", sessions: [], retained_tasks: [], history: [
    { ...base, role: "assistant", history_id: "1", tool_calls: [{ id, name: "schedule_wakeup", arguments: { reason, seconds: 30 } }] },
    { ...base, role: "tool", history_id: "2", tool_call_id: id, name: "schedule_wakeup", content: JSON.stringify(ack(id)) },
    { ...base, role: "assistant", history_id: "3", content: "Waiting." },
    { ...base, role: "user", history_id: "4", wakeup: { wakeup_id: id, run_id: `fire-${id}`, due_at, fired_at },
      content: AGENT_WAKEUP_PREFIX + JSON.stringify({ wakeups: [{ reason }] }) },
    { ...base, role: "assistant", history_id: "5", content: "Checking now." },
  ] };
}

test("live and saved wake-ups have two reading positions, stable focus and inspectable evidence", async () => {
  const dom = new JSDOM("<div id='root'></div>");
  const container = dom.window.document.getElementById("root")!;
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(container);
  const render = (entries: Entry[]) => act(async () => root.render(createElement(Conversation, {
    entries, sessionId: "root", demo: false, canSubmit: false, submit() {}, appearance: defaultAppearance,
  })));
  try {
    let entries = schedule([], "timer");
    await render(entries);
    assert.equal(container.querySelectorAll("article").length, 1);
    const first = container.querySelector<HTMLDetailsElement>('[data-stage="schedule"]')!;
    const summary = first.querySelector("summary")!;
    summary.focus();
    await act(async () => { first.open = true; first.dispatchEvent(new dom.window.Event("toggle")); });
    entries = appendEvent(entries, { event: "text_done", text: "Waiting.", run_id: "request" });
    entries = appendEvent(entries, lifecycle("timer", "fired"));
    entries = appendEvent(entries, notice("timer"));
    await render(entries);
    assert.equal(container.querySelector('[data-stage="schedule"]'), first);
    assert.ok(first.open);
    assert.equal(dom.window.document.activeElement, summary);
    assert.equal(container.querySelectorAll(".wakeup-record").length, 2);
    assert.equal(container.querySelectorAll(".chat-activity-group, .notification, .context, script").length, 0);
    assert.match(container.querySelector('[data-stage="fire"]')!.textContent!, /notice-timer/);
    const summaries = [...container.querySelectorAll(".wakeup-line")].map(node => node.textContent).join(" ");
    assert.match(summaries, /Wake-up scheduled.*Wake-up fired/);
    assert.doesNotMatch(summaries, /notice-timer|fire-timer|Main → Main|2030-02|completed/);
    assert.equal(summaries.split(reason).length, 2);
    const saved = snapshot("timer");
    const reloaded = applySnapshot({ entries: [] }, saved).entries;
    assert.deepEqual(project(reloaded).map(entry => entry.state || entry.text), ["Scheduled", "Waiting.", "Fired", "Checking now."]);
    await render(reloaded);
    assert.equal(dom.window.document.activeElement, summary);
    assert.ok(first.open);
    const fire = container.querySelector('[data-stage="fire"]')!;
    assert.match(fire.textContent!, /BACKGROUND AGENT WAKEUP/);
    assert.equal(fire.querySelector("summary time[datetime='2030-02-12T08:22:00Z']")?.getAttribute("title"), fired_at);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const key of ["window", "document", "IS_REACT_ACT_ENVIRONMENT"]) Reflect.deleteProperty(globalThis, key);
  }
});

test("same-reason timers fire independently; cancellation and failed runs update the affected stage", () => {
  let entries = schedule(schedule([], "a"), "b");
  entries = appendEvent(entries, lifecycle("b", "fired"));
  entries = appendEvent(entries, notice("b"));
  entries = appendEvent(entries, lifecycle("a", "cancelled"));
  const failure = { event: "error", run_id: "fire-b", wakeup_id: "b", message: "Wake-up failed." };
  entries = appendEvent(entries, failure);
  assert.equal(project(entries).at(-1)?.kind, "error");
  entries = appendEvent(entries, lifecycle("b", "failed"));
  const rows = project(entries);
  assert.deepEqual(rows.map(entry => [entry.wakeupId, entry.state]), [["a", "Cancelled"], ["b", "Scheduled"], ["b", "Failed"]]);
  assert.deepEqual(rows[2].wakeupRow?.sources.map(entry => entry.notificationId).filter(Boolean), ["notice-b"]);
  assert.equal(rows[2].wakeupRow?.sources.find(entry => entry.kind === "error")?.text, failure.message);
  assert.equal(project(appendEvent(entries, { ...failure, run_id: "unrelated" })).at(-1)?.kind, "error");
  const saved = snapshot("b");
  saved.wakeup_outcomes = [lifecycle("a", "cancelled"), lifecycle("b", "failed")];
  assert.deepEqual(project(fromHistory(saved)).filter(entry => entry.wakeupRow).map(entry => entry.state), ["Scheduled", "Failed"]);
  const cancelled = snapshot("a");
  cancelled.history = cancelled.history.slice(0, 2);
  cancelled.wakeup_outcomes = saved.wakeup_outcomes;
  assert.deepEqual(project(fromHistory(cancelled)).map(entry => entry.state), ["Cancelled"]);
});

test("reconnect before a tool history anchor keeps a single receipt and the firing at its own turn", () => {
  const saved = snapshot("timer");
  const fire = lifecycle("timer", "fired");
  const notification = notice("timer");
  let entries = schedule([], "timer");
  entries = appendEvent(entries, { event: "text_done", run_id: "request", text: "Waiting.", history_id: "3" });
  entries = appendEvent(appendEvent(entries, fire), notification);
  const active = { ...saved, active_run: { id: "fire-timer", status: "running", events: [fire, notification] },
    history: saved.history.slice(0, 4) };
  const resumed = applySnapshot({ entries }, active);
  const replay = applySnapshot(resumed, active);
  for (const state of [resumed, replay, applySnapshot(replay, saved)]) {
    const rows = project(state.entries);
    assert.deepEqual(rows.map(row => row.state || row.text), [
      "Scheduled", "Waiting.", "Fired", ...(state.activeRun ? [] : ["Checking now."]),
    ]);
    assert.equal(rows[0].wakeupRow?.sources[0].historyId, "1");
    assert.equal(rows[0].wakeupRow?.sources[0].id, entries[0].id);
    assert.equal(rows[2].wakeupRow?.sources.filter(entry => entry.notificationId).length, 1);
    assert.equal(rows[2].wakeupRow?.sources.filter(entry => entry.kind === "context").length, 1);
  }
});

test("early replay and missed events reconcile the firing boundary and the composer count", () => {
  const saved = snapshot("timer");
  const waiting = appendEvent(schedule([], "timer"), { event: "text_done", run_id: "request", text: "Waiting.", history_id: "3" });
  const fire = lifecycle("timer", "fired");
  const active = { ...saved, history: saved.history.slice(0, 3),
    active_run: { id: "fire-timer", status: "running", events: [fire, notice("timer")] } };
  assert.equal(pendingWakeups(waiting), 1);
  for (const entries of [waiting, appendEvent(waiting, fire)]) {
    const replay = applySnapshot({ entries }, active);
    assert.equal(pendingWakeups(replay.entries), 0);
    assert.equal(replay.entries.filter(entry => entry.kind === "wakeup").length, 1);
    assert.deepEqual(project(replay.entries).map(row => row.state || row.text), ["Scheduled", "Waiting.", "Fired"]);
  }
  assert.equal(pendingWakeups(applySnapshot({ entries: waiting }, saved).entries), 0);
  const cancelled = { ...saved, history: active.history, wakeup_outcomes: [lifecycle("timer", "cancelled")] };
  assert.equal(pendingWakeups(applySnapshot({ entries: waiting }, cancelled).entries), 0);
  delete saved.history[3].wakeup;
  assert.equal(pendingWakeups(applySnapshot({ entries: waiting }, saved).entries), 1);
});

test("legacy, mismatched and user-supplied evidence cannot prove a firing", () => {
  const saved = snapshot("timer");
  delete saved.history[3].wakeup;
  const raw = fromHistory(saved);
  const rows = project(appendEvent(raw, notice("timer")));
  assert.deepEqual(rows.map(entry => entry.kind), ["wakeup", "assistant", "context", "assistant", "notification"]);
  assert.equal(rows[0].state, "Scheduled");
  assert.equal(project(appendEvent(fromHistory(snapshot("timer")), { ...notice("timer"), run_id: "other" })).at(-1)?.kind, "notification");
  saved.history[1].content = JSON.stringify({ ...ack("timer"), root_session_id: "elsewhere" });
  assert.equal(project(fromHistory(saved))[0].kind, "tool");
  saved.history[3].source_verified = true;
  assert.equal(project(fromHistory(saved))[2].kind, "user");
});
