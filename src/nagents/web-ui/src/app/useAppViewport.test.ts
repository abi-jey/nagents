import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { trackAppViewport } from "./useAppViewport.js";

test("rotating a focused editor restores portrait geometry until Safari catches up", () => {
  const dom = new JSDOM("<main><textarea></textarea></main>");
  const { window } = dom;
  const element = window.document.querySelector("main")!;
  const input = element.querySelector("textarea")!;
  const viewport = Object.assign(new window.EventTarget(), { width: 440, height: 842, offsetTop: 0, scale: 1 });
  const height = () => element.style.getPropertyValue("--app-viewport-height");
  Object.assign(window, { innerWidth: 440, innerHeight: 842 });
  const cleanup = trackAppViewport(element, viewport as unknown as VisualViewport);
  try {
    input.focus();
    Object.assign(viewport, { height: 462, offsetTop: 36 });
    viewport.dispatchEvent(new window.Event("resize"));
    Object.assign(window, { innerWidth: 874, innerHeight: 362 });
    Object.assign(viewport, { width: 874, height: 138, offsetTop: 8 });
    window.dispatchEvent(new window.Event("resize"));
    assert.equal(height(), "138px");
    assert.ok(element.hasAttribute("data-short-viewport"));

    Object.assign(window, { innerWidth: 440, innerHeight: 842 });
    window.dispatchEvent(new window.Event("orientationchange"));
    assert.equal(height(), "462px");
    Object.assign(viewport, { width: 440, height: 76, offsetTop: 0 });
    viewport.dispatchEvent(new window.Event("resize"));
    assert.equal(height(), "462px");
    assert.equal(element.style.getPropertyValue("--app-viewport-top"), "36px");
    assert.equal(element.hasAttribute("data-short-viewport"), false);
    assert.equal(window.document.activeElement, input);

    viewport.height = 474;
    window.dispatchEvent(new window.Event("resize"));
    assert.equal(height(), "474px");
    assert.equal(element.style.getPropertyValue("--app-viewport-top"), "0px");
    cleanup();
    window.dispatchEvent(new window.Event("resize"));
    assert.equal(height(), "");
  } finally {
    window.close();
  }
});

test("app viewport follows keyboard resize and pan, ignores pinch zoom, and cleans up", () => {
  const dom = new JSDOM("<main></main>");
  try {
    const element = dom.window.document.querySelector("main")!;
    const viewportState = { height: 844, offsetTop: 0, scale: 1 };
    const target = new dom.window.EventTarget();
    Object.defineProperties(target, {
      height: { get: () => viewportState.height },
      offsetTop: { get: () => viewportState.offsetTop },
      scale: { get: () => viewportState.scale },
    });
    const viewport = target as unknown as VisualViewport;
    const dispatch = (event: "resize" | "scroll") => target.dispatchEvent(new dom.window.Event(event));
    const cleanup = trackAppViewport(element, viewport);

    assert.equal(element.style.getPropertyValue("--app-viewport-height"), "844px");
    assert.equal(element.style.getPropertyValue("--app-viewport-top"), "0px");

    viewportState.height = 520;
    dispatch("resize");
    assert.equal(element.style.getPropertyValue("--app-viewport-height"), "520px",
      "keyboard-driven visual viewport resizing updates the app height");

    viewportState.offsetTop = 136;
    dispatch("scroll");
    assert.equal(element.style.getPropertyValue("--app-viewport-top"), "136px",
      "visual viewport panning updates the app top offset");

    viewportState.scale = 1.5;
    viewportState.height = 420;
    viewportState.offsetTop = 220;
    dispatch("resize");
    dispatch("scroll");
    assert.equal(element.style.getPropertyValue("--app-viewport-height"), "520px",
      "pinch zoom does not overwrite the keyboard viewport height");
    assert.equal(element.style.getPropertyValue("--app-viewport-top"), "136px",
      "pinch zoom does not overwrite the panned viewport top");

    viewportState.scale = 1;
    viewportState.height = 844;
    viewportState.offsetTop = 0;
    dispatch("resize");
    assert.equal(element.style.getPropertyValue("--app-viewport-height"), "844px",
      "restoring the visual viewport returns the app to full height");
    assert.equal(element.style.getPropertyValue("--app-viewport-top"), "0px");

    cleanup();
    assert.equal(element.style.getPropertyValue("--app-viewport-height"), "");
    assert.equal(element.style.getPropertyValue("--app-viewport-top"), "");
    viewportState.height = 300;
    viewportState.offsetTop = 80;
    dispatch("resize");
    dispatch("scroll");
    assert.equal(element.style.getPropertyValue("--app-viewport-height"), "",
      "removed listeners do not update the element after cleanup");
    assert.equal(element.style.getPropertyValue("--app-viewport-top"), "");
  } finally {
    dom.window.close();
  }
});
