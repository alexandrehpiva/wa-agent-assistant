import { useEffect, useRef, useState } from "react";
import { t } from "../../../i18n/pt-BR.js";
import { type Token, tokenize } from "./highlight.js";

/** How long "Copiado" stays on the button before it goes back to "Copiar". */
const COPIED_MS = 2000;

/** Writes to the clipboard; false when the browser does not allow it (no secure context, no permission). */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function TokenView({ token }: { token: Token }) {
  return <span className={token.kind === "plain" ? undefined : `tok-${token.kind}`}>{token.text}</span>;
}

/** A block of code with light highlighting and a button that copies it. */
export function CodeBlock({ code, language }: { code: string; language: string | null }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  async function copy() {
    const ok = await copyToClipboard(code);
    setState(ok ? "copied" : "failed");
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), COPIED_MS);
  }

  const tokens = tokenize(code, language);
  return (
    <figure className="chat-codeblock" aria-label={t.chat.md.codeBlock(language)}>
      <figcaption className="chat-code-head">
        <span className="chat-code-lang">{language ?? ""}</span>
        <button
          type="button"
          className="btn btn-quiet chat-code-copy"
          aria-label={t.chat.md.copyCode}
          onClick={() => void copy()}
        >
          {state === "copied" ? t.chat.md.copied : state === "failed" ? t.chat.md.copyFailed : t.chat.md.copy}
        </button>
      </figcaption>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a long line of code scrolls sideways and the keyboard must reach it */}
      <pre className="chat-code-body" tabIndex={0}>
        <code>
          {tokens.map((token, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the tokens are rebuilt from the text and never reorder
            <TokenView key={index} token={token} />
          ))}
        </code>
      </pre>
    </figure>
  );
}
