import { Icon } from "../../components/Icon.js";
import type { UploadState } from "./uploads.js";

export function UploadPreviews({ state, remove, dismissError, disabled }: {
  state: UploadState;
  remove: (id: string) => void;
  dismissError?: () => void;
  disabled: boolean;
}) {
  if (!state.error && !state.items.length) return null;
  return <div className="upload-drafts" role="group" aria-label="Draft attachments">
    {state.error && <div className="upload-error" role="alert">
      <span>{state.error}</span>
      {dismissError && <button type="button" onClick={dismissError} aria-label="Dismiss attachment notice">Dismiss</button>}
    </div>}
    {state.items.map(item => {
      // Keep distinguishing suffixes (e.g. screenshot numbers) visible when space is tight.
      const name = Array.from(item.name);
      return <section key={item.id} className="upload-draft" data-status={item.status}>
        {item.url ? <img src={item.url} alt="" /> : <Icon name="file-read" size={20} />}
        <div>
          <bdi title={item.name}><span>{name.slice(0, -10).join("")}</span>{name.slice(-10).join("")}</bdi>
          <span role="status">{item.status === "error" ? item.error :
            `${item.type.split("/").at(-1)?.toUpperCase()} · ${item.status === "ready" ? "Ready to send" : "Uploading…"}`}</span>
        </div>
        <button type="button" className="icon-button" disabled={disabled} onClick={() => remove(item.id)}
          title={`Remove ${item.name}`} aria-label={`Remove ${item.name}`}><Icon name="close" size={16} /></button>
      </section>;
    })}
  </div>;
}
