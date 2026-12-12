import { memo, useEffect, useMemo, useRef, useState } from "react";
import { highlightCode } from "./codeHighlighting.js";

export interface CodeBlockProps {
  /** Visible heading and accessible name of the keyboard-scrollable code region. */
  label: string;
  /** Literal source, including all indentation and trailing whitespace. */
  text: string;
  /** Optional language name or alias; absent and unsupported names render as plain text. */
  language?: string;
}

/** Reusable code viewer. Load codeBlock.css once in the host application's entry point. */
export const CodeBlock = memo(function CodeBlock({ label, text, language = "" }: CodeBlockProps) {
  const content = useMemo(() => highlightCode(text, language), [text, language]);
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => { if (timer.current !== undefined) clearTimeout(timer.current); }, []);

  async function copy() {
    if (timer.current !== undefined) clearTimeout(timer.current);
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        setCopied("copied");
      } else {
        setCopied("failed");
      }
    } catch {
      setCopied("failed");
    }
    timer.current = setTimeout(() => setCopied("idle"), 1800);
  }

  return (
    <section className="code-block" data-language={language || undefined}>
      <header className="code-block-header">
        <h3>{label}</h3>
        <button
          type="button"
          className="code-block-copy"
          onClick={() => void copy()}
          aria-label={copied === "copied" ? `Copied ${label}` : copied === "failed" ? `Copy failed. Retry copying ${label}` : `Copy ${label}`}
          aria-live="polite"
        >
          {copied === "copied" ? "Copied" : copied === "failed" ? "Copy failed" : "Copy"}
        </button>
      </header>
      <pre tabIndex={0} role="region" aria-label={label}>
        <code>{content}</code>
      </pre>
    </section>
  );
});
