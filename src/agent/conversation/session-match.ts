/**
 * Sessions by name. Two uses, both STRUCTURAL:
 * - `matchSessions`: resolves the name or id the MODEL passed to a tool (full id, id prefix, exact name without
 *   accents or case, nickname, or a fragment that only one name contains); when in doubt, `ambiguous` with up to three.
 * - `literalMentions`: the sessions whose full name, nickname or id appears LITERALLY in the owner's message. It is
 *   the fact a tainted run needs to write to a session: the target came from the owner's words.
 * No phonetic key, no stop-word list, no verbs: tolerance to voice errors ("Atla" for "Atlas") is the model's job,
 * since it sees the catalog and passes the right name.
 */
import { t } from "../../i18n/index.js";
import { containsPhrase, containsWordsInOrder, normalizeText } from "./text.js";

export interface SessionRef {
  id: string;
  /** Already sanitized name (no block markers). */
  name: string;
  /** Daemon note shown next to the card option ("closed, last activity 12/11"). */
  hint?: string;
  /** The fixed option "send to the maintenance session to investigate the case". */
  investigate?: boolean;
}

export type MatchResult =
  | { status: "found"; id: string; name: string }
  | { status: "none" }
  | { status: "ambiguous"; names: string[]; candidates: SessionRef[] };

/** Active nicknames: normalized nickname text to session ids. */
export type AliasLookup = (normalizedAlias: string) => readonly string[];

/** Maximum number of candidates returned in an ambiguous answer. */
export const MAX_CANDIDATES = 3;
/** Shortest name fragment accepted in the fragment search. */
const MIN_FRAGMENT_CHARS = 3;
/** Shortest accepted id prefix. */
const MIN_ID_PREFIX = 8;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_PREFIX = /^[0-9a-f-]{8,36}$/i;

function ambiguous(refs: readonly SessionRef[]): MatchResult {
  const top = refs.slice(0, MAX_CANDIDATES);
  return { status: "ambiguous", names: top.map((r) => r.name), candidates: [...top] };
}

function one(refs: readonly SessionRef[]): MatchResult | null {
  if (refs.length === 1) return { status: "found", ...(refs[0] as SessionRef) };
  if (refs.length > 1) return ambiguous(refs);
  return null;
}

/** The list comes newest first; the order of the ambiguous candidates respects it. */
export function matchSessions(
  query: string,
  sessions: readonly SessionRef[],
  aliases: AliasLookup = () => [],
): MatchResult {
  const wanted = query.trim();
  if (wanted === "" || sessions.length === 0) return { status: "none" };
  if (UUID.test(wanted)) {
    const byId = sessions.find((s) => s.id.toLowerCase() === wanted.toLowerCase());
    return byId ? { status: "found", id: byId.id, name: byId.name } : { status: "none" };
  }
  if (ID_PREFIX.test(wanted) && wanted.replace(/-/g, "").length >= MIN_ID_PREFIX) {
    const hit = one(sessions.filter((s) => s.id.toLowerCase().startsWith(wanted.toLowerCase())));
    if (hit) return hit;
  }
  const normalized = normalizeText(wanted);
  if (normalized === "") return { status: "none" };
  const exact = one(sessions.filter((s) => normalizeText(s.name) === normalized));
  if (exact) return exact;
  const aliased = one(sessions.filter((s) => aliases(normalized).includes(s.id.toLowerCase())));
  if (aliased) return aliased;
  if (normalized.length < MIN_FRAGMENT_CHARS) return { status: "none" };
  const fragment = one(sessions.filter((s) => containsPhrase(normalizeText(s.name), normalized)));
  return fragment ?? { status: "none" };
}

/** Shortest name fragment that counts as a name written by the owner (normalized characters, spaces count). */
export const PARTIAL_NAME_MIN_CHARS = 10;
/** Smallest number of consecutive whole words of the name in a partial fragment. */
export const PARTIAL_NAME_MIN_WORDS = 2;

/** Fragments of consecutive whole words of the (already normalized) name that meet the minimums, longest first. */
function nameFragments(normalizedName: string): string[] {
  const words = normalizedName.split(" ").filter((w) => w !== "");
  const out: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    for (let j = i + PARTIAL_NAME_MIN_WORDS; j <= words.length; j += 1) {
      if (i === 0 && j === words.length) continue; // the full name is covered by the full-name rule
      const fragment = words.slice(i, j).join(" ");
      if (fragment.length >= PARTIAL_NAME_MIN_CHARS) out.push(fragment);
    }
  }
  return out.sort((a, b) => b.length - a.length);
}

/**
 * The session whose name the owner wrote IN PART. It only counts if: the owner's text contains, as consecutive whole
 * words (without accents or case), a fragment of the name with at least `PARTIAL_NAME_MIN_WORDS` words and
 * `PARTIAL_NAME_MIN_CHARS` characters; that fragment does not appear in the name of any other active session; and
 * only ONE session has such a fragment in the text. Two or more = none counts (the daemon asks with the card).
 * Structural: only characters, no word of any language weighs.
 */
