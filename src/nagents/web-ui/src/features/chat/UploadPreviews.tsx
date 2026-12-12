import type { UploadState } from "./uploads.js";

export function UploadPreviews({ state, remove, dismissError, disabled }: {
  state: UploadState;
  remove: (id: string) => void;
  dismissError?: () => void;
  disabled: boolean;
}) {
  if (!state.error && !state.items.length) return null;
  return <div className="upload-drafts" aria-label="Draft attachments">
    {state.error && <div className="upload-error" role="alert">
      <span>{state.error}</span>
      {dismissError && <button type="button" onClick={dismissError} aria-label="Dismiss attachment notice">Dismiss</button>}
    </div>}
    {state.items.map((item) => <section key={item.id} className="upload-draft">
      {item.url && <img src={item.url} alt={`Draft: ${item.name}`} />}
      <span>{item.name} · {item.type}</span>
      <span role="status">{item.status === "uploading" ? "Uploading draft…" : item.status === "ready" ? "Ready to send" : item.error}</span>
      <button type="button" disabled={disabled} onClick={() => remove(item.id)} aria-label={`Remove ${item.name}`}>Remove</button>
    </section>)}
  </div>;
}
