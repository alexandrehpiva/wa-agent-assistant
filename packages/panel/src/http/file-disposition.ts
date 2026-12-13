/**
 * What the panel lets a browser do with a downloaded chat file. The assistant already answers `attachment` for
 * everything but audio asked with `inline=1`; the panel does not rely on that. A file is rendered in the page's own
 * origin only when the owner's player asked for it (`inline=1`), the bytes are audio, and the assistant said `inline`.
 * Every other answer is forced to an attachment, whatever the assistant sent, so a file can never run as a page here.
 */
const ATTACHMENT = "attachment";
const INLINE = "inline";

/** The name of a header in the lower case form the panel keeps them in. */
const DISPOSITION = "content-disposition";
const TYPE = "content-type";

const isAudio = (contentType: string | undefined): boolean =>
  contentType !== undefined && /^audio\//i.test(contentType.trim());

/** The headers to answer with: the assistant's, with `content-disposition` corrected where the rule asks for it. */
export function withSafeDisposition(
  headers: Readonly<Record<string, string>>,
  inlineRequested: boolean,
): Record<string, string> {
  const sent = headers[DISPOSITION];
  const wantsInline = sent?.trim().toLowerCase().startsWith(INLINE) === true;
  const mayRender = inlineRequested && isAudio(headers[TYPE]) && wantsInline;
  if (mayRender) return { ...headers };
  // The file name the assistant gave (the parameters after the first `;`) is kept, whatever type it declared.
  const parameters = sent === undefined || !sent.includes(";") ? "" : sent.slice(sent.indexOf(";"));
  return { ...headers, [DISPOSITION]: `${ATTACHMENT}${parameters}` };
}
