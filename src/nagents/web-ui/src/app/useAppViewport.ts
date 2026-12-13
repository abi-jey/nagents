import { useLayoutEffect, type RefObject } from "react";

/** Follow the visible screen when a mobile keyboard resizes or pans it. */
export function trackAppViewport(element: HTMLElement, viewport: VisualViewport): () => void {
  const view = element.ownerDocument.defaultView!;
  let portrait: { width: number; height: number; top: number; focus: Element | null } | undefined;
  let settle: number | undefined;
  const update = () => {
    // Pinch zoom must keep its normal browser panning and magnification.
    if (Math.abs(viewport.scale - 1) > 0.01) return;
    const { innerWidth: width, innerHeight } = view;
    const focus = element.ownerDocument.activeElement;
    let { height, offsetTop: top } = viewport;
    const previous = portrait?.width === width && portrait.focus === focus ? portrait : undefined;
    if (width < innerHeight || previous) {
      // Safari can keep the short landscape keyboard viewport after rotating
      // back, even after resize ends. Reuse only the same portrait editor's
      // geometry. A real short landscape viewport must remain keyboard-sized.
      if (height < Math.min(200, Math.max(width, innerHeight) / 3) || viewport.width > width + 1) {
        height = previous?.height ?? innerHeight;
        top = previous?.top ?? 0;
      } else {
        portrait = { width, height, top, focus };
      }
    }
    element.style.setProperty("--app-viewport-height", `${height}px`);
    element.style.setProperty("--app-viewport-top", `${top}px`);
    element.toggleAttribute("data-short-viewport", height < 240);
  };
  const resize = () => {
    update();
    // The final visual geometry can settle after the last Safari resize event.
    view.clearTimeout(settle);
    settle = view.setTimeout(update, 500);
  };
  view.addEventListener("resize", resize);
  view.addEventListener("orientationchange", resize);
  viewport.addEventListener("resize", resize);
  viewport.addEventListener("scroll", update);
  element.addEventListener("focusin", update);
  update();
  return () => {
    view.clearTimeout(settle);
    view.removeEventListener("resize", resize);
    view.removeEventListener("orientationchange", resize);
    viewport.removeEventListener("resize", resize);
    viewport.removeEventListener("scroll", update);
    element.removeEventListener("focusin", update);
    element.style.removeProperty("--app-viewport-height");
    element.style.removeProperty("--app-viewport-top");
    element.removeAttribute("data-short-viewport");
  };
}

export function useAppViewport(root: RefObject<HTMLDivElement | null>) {
  useLayoutEffect(() => {
    if (root.current && window.visualViewport) return trackAppViewport(root.current, window.visualViewport);
  }, [root]);
}