export function partialMention(text: string, sessions: readonly SessionRef[]): SessionRef | null {
  const normalized = normalizeText(text);
  if (normalized === "") return null;
  const names = sessions.map((ref) => ({ ref, name: normalizeText(ref.name) }));
  const hits: SessionRef[] = [];
  for (const { ref, name } of names) {
    const fragment = nameFragments(name).find(
      (f) =>
        containsPhrase(normalized, f) && !names.some((o) => o.ref.id !== ref.id && containsPhrase(o.name, f)),
    );
    if (fragment !== undefined) hits.push(ref);
  }
  return hits.length === 1 ? (hits[0] as SessionRef) : null;
}

/**
 * Any words of the owner's text accepted between two consecutive words of the FULL NAME. Voice transcription inserts
 * words ("MCP, for the WhatsApp Web" for the name "MCP for WhatsApp Web"); the position is counted, never which word
 * it is (no article list). Only the full name gets this slack: in 2-word fragments it matched names taken from the
 * first request of a session ("SendMessage to session ..." with "to the session").
 */
export const FULL_NAME_MAX_GAP_WORDS = 1;

/**
 * The full name written with slack (`FULL_NAME_MAX_GAP_WORDS` arbitrary word between two consecutive words of the
 * name, in the same order). It only counts for a name that meets the partial-fragment minimums
 * (`PARTIAL_NAME_MIN_WORDS` words and `PARTIAL_NAME_MIN_CHARS` characters) and that does not fit, with the same slack,
 * in the name of any other catalog session; two such sessions = both are cited and the model still needs to pick one
 * of them, the daemon does not choose.
 */
function spacedFullNameMentions(normalizedText: string, sessions: readonly SessionRef[]): SessionRef[] {
  const names = sessions.map((ref) => ({ ref, name: normalizeText(ref.name) }));
  return names
    .filter(
      ({ ref, name }) =>
        name.length >= PARTIAL_NAME_MIN_CHARS &&
        name.split(" ").length >= PARTIAL_NAME_MIN_WORDS &&
        containsWordsInOrder(normalizedText, name, FULL_NAME_MAX_GAP_WORDS) &&
        !names.some(
          (o) => o.ref.id !== ref.id && containsWordsInOrder(o.name, name, FULL_NAME_MAX_GAP_WORDS),
        ),
    )
    .map(({ ref }) => ref);
}

/**
 * Sessions cited LITERALLY in the owner's text: the full name (without accents, case or punctuation, as a sequence of
 * words; also with an arbitrary word between two of the name's words, `spacedFullNameMentions`), an active nickname,
 * the id (whole or an 8+ prefix) or a fragment of the name that only one session has (`partialMention`). If a found
 * name is inside another found name, the longer one stays ("Test session" and "test").
 */
export function literalMentions(
  text: string,
  sessions: readonly SessionRef[],
  aliasesOf: (sessionId: string) => readonly string[] = () => [],
): SessionRef[] {
  const normalized = normalizeText(text);
  if (normalized === "") return [];
  const lower = text.toLowerCase();
  const hits: { ref: SessionRef; phrase: string }[] = [];
  for (const ref of sessions) {
    const id = ref.id.toLowerCase();
    if (lower.includes(id) || lower.includes(id.slice(0, MIN_ID_PREFIX))) {
      hits.push({ ref, phrase: id });
      continue;
    }
    const alias = aliasesOf(id).find((a) => containsPhrase(normalized, a));
    if (alias !== undefined) {
      hits.push({ ref, phrase: alias });
      continue;
    }
    const full = normalizeText(ref.name);
    if (full.length >= MIN_FRAGMENT_CHARS && containsPhrase(normalized, full))
      hits.push({ ref, phrase: full });
  }
  for (const spaced of spacedFullNameMentions(normalized, sessions))
    if (!hits.some((h) => h.ref.id === spaced.id))
      hits.push({ ref: spaced, phrase: normalizeText(spaced.name) });
  const partial = partialMention(text, sessions);
  if (partial && !hits.some((h) => h.ref.id === partial.id))
    hits.push({ ref: partial, phrase: normalizeText(partial.name) });
  return hits
    .filter(
      (h) => !hits.some((o) => o !== h && o.phrase.length > h.phrase.length && o.phrase.includes(h.phrase)),
    )
    .map((h) => h.ref);
}

/**
 * Name of a session with no title, no AI title and no first request. A plain generic word would match any owner
 * message (a card with a generic option); carrying the id prefix means it only matches if the owner writes the id.
 */
export function unnamedSessionName(sessionId: string): string {
  return t("agentChat.sessionMatch.unnamedSession", { id: sessionId.slice(0, 8).toLowerCase() });
}

/** A lone digit picking a card option ("2", "2."), or `null`. Structural: no "the", "option" or "yes" words. */
const OPTION_DIGIT = /^\s*([1-9])\s*[.!]?\s*$/;

export function pickOptionDigit(text: string, options: readonly SessionRef[]): SessionRef | null {
  const digit = OPTION_DIGIT.exec(text);
  if (!digit) return null;
  return options[Number(digit[1]) - 1] ?? null;
}
