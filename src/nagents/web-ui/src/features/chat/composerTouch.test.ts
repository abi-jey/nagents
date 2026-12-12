import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { Composer } from "./Composer.js";

for (const touch of [true, false]) test(`composer delivery actions on ${touch ? "touch" : "desktop"}`, async () => {
  const dom = new JSDOM("<div id='root'></div>");
  Object.assign(dom.window.HTMLElement.prototype, { attachEvent() {}, detachEvent() {} });
  Object.assign(dom.window, { matchMedia: () => ({ matches: touch, addEventListener() {}, removeEventListener() {} }) });
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class { observe() {} disconnect() {} } });
  const container = dom.window.document.getElementById("root")!, root = createRoot(container);
  const sent: (string | undefined)[] = [];
  let stopped = 0;
  const props: ComponentProps<typeof Composer> = { inputRef: null, prompt: "change direction", setPrompt() {},
    demo: false, disabled: false, canSubmit: true, running: true,
    submit: delivery => { sent.push(delivery); }, cancel: () => { stopped++; } };
  const render = () => act(async () => root.render(createElement(Composer, props)));
  try {
    await render();
    const input = container.querySelector("textarea")!;
    const helper = () => container.querySelector<HTMLElement>('[role="group"][aria-label="Keyboard helper"]');
    const option = (name: string) => helper()?.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
    assert.equal(input.placeholder, touch ? "What should we work on?" : "What should we work on? Type / for commands");
    assert.equal(container.querySelector('button[aria-label="Commands and skills"]'), null);
    assert.equal(input.form!.nextElementSibling, helper(), "the keyboard helper sits below the form");
    assert.equal(input.form!.querySelector('button[type="submit"]'), null, "the form has no duplicate delivery action");
    assert.ok(input.form!.querySelector('button[aria-label="Stop run"]'));
    assert.ok(option("Queue") && option("Steer"));
    const enter = new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => { input.focus(); input.dispatchEvent(enter); });
    assert.equal(enter.defaultPrevented, !touch);
    assert.deepEqual(sent, touch ? [] : ["steer"], "Enter steers the active turn by default");
    assert.equal(input.getAttribute("enterkeyhint"), touch ? "enter" : "send");
    if (touch) {
      const queue = option("Queue")!;
      assert.match(queue.textContent!, /After this run/);
      assert.match(option("Steer")!.textContent!, /After current tools/);
      const down = new dom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true });
      queue.dispatchEvent(down);
      assert.equal(down.defaultPrevented, true);
      assert.equal(dom.window.document.activeElement, input);
      await act(async () => { queue.click(); });
      await act(async () => { option("Steer")!.click(); });
      assert.deepEqual(sent, ["queue", "steer"]);
      assert.equal(stopped, 0, "Neither delivery action cancels current work");
      props.submitting = true; await render();
      assert.equal(option("Queue")!.disabled, true);
      assert.equal(option("Steer")!.disabled, true);
      props.submitting = false; props.prompt = "  "; await render();
      assert.equal(option("Queue")!.disabled, true);
      assert.equal(option("Steer")!.disabled, true);
      props.hasAttachments = true; await render();
      assert.equal(option("Queue")!.disabled, false);
      assert.equal(option("Steer")!.disabled, false);
      props.hasAttachments = false; props.running = false; await render();
      assert.equal(helper(), null);
      assert.equal(container.querySelector('button[type="submit"]')!.textContent, "Send");
      props.running = true; props.deliveryEnabled = false; await render();
      assert.equal(helper(), null);
      props.sendLabel = "Queue"; props.prompt = "Next turn"; await render();
      assert.equal(option("Steer"), null, "queue-only runtimes cannot steer");
      assert.equal(input.form!.querySelector('button[type="submit"]'), null);
      await act(async () => { option("Queue")!.click(); });
      assert.deepEqual(sent, ["queue", "steer", undefined], "queue-only uses normal admission");
      props.sendLabel = "Send"; props.deliveryEnabled = true; props.prompt = "/mod"; await render();
      assert.equal(container.querySelector('[role="listbox"] [role="option"] code')?.textContent, "/model");
      const returnInSuggestions = new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      await act(async () => { input.dispatchEvent(returnInSuggestions); });
      assert.equal(returnInSuggestions.defaultPrevented, false, "Touch Return must not select a command or send");
      assert.deepEqual(sent, ["queue", "steer", undefined]);
      assert.equal(helper(), null, "Commands use their existing dispatch path");
      assert.ok(container.querySelector("form")!.style.getPropertyValue("--composer-menu-space"), "Touch suggestions are constrained above the keyboard");
      props.prompt = "Unsent follow-up"; await render();
      const stop = input.form!.querySelector<HTMLButtonElement>('[aria-label="Stop run"]')!;
      input.focus();
      const press = new dom.window.MouseEvent("pointerdown", { bubbles: true, cancelable: true });
      stop.dispatchEvent(press);
      assert.equal(press.defaultPrevented, true);
      await act(async () => { stop.click(); });
      props.running = false; await render();
      assert.equal(stopped, 1);
      assert.equal(dom.window.document.activeElement, input);
      assert.equal(input.value, "Unsent follow-up");
      assert.equal(helper(), null);
    } else {
      assert.equal(option("Steer")!.querySelector("kbd")?.textContent, "Enter");
      assert.match(option("Queue")!.querySelector("kbd")!.textContent!, /^(Ctrl|⌘)\+Enter$/);
      const queue = new dom.window.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true });
      await act(async () => { input.dispatchEvent(queue); });
      assert.equal(queue.defaultPrevented, true);
      assert.deepEqual(sent, ["steer", "queue"], "Ctrl+Enter queues after current work");
      await act(async () => { option("Queue")!.click(); option("Steer")!.click(); });
      assert.deepEqual(sent, ["steer", "queue", "queue", "steer"]);
      props.running = false; await render();
      assert.equal(helper(), null);
      const idle = new dom.window.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true });
      await act(async () => { input.dispatchEvent(idle); });
      assert.deepEqual(sent, ["steer", "queue", "queue", "steer", undefined], "Idle Enter keeps the ordinary send path");
      assert.equal(container.querySelector('button[type="submit"]')!.textContent, "Send");
      assert.equal(stopped, 0);
    }
  } finally {
    await act(async () => root.unmount()); dom.window.close();
    for (const name of ["window", "document", "IS_REACT_ACT_ENVIRONMENT", "ResizeObserver"]) {
      if (previous[name]) Object.defineProperty(globalThis, name, previous[name]); else Reflect.deleteProperty(globalThis, name);
    }
  }
});
