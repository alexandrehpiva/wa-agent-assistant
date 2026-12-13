/**
 * Which addresses a Markdown message may link to or load. The check reads only the structure of the address (its
 * scheme and, for the chat's own files, its path): it never tries to understand the words around it.
 */

/** The schemes a link may use. Everything else (`javascript:`, `data:`, `vbscript:`, `file:`, ...) is dropped. */
const LINK_SCHEMES: ReadonlySet<string> = new Set(["https:", "http:", "mailto:"]);

/** The folder the chat's own files are served from; an image under it loads, any other image does not. */
export const CHAT_FILES_PATH = "/api/chat/files/";

/**
 * The address of a link, or `null` when it must not become a link. Only an absolute address with an allowed scheme
 * passes: a relative or protocol-relative one (`//host/path`) cannot be told apart from a trick, so it is dropped.
 */
export function safeLinkHref(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  return LINK_SCHEMES.has(parsed.protocol) ? parsed.href : null;
}

/** What to show next to a link so the owner sees where it goes: the host of a web address, the mailbox of an e-mail. */
export function linkDestination(href: string): string {
  try {
    const parsed = new URL(href);
    if (parsed.protocol === "mailto:") return parsed.pathname;
    return parsed.host;
  } catch {
    return "";
  }
}

/**
 * The path of an image of the chat itself (`/api/chat/files/<id>`, optionally `?inline=1`) as a same-origin address, or
 * `null` for anything else (an external image, a `data:` image, a path outside the chat's files).
 */
export function ownChatImageSrc(value: string, origin: string): string | null {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed, origin);
  } catch {
    return null;
  }
  if (parsed.origin !== origin) return null;
  if (!parsed.pathname.startsWith(CHAT_FILES_PATH) || parsed.pathname.length === CHAT_FILES_PATH.length) {
    return null;
  }
  return `${parsed.pathname}${parsed.search}`;
}
