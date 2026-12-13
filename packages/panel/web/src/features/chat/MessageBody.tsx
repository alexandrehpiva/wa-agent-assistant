import { MarkdownText } from "./markdown/MarkdownText.js";

interface Props {
  text: string;
  /** The assistant writes Markdown; what the owner types is shown as it was typed, with its line breaks. */
  markdown?: boolean;
  /** The text is still being written: an open code block or bold run is closed for the drawing only. */
  streaming?: boolean;
}

/**
 * The text of a message, and the one place that decides how it is drawn. The assistant's text is Markdown in React
 * elements without raw HTML (see `MarkdownText`); the owner's text is plain.
 */
export function MessageBody({ text, markdown = true, streaming = false }: Props) {
  if (!markdown) return <p className="chat-body">{text}</p>;
  return <MarkdownText text={text} streaming={streaming} />;
}
