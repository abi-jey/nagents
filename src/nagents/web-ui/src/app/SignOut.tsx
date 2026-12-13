import { useState } from "react";
import { clearTabDrafts } from "../features/chat/useSessionDraft.js";

export function SignOut() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  async function signOut() {
    setPending(true);
    setError(false);
    try {
      const response = await fetch("/oauth2/logout", { method: "POST", referrerPolicy: "same-origin" });
      if (!response.ok && response.status !== 401) throw new Error();
      clearTabDrafts();
      window.location.replace("/oauth2/signed-out");
    } catch {
      setPending(false);
      setError(true);
    }
  }
  return <button className="sign-out" type="button" aria-live="polite" disabled={pending} onClick={() => void signOut()}>{error ? "Retry sign out" : "Sign out"}</button>;
}
