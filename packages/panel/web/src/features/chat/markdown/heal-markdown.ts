/**
 * Makes the Markdown of a message that is still being written safe to draw. The text arrives in pieces, so at any
 * moment a code block, a piece of inline code or a bold run may be open; drawn as it is, the whole tail of the message
 * would turn into code (or lose its bold) and then jump back when the closing mark arrives. Here the open mark is
 * closed for the drawing only: the stored text is never changed.
 */

const FENCE = /^ {0,3}(`{3,}|~{3,})/;

interface Fence {
  mark: string;
}

/** The fence still open at the end of the text, or `null`. */
function openFence(lines: readonly string[]): Fence | null {
  let open: Fence | null = null;
  for (const line of lines) {
    const found = FENCE.exec(line);
    if (found?.[1] === undefined) continue;
    const mark = found[1];
    if (open === null) open = { mark };
    else if (mark[0] === open.mark[0] && mark.length >= open.mark.length && line.trim() === mark) open = null;
  }
  return open;
}

/** Marks that open and close in pairs inside one paragraph, longest first. */
const PAIRED_MARKS = ["**", "__", "~~", "`"] as const;

/** Counts the occurrences of a mark in a paragraph, not counting a list bullet at the start of a line. */
function countMark(paragraph: string, mark: string): number {
  const body = paragraph
    .split("\n")
    .map((line) => line.replace(/^\s*[*-]\s+/, ""))
    .join("\n");
  let count = 0;
  for (let index = body.indexOf(mark); index >= 0; index = body.indexOf(mark, index + mark.length)) {
    count += 1;
  }
  return count;
}

export function healPartialMarkdown(text: string): string {
  if (text === "") return text;
  const lines = text.split("\n");
  const fence = openFence(lines);
  if (fence !== null) return `${text}${text.endsWith("\n") ? "" : "\n"}${fence.mark}`;
  const paragraph = text.slice(text.lastIndexOf("\n\n") + 1);
  let healed = text;
  for (const mark of PAIRED_MARKS) {
    // A single backtick inside a run of three or more belongs to a fence, not to inline code.
    if (mark === "`" && paragraph.includes("```")) continue;
    if (countMark(paragraph, mark) % 2 === 1) healed += mark;
  }
  return healed;
}
