import { useLayoutEffect, useMemo, useSyncExternalStore, type SetStateAction } from "react";
import { SessionDrafts } from "./drafts.js";

const storageKey = "ngn.chat-drafts.v1";

export function clearTabDrafts() {
  try { window.sessionStorage.removeItem(storageKey); } catch { /* Storage may be disabled. */ }
}

function restoreDrafts(scope?: string) {
  const drafts = new SessionDrafts();
  if (!scope) return drafts;
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(storageKey) || "null");
    if (saved?.scope === scope && Array.isArray(saved.texts)) {
      for (const pair of saved.texts) {
        if (!Array.isArray(pair)) continue;
        const [id, text] = pair;
        if (typeof id === "string" && id && typeof text === "string" && text) drafts.set(id, text);
      }
    }
  } catch { /* A blocked or malformed cache must not prevent editing. */ }
  return drafts;
}

export function useSessionDraft(sessionId: string, scope?: string) {
  const drafts = useMemo(() => restoreDrafts(scope), [scope]);
  useLayoutEffect(() => {
    if (!scope) return;
    const save = () => {
      const texts = drafts.texts();
      if (!texts.length) return clearTabDrafts();
      try { window.sessionStorage.setItem(storageKey, JSON.stringify({ scope, texts })); }
      catch { clearTabDrafts(); } // Never revive a stale snapshot after a quota failure.
    };
    save();
    return drafts.subscribe(save);
  }, [scope, drafts]);
  const read = () => drafts.get(sessionId);
  // Missing-root drafts are also visible through recovery UI, so changes to any
  // tab-local draft must refresh the owner even when the current text is unchanged.
  useSyncExternalStore(drafts.subscribe, drafts.version, drafts.version);
  const draft = read();

  function setPrompt(update: SetStateAction<string>) {
    drafts.set(sessionId, typeof update === "function" ? update(read().text) : update);
  }

  return { drafts, prompt: draft.text, setPrompt };
}
