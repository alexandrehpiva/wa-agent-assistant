import {
  Children,
  type ComponentProps,
  isValidElement,
  memo,
  type ReactElement,
  type ReactNode,
  useMemo,
} from "react";
import ReactMarkdown, { type Components, defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { t } from "../../../i18n/pt-BR.js";
import { CodeBlock } from "./CodeBlock.js";
import { healPartialMarkdown } from "./heal-markdown.js";
import { linkDestination, ownChatImageSrc, safeLinkHref } from "./safe-urls.js";

/**
 * The Markdown of an assistant message, drawn as React elements. There is no raw HTML (react-markdown draws the HTML
 * of a message as text, and nothing here turns it back into elements), no `dangerouslySetInnerHTML`, links go only to
 * https, http and mailto in a new tab, and an image loads only when it is one of the chat's own files.
 */

const LANGUAGE_CLASS = /(?:^|\s)language-([\w+#.-]+)/;

/** The text of the code element a fenced block holds. */
function textOf(node: ReactNode): string {
  return Children.toArray(node)
    .map((child) => {
      if (typeof child === "string" || typeof child === "number") return String(child);
      if (isValidElement(child)) return textOf((child.props as { children?: ReactNode }).children);
      return "";
    })
    .join("");
}

function Pre({ children }: ComponentProps<"pre">) {
  const only = Children.toArray(children)[0];
  const element = isValidElement(only)
    ? (only as ReactElement<{ className?: string; children?: ReactNode }>)
    : null;
  const language = LANGUAGE_CLASS.exec(element?.props.className ?? "")?.[1] ?? null;
  const code = textOf(element?.props.children ?? children).replace(/\n$/, "");
  return <CodeBlock code={code} language={language} />;
}

function Anchor({ href, children }: ComponentProps<"a">) {
  // `urlTransform` already dropped every address that is not an allowed link, so a missing `href` is plain text.
  if (href === undefined || href === "") return <span>{children}</span>;
  return (
    <>
      <a href={href} target="_blank" rel="noopener noreferrer" className="chat-link">
        {children}
      </a>
      <span className="chat-link-host"> ({linkDestination(href)})</span>
    </>
  );
}

function Picture({ src, alt }: ComponentProps<"img">) {
  const own = typeof src === "string" ? ownChatImageSrc(src, window.location.origin) : null;
  if (own === null) {
    return (
      <span className="chat-image-blocked">
        {alt === undefined || alt === "" ? t.chat.md.externalImage : t.chat.md.externalImageNamed(alt)}
      </span>
    );
  }
  return <img className="chat-md-image" src={own} alt={alt ?? ""} loading="lazy" />;
}

function Table({ children }: ComponentProps<"table">) {
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: a table wider than the bubble scrolls, and the keyboard must reach it
    <section className="chat-table-wrap" aria-label={t.chat.md.tableRegion} tabIndex={0}>
      <table>{children}</table>
    </section>
  );
}

function Heading({ children }: ComponentProps<"h1">) {
  return <h4 className="chat-md-heading">{children}</h4>;
}

function Checkbox({ checked }: ComponentProps<"input">) {
  return <input type="checkbox" checked={checked === true} disabled readOnly />;
}

const components: Components = {
  pre: Pre,
  a: Anchor,
  img: Picture,
  table: Table,
  input: Checkbox,
  h1: Heading,
  h2: Heading,
  h3: Heading,
  h4: Heading,
  h5: Heading,
  h6: Heading,
};

/** Links go through the allowed schemes; an image address passes as it is and the image component decides. */
function urlTransform(url: string, key: string): string | undefined {
  if (key === "src") return url;
  if (key === "href") return safeLinkHref(url) ?? undefined;
  return defaultUrlTransform(url);
}

const REMARK_PLUGINS = [remarkGfm];

function MarkdownTextView({ text, streaming }: { text: string; streaming: boolean }) {
  const source = useMemo(() => (streaming ? healPartialMarkdown(text) : text), [text, streaming]);
  return (
    <div className="chat-body chat-md">
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components} urlTransform={urlTransform}>
        {source}
      </ReactMarkdown>
    </div>
  );
}

export const MarkdownText = memo(MarkdownTextView);
