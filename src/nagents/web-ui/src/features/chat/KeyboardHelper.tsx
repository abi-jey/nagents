import type { MessageDelivery } from "../../api/messages.js";
import { Icon } from "../../components/Icon.js";

/** A sibling of the message form, in the space directly above the keyboard. */
export function KeyboardHelper({ touch, steer, queueShortcut, hasDraft, ready, submitting, submit }: {
  touch: boolean;
  steer: boolean;
  queueShortcut: string;
  hasDraft: boolean;
  ready: boolean;
  submitting: boolean;
  submit: (delivery?: MessageDelivery) => void;
}) {
  function action(mode: MessageDelivery, label: string, description: string, shortcut: string) {
    return <button type="button" aria-label={label} aria-description={description} title={description}
      disabled={!ready} onMouseDown={event => event.preventDefault()}
      onClick={() => { if (ready) submit(steer ? mode : undefined); }}>
      {touch && <Icon name={mode === "queue" ? "clock" : "branch"} />}
      <span>{label}{touch && <small>{description}</small>}</span>
      {!touch && <kbd>{shortcut}</kbd>}
    </button>;
  }
  return <div className="keyboard-helper" role="group" aria-label="Keyboard helper"
    aria-busy={submitting || undefined} data-empty={!hasDraft || undefined}>
    {action("queue", "Queue", steer ? "After this run" : "Add to queue", steer ? queueShortcut : "Enter")}
    {steer && action("steer", "Steer", "After current tools", "Enter")}
  </div>;
}
