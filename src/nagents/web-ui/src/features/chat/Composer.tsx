import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ComponentProps, MouseEvent, ReactNode, Ref } from "react";
import type { MessageDelivery } from "../../api/messages.js";
import { Icon } from "../../components/Icon.js";
import { commandMatches } from "./commands.js";
import type { SkillItem } from "./skills.js";

export interface ComposerVoiceRefs {
  presence: Ref<HTMLDivElement>;
  caption: Ref<HTMLDivElement>;
  controls: Ref<HTMLDivElement>;
  details: Ref<HTMLDivElement>;
}

function ComposerInput({ inputRef, ...props }: ComponentProps<"textarea"> & { inputRef: Ref<HTMLTextAreaElement> }) {
  const textarea = useRef<HTMLTextAreaElement>(null);
  function resize() {
    const element = textarea.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(160, Math.max(32, element.scrollHeight))}px`;
  }
  useLayoutEffect(resize, [props.value]);
  useLayoutEffect(() => {
    const element = textarea.current;
    if (!element) return;
    let width = element.getBoundingClientRect().width;
    const observer = new ResizeObserver(() => {
      const next = element.getBoundingClientRect().width;
      if (next !== width) { width = next; resize(); }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return <textarea {...props} ref={(element) => {
    textarea.current = element;
    if (typeof inputRef === "function") return inputRef(element);
    if (inputRef) inputRef.current = element;
  }} />;
}

export function Composer({
  inputRef,
  prompt,
  setPrompt,
  demo,
  disabled,
  canSubmit,
  running,
  submit,
  cancel,
  status,
  attachments,
  hasAttachments = false,
  attachmentTypes = [],
  addAttachments,
  attachmentsDisabled = disabled,
  submitting = false,
  stopping = false,
  voiceControl,
  voiceLayout = false,
  voiceRefs,
  skills = [],
  skillsLoading = false,
  skillsError = "",
  refreshSkills,
  recipient = "ngn",
  commandsEnabled = true,
  maxLength = 32000,
  deliveryEnabled = true,
  sendLabel = "Send",
}: {
  inputRef: Ref<HTMLTextAreaElement>;
  prompt: string;
  setPrompt: (value: string) => void;
  demo: boolean;
  disabled: boolean;
  canSubmit: boolean;
  running: boolean;
  submit: (delivery?: MessageDelivery) => void;
  cancel: () => void;
  status?: ReactNode;
  attachments?: ReactNode;
  hasAttachments?: boolean;
  attachmentTypes?: string[];
  addAttachments?: (files: File[]) => void;
  attachmentsDisabled?: boolean;
  submitting?: boolean;
  stopping?: boolean;
  voiceControl?: ReactNode;
  voiceLayout?: boolean;
  voiceRefs?: ComposerVoiceRefs;
  skills?: SkillItem[];
  skillsLoading?: boolean;
  skillsError?: string;
  refreshSkills?: () => void;
  recipient?: string;
  commandsEnabled?: boolean;
  maxLength?: number;
  deliveryEnabled?: boolean;
  sendLabel?: string;
}) {
  const form = useRef<HTMLFormElement>(null);
  const dragDepth = useRef(0);
  const [dragging, setDragging] = useState(false);
  const [touch, setTouch] = useState(() => typeof window !== "undefined" && !!window.matchMedia?.("(hover: none) and (pointer: coarse)").matches);
  useEffect(() => {
    const media = window.matchMedia?.("(hover: none) and (pointer: coarse)");
    if (!media) return;
    const update = () => setTouch(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  const apple = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || "");
  const queueShortcut = apple ? "⌘+Enter" : "Ctrl+Enter";
  // While work runs, a message steers the active turn by default; Ctrl/Cmd+Enter
  // (or Queue on touch) waits until the current work finishes instead.
  const delivering = running && deliveryEnabled && (!commandsEnabled || !prompt.trimStart().startsWith("/"));
  const deliveryChoices = touch && delivering;
  const canDrop = !!addAttachments && !attachmentsDisabled && attachmentTypes.length > 0;
  const ready = canSubmit && !submitting && !stopping && !!(prompt.trim() || hasAttachments);
  const keepFocus = (event: MouseEvent) => event.preventDefault();

  const [dismissed, setDismissed] = useState("");
  const [selection, setSelection] = useState({ prompt: "", index: 0 });
  const suggesting = commandsEnabled && !disabled && prompt !== dismissed && /^\/[A-Za-z0-9:_-]*$/.test(prompt);
  const matches = suggesting ? commandMatches(prompt, skills) : [];
  const selected = selection.prompt === prompt ? Math.min(selection.index, matches.length - 1) : 0;
  useLayoutEffect(() => {
    const element = form.current;
    if ((!voiceLayout && !touch) || !matches.length || !element) return;
    // Voice controls and the touch keyboard can leave little vertical space.
    // Keep suggestions inside the visible area above the composer.
    const update = () => {
      const top = element.getBoundingClientRect().top - (window.visualViewport?.offsetTop || 0);
      element.style.setProperty("--composer-menu-space", `${Math.max(44, Math.floor(top - 16))}px`);
    };
    const observer = new ResizeObserver(update);
    observer.observe(element);
    window.addEventListener("resize", update);
    window.visualViewport?.addEventListener("resize", update);
    update();
    return () => {
      observer.disconnect(); window.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("resize", update);
      element.style.removeProperty("--composer-menu-space");
    };
  }, [voiceLayout, touch, matches.length]);
  useLayoutEffect(() => {
    const command = matches[selected];
    if (command) document.getElementById(`slash-command-${command.name}`)?.scrollIntoView?.({ block: "nearest" });
  }, [prompt, selected, matches.length]);
  function choose(index: number) {
    const command = matches[index];
    if (!command) return;
    setPrompt(`/${command.name} `);
    setDismissed("");
    form.current?.querySelector("textarea")?.focus({ preventScroll: true });
  }
  return (
    <form
      ref={form}
      className={`chat-composer${voiceLayout ? " has-live-voice" : ""}${touch ? " has-touch-bar" : ""}${deliveryChoices ? " has-delivery-choices" : ""}${dragging ? " is-dragging" : ""}`}
      onPaste={(event) => {
        const files = [...event.clipboardData.files];
        if (files.length && addAttachments && !attachmentsDisabled) { event.preventDefault(); addAttachments(files); }
      }}
      onDragEnter={(event) => {
        if (!canDrop || !event.dataTransfer.types.includes("Files")) return;
        dragDepth.current++; setDragging(true);
      }}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = canDrop ? "copy" : "none";
      }}
      onDragLeave={() => {
        if (dragDepth.current > 0) dragDepth.current--;
        if (dragDepth.current === 0) setDragging(false);
      }}
      onDrop={(event) => {
        dragDepth.current = 0; setDragging(false);
        if (!event.dataTransfer.files.length) return;
        event.preventDefault();
        if (canDrop) addAttachments([...event.dataTransfer.files]);
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) submit(delivering ? "steer" : undefined);
      }}
    >
      {dragging && canDrop && <div className="composer-drop-hint" aria-hidden="true">Drop files to attach</div>}
      {suggesting && (!!matches.length || skillsLoading || skillsError) && <div className="slash-menu">
      {!!matches.length && <ul id="slash-commands" role="listbox" aria-label="Commands and skills">
        {matches.map((command, index) => <li key={command.name} role="presentation"><button type="button"
          id={`slash-command-${command.name}`} role="option" aria-selected={index === selected} tabIndex={-1}
          onPointerMove={event => { if (event.pointerType === "mouse" && selected !== index) setSelection({ prompt, index }); }}
          onPointerDown={event => event.preventDefault()} onClick={() => choose(index)}>
          <span className="slash-command-name"><code>/{command.name}</code>{command.skill && <span className="slash-kind">Skill</span>}</span><span className="slash-command-description">{command.description}</span>
        </button></li>)}
      </ul>}
      {(skillsLoading || skillsError) && <div className="slash-catalog-status"><span role="status">{skillsError || "Loading skills…"}</span>
        {!!skillsError && refreshSkills && <button type="button" onClick={refreshSkills}>Retry</button>}</div>}
      </div>}
      <div className="composer-exchange">
      <div className="composer-voice-presence" ref={voiceRefs?.presence} hidden={!voiceLayout} />
      <div className="composer-writing">
      <div className="composer-voice-caption" ref={voiceRefs?.caption} hidden={!voiceLayout} />
      <label htmlFor="composer" className="sr-only">
        Message {recipient}
      </label>
      <ComposerInput
        inputRef={inputRef}
        id="composer"
        aria-haspopup={commandsEnabled ? "listbox" : undefined}
        aria-describedby="composer-help"
        aria-autocomplete={commandsEnabled ? "list" : undefined}
        aria-controls={matches.length ? "slash-commands" : undefined}
        aria-activedescendant={matches[selected] ? `slash-command-${matches[selected].name}` : undefined}
        placeholder={
          !commandsEnabled ? `Message ${recipient}…` : demo
            ? "Ask about the workspace, or try 'demo approval'..."
            : touch ? "What should we work on?" : "What should we work on? Type / for commands"
        }
        value={prompt}
        maxLength={maxLength}
        rows={1}
        enterKeyHint={touch ? "enter" : "send"}
        disabled={disabled}
        onChange={(event) => { setDismissed(""); setPrompt(event.target.value); }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          // Touch Return is always a newline, even while suggestions are open.
          if (touch && event.key === "Enter" && !event.ctrlKey && !event.metaKey) return;
          if (suggesting && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
            if (event.key === "Escape") { event.preventDefault(); setDismissed(prompt); return; }
            if (matches.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
              event.preventDefault();
              setSelection({ prompt, index: (selected + (event.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length });
              return;
            }
            if (matches.length && (event.key === "Tab" || (event.key === "Enter" && prompt !== `/${matches[selected]?.name}`))) { event.preventDefault(); choose(selected); return; }
          }
          if (
            event.key === "Enter" &&
            !event.shiftKey &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault();
            if (ready) submit(delivering ? event.ctrlKey || event.metaKey ? "queue" : "steer" : undefined);
          }
        }}
      />
      </div>
      </div>
      {attachments}
      <div className="composer-bottom">
        <div className="composer-tools">
        {touch && commandsEnabled && <button type="button" className="composer-command-key" aria-label="Commands and skills" disabled={disabled}
          onMouseDown={keepFocus} onClick={() => {
            setDismissed("");
            setPrompt(prompt.startsWith("/") ? prompt : `/${prompt}`);
            form.current?.querySelector("textarea")?.focus({ preventScroll: true });
          }}> / </button>}
        {!!attachmentTypes.length && <label className="attachment-picker"><Icon name="paperclip" size={17} /><span>Attach</span>
          <input type="file" aria-label="Attach files" multiple accept={attachmentTypes.join(",")} disabled={attachmentsDisabled}
            onChange={(event) => { addAttachments?.([...event.currentTarget.files || []]); event.currentTarget.value = ""; }} />
        </label>}
        {voiceControl}
        <div className="composer-voice-controls" ref={voiceRefs?.controls} hidden={!voiceLayout} />
        </div>
        {status}
        <span id="composer-help" className="sr-only">{touch ? deliveryEnabled
          ? "Return adds a new line. Use Send, or Steer after current tools and Queue after current work."
          : `Return adds a new line. Use ${sendLabel} to submit.`
          : delivering ? `Enter steers the current work. ${queueShortcut} queues after it. Shift+Enter for a new line.`
          : "Enter to submit. Shift+Enter for a new line."}{commandsEnabled && " Type / for commands; use arrows and Tab to choose. Escape closes suggestions."}</span>
        {running && (
          <button type="button" className="cancel" onMouseDown={touch ? keepFocus : undefined} onClick={cancel} disabled={stopping} aria-label="Stop run">
            {stopping ? "Stopping…" : "Stop run"}
          </button>
        )}
        {deliveryChoices && <button type="button" className="composer-queue" disabled={!ready}
          title="Wait until current work finishes" onMouseDown={keepFocus} onClick={() => { if (ready) submit("queue"); }}>Queue</button>}
        {delivering && !touch && <span className="composer-delivery-hint" aria-hidden="true"><kbd>Enter</kbd> steers · <kbd>{queueShortcut}</kbd> queues</span>}
        <button
          type="submit"
          className="primary"
          disabled={!ready}
          onMouseDown={touch ? keepFocus : undefined}
          title={delivering ? `Steer after current tools finish, without interrupting${touch ? "" : ` (Enter). ${queueShortcut} queues after current work`}`
            : sendLabel === "Queue" ? "Queue message" : "Send message"}
        >
          {submitting ? "Sending…" : delivering ? "Steer" : sendLabel}
        </button>
        {deliveryChoices && <span className="composer-delivery-help">Steer after current tools · Queue after current work</span>}
      </div>
      <div className="composer-voice-details" ref={voiceRefs?.details} hidden={!voiceLayout} />
    </form>
  );
}
