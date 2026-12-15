/**
 * Conversation thread service. On the DAEMON side it holds:
 * - the context of each turn (the owner's text and the quote) and the target check for the tools that write to a
 *   session. Only STRUCTURAL facts decide. A target passes when it is (a) the one of the quote, (b) picked by the
 *   digit of an open target card, (c) created by this run, (d) cited LITERALLY by the owner (full name, nickname or
 *   id), (e) the owner's last target when the message cites no session at all, or (f) chosen by the model in a CLEAN
 *   run (the model interprets what the owner said). When WRITING to a session (inbox and direct run) the model picks
 *   the target in any run, clean or tainted (`model_choice`), with no numbered card; safety then rests on the owner's
 *   literal message body, the daemon's confirmation with the session name and the correction by phrase (moving the
 *   note). The bypass request keeps the stricter rule (target from the owner's words or a numbered card);
 * - the record of the observed facts (targets, deliveries, open questions, action ledger, nicknames) and the
 *   `<conversation_state>` block.
 * No word list of any natural language decides anything here (no anaphora, no "yes", no verbs, no phonetics).
 */
import type { Clock } from "../../core/agent-ports.js";
import { t } from "../../i18n/index.js";
import { type BlockTarget, buildConversationStateBlock } from "./block.js";
import {
  literalMentions,
  type MatchResult,
  matchSessions,
  pickOptionDigit,
  type SessionRef,
  unnamedSessionName,
} from "./session-match.js";
import type { ConversationStore, TargetHow, TargetKind } from "./store.js";
import { containsPhrase, isPlainAlias, normalizeText } from "./text.js";

const HOUR_MS = 3_600_000;
/** Window during which no name points to the owner's last target (7 days). */
export const ANCHOR_WINDOW_MS = 7 * 24 * HOUR_MS;
/** Validity of an open target question (the numbered bypass card). */
export const TARGET_QUESTION_TTL_MS = 15 * 60_000;
/** How long the daemon holds the owner's message while the assistant asks him which session it goes to. */
export const HELD_MESSAGE_TTL_MS = 2 * HOUR_MS;
/** Validity of an open delivery question (the session open in the editor). */
const HANDOFF_QUESTION_TTL_MS = 6 * HOUR_MS;
/** Maximum length of the quoted text that enters the turn: 20 thousand characters. */
export const QUOTED_CHARS = 20_000;
const MAX_TURNS = 32;

/**
 * Refusal of a direct run without a declared request: the model decides whether the owner asked for a direct run
 * (in any words) and declares it in the `ownerAskedDirectRun` argument; the daemon does not read verbs.
 */
export const directRunRefusal = (): string => t("agentChat.service.directRunRefusal");

/** Context of the note, stored with the owner's message and delivered with it (same shape as the inbox). */
export interface RelayContext {
  text: string;
  source: "model" | "daemon";
  fromTaintedRun: boolean;
}

/**
 * The owner's message held by the daemon while the ASSISTANT asks him, in natural language, which session it goes to
 * (the model asked with `hold: true`). No numbered card: the model understands the answer and delivers with
 * `heldMessage: true`.
 */
export interface HeldMessage {
  at: number;
  runId: string;
  messageIds: string[];
  spokenTurnText: string | null;
  context: RelayContext | null;
}

export interface ConversationPorts {
  /** Visible sessions (without the assistant's own conversation), newest first; names sanitized. */
  sessions(): Promise<SessionRef[]>;
  /** Is the session inbox ready (enabled, in scope and with the hook installed)? */
  inboxReady?(sessionId: string): Promise<{ ready: boolean; reason: string }>;
  /** Activity state read from the live-clients registry. */
  activity?(sessionId: string): Promise<"idle" | "busy" | "closed" | "unknown">;
  /** Last known activity of the session (mtime of the transcript in the catalog), or `null`. */
  lastActivityAt?(sessionId: string): number | null;
  /**
   * Configured maintenance session (`assistant.inbox.maintenanceSession`), or `null`. It no longer appears in a card
   * (the daemon offers it by phrase when a name matches no session).
   */
  maintenance?(): SessionRef | null;
  /** Current state of a delegation, or `null` if unknown. */
  delegationState?(delegationId: string): string | null;
  /** State of an inbox delivery (`pending`, `done`, `rejected`), or `null`. */
  inboxState?(sessionId: string, deliveryId: string): string | null;
  /**
   * Did the run read (or inherit) third-party content? Server-side truth. Absent or unknown = tainted
   * (fails to the safe side: the model does not pick a target on its own).
   */
  runTainted?(runId: string): boolean;
  /**
   * What the owner's message(s) of this turn quoted, read from the daemon's own records (WhatsApp quote or panel chat
   * quote, the ones the owner chose): `recorded` are the sessions the daemon registered as the origin of each quoted
   * output; `assistantTexts` are the texts of quoted outputs the assistant wrote, for the session id written in them.
   */
  quotedOf?(runId: string): Promise<{ recorded: readonly string[]; assistantTexts: readonly string[] }>;
}

/**
 * The sessions of the catalog whose id (whole, or its first 8 characters) is written in `text`, as a separate token.
 * Matching a session id the daemon knows is structural; no word of the text is read.
 */
export function sessionsWithIdIn(text: string, sessions: readonly SessionRef[]): SessionRef[] {
  const found: SessionRef[] = [];
  for (const session of sessions) {
    const id = session.id.toLowerCase();
    if (!/^[0-9a-f-]{8,}$/.test(id)) continue;
    const forms = [id, id.slice(0, 8)];
    if (forms.some((form) => new RegExp(`(?<![0-9a-f])${form}(?![0-9a-f])`, "i").test(text)))
      found.push(session);
  }
  return found;
}

/** The owner's quote of an assistant output. */
export interface QuoteContext {
  messageId: string;
  /** Text of the quoted output, truncated and neutralized by the caller. */
  text: string;
  /** Was the run that wrote it tainted? `null` = unknown (treated as tainted). */
  runTainted: boolean | null;
  runId: string | null;
  /** Target session the daemon recorded for that output. */
  targetSession: string | null;
  targetName: string | null;
}

export interface TurnInput {
  /** Literal text(s) of the owner in this turn. */
  texts: readonly string[];
  quote: QuoteContext | null;
}

export type Basis =
  | "named"
  | "quote"
  | "anchor"
  | "confirmed"
  | "created"
  | "clean_choice"
  /** Id proposed by the model in a tainted run and checked against the catalog (session write and code request). */
  | "model_choice";

export type Authorization =
  | {
      ok: true;
      basis: Basis | "untracked";
      session: SessionRef;
      /** The session the caller asked for, when the quoted message's origin took the place of it. */
      redirectedFrom?: SessionRef;
    }
  | {
      ok: false;
      reason: "target_unconfirmed" | "unknown_session" | "quote_origin_conflict";
      candidates: SessionRef[];
      message: string;
    };

/** Refusal of the code request when the proposed id does not exist in the catalog (no card). */
export const unknownUnlockSessionMessage = (): string => t("agentChat.service.unknownUnlockSession");

export const unknownSessionMessage = (): string => t("agentChat.service.unknownSession");

export interface ConversationDeps {
  store: ConversationStore;
  clock: Clock;
  logger?: { warn(obj: object, msg?: string): void };
  newId?: () => string;
}

export type AliasResult =
  | { ok: true; alias: string; session: SessionRef }
  | { ok: false; reason: string; message: string };

/** Open question in the state while the owner's message is held. */
export const HELD_QUESTION_TEXT =
  "the assistant asked the owner which session gets his held message; when he says, call wa_sessions_inbox_send with heldMessage: true to that session";

/** `12/11` (day/month) in the local time zone. */
function dayMonth(epochMs: number): string {
  const d = new Date(epochMs);
  return `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/** How many catalog sessions (the most recent) the card consults to offer the open ones. */
const OPEN_SESSIONS_LOOKUP = 15;

function label(text: string): string {
  return text.replace(/[<>"]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
}

export class ConversationService {
  private ports: ConversationPorts | null = null;
  private readonly turns = new Map<string, { text: string; quote: QuoteContext | null }>();
  /** Sessions created by each run in the owner's turn (a structural target for the bypass request). */
  private readonly created = new Map<string, Set<string>>();
  private held: HeldMessage | null = null;

  constructor(private readonly deps: ConversationDeps) {}

  // ---- owner message held while the assistant asks which session ------------------------------

  /**
   * The model did not know the session and will ask the owner in natural language: the daemon holds HIS message of
   * this turn (ids, transcript, context) and opens an open question in `<conversation_state>`. Only one at a time.
   */
  holdOwnerMessage(
    runId: string,
    messageIds: string[],
    spokenTurnText: string | null = null,
    context: RelayContext | null = null,
  ): void {
    const at = this.deps.clock.now();
    this.held = { at, runId, messageIds, spokenTurnText, context };
    const store = this.deps.store;
    for (const open of store.openQuestions(0, "target")) store.closeQuestion(open.id);
    store.openQuestion({
      at,
      runId,
      kind: "target",
      text: HELD_QUESTION_TEXT,
      refId: null,
      candidates: [],
      phrase: null,
    });
  }

  /** Is there a held message within the deadline? */
  heldMessage(): HeldMessage | null {
    const held = this.held;
    if (!held) return null;
    if (this.deps.clock.now() - held.at >= HELD_MESSAGE_TTL_MS) {
      this.held = null;
      return null;
    }
    return held;
  }

  /** Delivery of the held message: returns it once and closes the open question. */
  takeHeldMessage(): HeldMessage | null {
    const held = this.heldMessage();
    if (!held) return null;
    this.held = null;
    for (const q of this.deps.store.openQuestions(0, "target")) this.deps.store.closeQuestion(q.id);
    return held;
  }

  /** The integrator wires the ports (session catalog, inbox, delegations) when the sessions module starts. */
  attach(ports: ConversationPorts | null): void {
    this.ports = ports;
  }

  get store(): ConversationStore {
    return this.deps.store;
  }

  // ---- turn -----------------------------------------------------------------------------------

  beginTurn(runId: string, input: TurnInput): void {
    this.turns.set(runId, { text: input.texts.join("\n"), quote: input.quote });
    while (this.turns.size > MAX_TURNS) {
      const oldest = this.turns.keys().next().value;
      if (oldest === undefined) break;
      this.turns.delete(oldest);
      this.created.delete(oldest);
    }
  }

  /**
   * The owner LITERALLY wrote the full name, a nickname or the id of ONE session in this turn: the daemon records it
   * as a `mentioned` target before the run, so the next message without a name finds the target.
   */
  async noteOwnerNamed(runId: string): Promise<void> {
    const turn = this.turns.get(runId);
    if (!turn) return;
    const sessions = await this.visibleSessions();
    const named = literalMentions(turn.text, sessions, (id) => this.deps.store.aliasesOfSession(id));
    if (named.length === 1) this.addTarget(runId, named[0] as SessionRef, "mentioned", "named");
  }

  endTurn(runId: string): void {
    this.turns.delete(runId);
    this.created.delete(runId);
  }

  /** The owner's literal text in this turn (typed or the transcript of his audio), or `null` without a turn. */
  turnText(runId: string): string | null {
    return this.turns.get(runId)?.text ?? null;
  }

  hasTurn(runId: string): boolean {
    return this.turns.has(runId);
  }

  /** The run created this session in the owner's turn (a daemon fact, from the creation being accepted). */
  noteCreated(runId: string, session: SessionRef): void {
    const set = this.created.get(runId) ?? new Set<string>();
    set.add(session.id.toLowerCase());
    this.created.set(runId, set);
  }

  // ---- name resolution ------------------------------------------------------------------------

  async resolve(ref: string): Promise<MatchResult> {
    const sessions = await this.visibleSessions();
    return matchSessions(ref, sessions, (alias) => this.deps.store.sessionsOfAlias(alias));
  }

  private async visibleSessions(): Promise<SessionRef[]> {
    try {
      return (await this.ports?.sessions()) ?? [];
    } catch (error) {
      this.deps.logger?.warn({ err: String(error) }, "conversation: could not list sessions");
      return [];
    }
  }

  private runIsClean(runId: string): boolean {
    try {
      return this.ports?.runTainted?.(runId) === false;
    } catch {
      return false;
    }
  }

  // ---- target check ---------------------------------------------------------------------------

  /** The owner's last target for the block (not revalidated against the catalog: the block is built every turn and is context only). */
  private ownerLatestForBlock(now: number): { name: string; at: number } | null {
    try {
      const row = this.deps.store.ownerTargets(now - ANCHOR_WINDOW_MS, 1)[0];
      return row ? { name: row.name, at: row.at } : null;
    } catch {
      return null;
    }
  }

  /**
   * The last target the OWNER established within the window: never a target the assistant picked on its own in a
   * tainted run and, with the catalog at hand, only a session that still exists.
   */
  lastConfirmedTarget(
    now: number,
    sessions: readonly SessionRef[] | null = null,
  ): { sessionId: string; name: string } | null {
    const visible = sessions ? new Set(sessions.map((s) => s.id.toLowerCase())) : null;
    const row = this.deps.store
      .ownerTargets(now - ANCHOR_WINDOW_MS, 20)
      .find((t) => visible === null || visible.has(t.sessionId.toLowerCase()));
    return row ? { sessionId: row.sessionId, name: row.name } : null;
  }

  /**
   * `acceptModelChoice` (session writes and the code request): after the structural bases, the session the model
   * chose counts in any run, as long as it exists in the catalog; when refused there is no card (and no candidates).
   */
  private async decide(
    runId: string,
    sessionId: string,
    acceptModelChoice = false,
    quotePrecedence = false,
  ): Promise<{
    basis: Basis | "untracked" | null;
    session: SessionRef;
    candidates: SessionRef[];
    /** The quoted message's origin that overrides the session asked for (only with `quotePrecedence`). */
    quoteOrigin?: { session: SessionRef | null; asked: SessionRef };
  }> {
    const turn = this.turns.get(runId);
    const sessions = await this.visibleSessions();
    const key = sessionId.toLowerCase();
    const listed = sessions.find((s) => s.id.toLowerCase() === key);
    const session = listed ?? { id: sessionId, name: unnamedSessionName(sessionId) };
    if (!turn) return { basis: "untracked", session, candidates: [] };
    const now = this.deps.clock.now();
    const store = this.deps.store;

    // (a) the owner replied quoting an assistant output that the daemon linked to this session.
    const origins = quotePrecedence
      ? await this.quoteOrigins(runId, turn.quote, sessions)
      : turn.quote?.targetSession
        ? [turn.quote.targetSession.toLowerCase()]
        : [];
    if (origins.includes(key)) return { basis: "quote", session, candidates: [] };

    // (b) the owner answered an open target card with the DIGIT of an option.
    const questions = store
      .openQuestions(now - TARGET_QUESTION_TTL_MS, "target")
      .filter((q) => q.runId !== runId && (turn.quote === null || turn.quote.runId === q.runId));
    for (const q of questions) {
      if (pickOptionDigit(turn.text, q.candidates)?.id.toLowerCase() === key)
        return { basis: "confirmed", session, candidates: [] };
    }

    // (c) the session this same run created in the owner's turn.
    if (this.created.get(runId)?.has(key)) return { basis: "created", session, candidates: [] };

    // (d) the owner wrote the full name, a nickname or the id of the session.
    const mentions = literalMentions(turn.text, sessions, (id) => store.aliasesOfSession(id));
    if (mentions.some((m) => m.id.toLowerCase() === key)) return { basis: "named", session, candidates: [] };

    // (d2) the owner quoted a message whose origin the daemon recorded, and the session asked for is not that origin
    // nor one the owner named: the quote wins over every guess below (last target, the model's own choice). The
    // origin is a fact in the daemon's records; what the model inferred is not.
    if (quotePrecedence && origins.length > 0) {
      const only = origins.length === 1 ? (origins[0] as string) : null;
      const origin = only ? (sessions.find((s) => s.id.toLowerCase() === only) ?? null) : null;
      return {
        basis: "quote",
        session: origin ?? session,
        candidates: [],
        quoteOrigin: { session: origin, asked: session },
      };
    }

    // (e) the message cites no session at all: the last target the owner set applies.
    const last = this.lastConfirmedTarget(now, sessions);
    if (mentions.length === 0 && last?.sessionId.toLowerCase() === key)
      return { basis: "anchor", session, candidates: [] };

    // (f) clean run: the model interpreted what the owner said and chose; the session exists in the catalog.
    if (this.runIsClean(runId) && sessions.some((s) => s.id.toLowerCase() === key))
      return { basis: "clean_choice", session, candidates: [] };

    // (g) tainted run, session write: the model's choice applies (the session exists in the catalog).
    if (acceptModelChoice) {
      if (listed) return { basis: "model_choice", session, candidates: [] };
      return { basis: null, session, candidates: [] };
    }

    // Refusal: candidates assembled by the daemon (what the owner cited, the last target, the recent ones, the request).
    const pool: SessionRef[] = [];
    const add = (ref: SessionRef | null): void => {
      if (ref && !pool.some((p) => p.id.toLowerCase() === ref.id.toLowerCase())) pool.push(ref);
    };
    for (const m of mentions) add(m);
    if (last) add({ id: last.sessionId, name: last.name });
    // The current catalog name wins over the stored one (old targets were stored with the provisional placeholder name).
    const currentName = (id: string, stored: string): string =>
      sessions.find((s) => s.id.toLowerCase() === id.toLowerCase())?.name ?? stored;
    for (const t of store.recentTargets(now - 24 * HOUR_MS, 20))
      add({ id: t.sessionId, name: currentName(t.sessionId, t.name) });
    if (listed) add(session);
    return { basis: null, session, candidates: await this.cardOptions(pool, sessions) };
  }

  /**
   * The sessions the quoted messages came from, most reliable first: the origin the daemon recorded for each quoted
   * output (the ledger row of a WhatsApp output, the origin kept for a panel chat message); only when none is
   * recorded, the one session of the catalog whose id is written in a quoted text the assistant wrote (a text that
   * names several sessions says none). Empty when the owner quoted nothing or nothing identifies a session.
   */
  private async quoteOrigins(
    runId: string,
    quote: QuoteContext | null,
    sessions: readonly SessionRef[],
  ): Promise<string[]> {
    const recorded = new Set<string>();
    if (quote?.targetSession) recorded.add(quote.targetSession.toLowerCase());
    let texts: readonly string[] = quote ? [quote.text] : [];
    try {
      const found = await this.ports?.quotedOf?.(runId);
      for (const id of found?.recorded ?? []) recorded.add(id.toLowerCase());
      if (found) texts = [...texts, ...found.assistantTexts];
    } catch (error) {
      this.deps.logger?.warn({ err: String(error) }, "conversation: could not read what the owner quoted");
    }
    if (recorded.size > 0) return [...recorded];
    const named = new Set<string>();
    for (const text of texts) {
      const hits = sessionsWithIdIn(text, sessions);
      if (hits.length === 1) named.add((hits[0] as SessionRef).id.toLowerCase());
    }
    return [...named];
  }

  /**
   * Card options. Adds the most recent OPEN catalog sessions to the candidates, puts the open ones first (in the order
   * they came), marks a closed one with its last activity and cuts to three. The card is used only for the bypass
   * request, so the fixed maintenance-session option is gone (it carried a note, and unlocking its bypass by mistake
   * would be worse).
   */
  private async cardOptions(pool: SessionRef[], sessions: readonly SessionRef[]): Promise<SessionRef[]> {
    const activityOf = async (id: string): Promise<string> => {
      try {
        return (await this.ports?.activity?.(id)) ?? "unknown";
      } catch {
        return "unknown";
      }
    };
    const all = [...pool];
    const fromPool = all.length;
    for (const s of sessions.slice(0, OPEN_SESSIONS_LOOKUP))
      if (!all.some((p) => p.id.toLowerCase() === s.id.toLowerCase())) all.push(s);
    const rated = await Promise.all(
      all.map(async (ref, index) => {
        const activity = await activityOf(ref.id);
        return {
          ref,
          index,
          open: activity === "idle" || activity === "busy",
          closed: activity === "closed",
        };
      }),
    );
    // The request's candidates always compete; the catalog ones only enter if they are open.
    // Open ones first; among them, the request's before the catalog's; then the request's closed or uncertain ones.
    const eligible = rated.filter((r) => r.index < fromPool || r.open);
    eligible.sort((a, b) => Number(b.open) - Number(a.open) || a.index - b.index);
    const options = eligible.slice(0, 3).map(({ ref, closed }) => {
      const { hint: _h, investigate: _i, ...plain } = ref;
      if (!closed) return plain;
      const last = this.ports?.lastActivityAt?.(ref.id) ?? null;
      return {
        ...plain,
        hint: last
          ? t("agentChat.service.closedSince", { date: dayMonth(last) })
          : t("agentChat.service.closed"),
      };
    });
    return options;
  }

  /**
   * Inbox by default: `wa_sessions_send_message` to an existing session only runs directly when the model declares
   * that the owner asked (`ownerAskedDirectRun`), or when the daemon has an open delivery question (session open in
   * the editor). The daemon does not read verbs or a bare "yes".
   */
  directRunAllowed(runId: string, ownerAskedDirectRun = false): { allowed: boolean; message: string } {
    const turn = this.turns.get(runId);
    if (!turn) return { allowed: true, message: "" };
    const now = this.deps.clock.now();
    const store = this.deps.store;
    const handoff = store.openQuestions(now - HANDOFF_QUESTION_TTL_MS, "handoff").length > 0;
    if (ownerAskedDirectRun || handoff) return { allowed: true, message: "" };
    this.recordAction(runId, t("agentChat.service.directRunRefused"));
    return { allowed: false, message: directRunRefusal() };
  }

  /**
   * Tool that WRITES to a session (send, inbox). Without a turn context (a run that is not an owner request in the
   * chat) the check does not apply: the previous behavior continues. When the owner quoted a report whose origin
   * session the daemon recorded, that origin wins over the session asked for (`redirectedFrom` says so) unless the
   * owner named the asked session; `quotePrecedence: false` is for a correction ("not that one"), where the quote is
   * usually the thing being corrected.
   */
  async authorizeWrite(
    runId: string,
    sessionId: string,
    options: { quotePrecedence?: boolean } = {},
  ): Promise<Authorization> {
    const verdict = await this.decide(runId, sessionId, true, options.quotePrecedence !== false);
    if (verdict.quoteOrigin) {
      const { session: origin, asked } = verdict.quoteOrigin;
      if (!origin) {
        // Several origins, or an origin that is not in the catalog: nothing is sent to a guess; the owner is asked.
        this.recordAction(runId, t("agentChat.service.quoteOriginConflictAction"));
        return {
          ok: false,
          reason: "quote_origin_conflict",
          candidates: [],
          message: t("agentChat.service.quoteOriginConflict"),
        };
      }
      this.recordAction(
        runId,
        t("agentChat.service.quoteRedirectedAction", {
          to: label(origin.name),
          from: label(asked.name),
        }),
      );
      this.afterConfirmed(origin);
      return {
        ok: true,
        basis: "quote",
        session: origin,
        redirectedFrom: asked,
      };
    }
    if (verdict.basis === null) {
      // No card. Only a session that does not exist in the catalog is refused.
      this.recordAction(runId, t("agentChat.service.didNotWriteUnknownSession"));
      return { ok: false, reason: "unknown_session", candidates: [], message: unknownSessionMessage() };
    }
    if (verdict.basis !== "untracked") this.afterConfirmed(verdict.session);
    return { ok: true, basis: verdict.basis, session: verdict.session };
  }

  /**
   * Request of the code that unlocks the bypass. After the structural bases (name, quote, last target, created by the
   * run), the session the MODEL proposed by id also counts, in any run, as long as the daemon finds it in the visible
   * catalog (it exists and is eligible). No numbered card or name matching decides the target any more: what unlocks
   * is still the owner's code, and the code request shows the real name the daemon found by id. Without an owner turn
   * (a run woken by a notice, a routine) it never passes. An id outside the catalog is refused, with no card.
   */
  async authorizeUnlock(runId: string, sessionId: string): Promise<Authorization> {
    const verdict = await this.decide(runId, sessionId, true);
    if (verdict.basis === "untracked") {
      return {
        ok: false,
        reason: "target_unconfirmed",
        candidates: [],
        message: t("agentChat.service.unlockNotOwnerTurn"),
      };
    }
    if (verdict.basis === null) {
      this.recordAction(runId, t("agentChat.service.unlockUnknownSession"));
      return {
        ok: false,
        reason: "unknown_session",
        candidates: [],
        message: unknownUnlockSessionMessage(),
      };
    }
    this.afterConfirmed(verdict.session);
    return { ok: true, basis: verdict.basis, session: verdict.session };
  }

  /** Target decided: the open target question that has this session closes. */
  private afterConfirmed(session: SessionRef): void {
    const store = this.deps.store;
    const now = this.deps.clock.now();
    for (const q of store.openQuestions(now - TARGET_QUESTION_TTL_MS, "target")) {
      if (q.candidates.some((c) => c.id.toLowerCase() === session.id.toLowerCase()))
        store.closeQuestion(q.id);
    }
  }

  /** Consultation (read, state): records the target with the basis the daemon established, refusing nothing. */
  async noteConsulted(runId: string, sessionId: string, kind: TargetKind = "consulted"): Promise<void> {
    const verdict = await this.decide(runId, sessionId);
    if (verdict.basis === "untracked") return;
    this.addTarget(runId, verdict.session, kind, verdict.basis ?? "unconfirmed");
  }

  /** Search or list result: if the owner wrote the name of ONE of the returned sessions, it becomes a "searched" target. */
  async noteSearch(runId: string, results: readonly SessionRef[]): Promise<void> {
    const turn = this.turns.get(runId);
    if (!turn || results.length === 0) return;
    const named = literalMentions(turn.text, [...results], (id) => this.deps.store.aliasesOfSession(id));
    if (named.length === 1) this.addTarget(runId, named[0] as SessionRef, "searched", "named");
  }

  addTarget(runId: string | null, session: SessionRef, kind: TargetKind, how: TargetHow): void {
    this.deps.store.addTarget({
      at: this.deps.clock.now(),
      runId,
      sessionId: session.id.toLowerCase(),
      name: label(session.name),
      kind,
      how,
    });
  }

  // ---- nickname requested by the owner (tool called by the model) -------------------------------

  /**
   * "When I say X I mean session Y", in any wording: the MODEL understands and calls `wa_sessions_alias_set`. The
   * daemon only checks facts: it is an owner turn, the nickname is LITERALLY in his message and has the shape of a
   * nickname (2 to 40 characters, up to 4 words), and the session exists. In a tainted run the session must also be in
   * the owner's words (name, nickname, id or quote), because an active nickname counts as a literal mention.
   */
  async setAlias(runId: string, sessionRef: string, alias: string): Promise<AliasResult> {
    const turn = this.turns.get(runId);
    if (!turn)
      return {
        ok: false,
        reason: "not_owner_turn",
        message: t("agentChat.service.notOwnerTurnAlias"),
      };
    const norm = normalizeText(alias);
    if (!isPlainAlias(norm))
      return {
        ok: false,
        reason: "bad_alias",
        message: t("agentChat.service.badAlias"),
      };
    if (!containsPhrase(normalizeText(turn.text), norm))
      return {
        ok: false,
        reason: "alias_not_in_owner_words",
        message: t("agentChat.service.aliasNotInOwnerWords"),
      };
    const match = await this.resolve(sessionRef);
    if (match.status !== "found")
      return {
        ok: false,
        reason: match.status === "ambiguous" ? "ambiguous_session" : "unknown_session",
        message:
          match.status === "ambiguous"
            ? t("agentChat.service.ambiguousSession", { names: match.names.map(label).join(", ") })
            : t("agentChat.service.unknownSessionAlias"),
      };
    const session = { id: match.id, name: match.name };
    if (!this.runIsClean(runId)) {
      const verdict = await this.decide(runId, session.id);
      if (verdict.basis !== "named" && verdict.basis !== "quote" && verdict.basis !== "confirmed")
        return {
          ok: false,
          reason: "target_unconfirmed",
          message: t("agentChat.service.targetUnconfirmedAlias"),
        };
    }
    this.deps.store.addAlias({
      aliasNorm: norm,
      sessionId: session.id,
      source: "owner_tool",
      at: this.deps.clock.now(),
    });
    this.recordAction(
      runId,
      t("agentChat.service.savedAlias", { word: label(norm), session: label(session.name) }),
    );
    return { ok: true, alias: norm, session };
  }

  // ---- record ---------------------------------------------------------------------------------

  recordAction(runId: string | null, text: string): void {
    this.deps.store.addAction({ at: this.deps.clock.now(), runId, text });
  }

  /**
   * The run answered the owner after reading third-party content, so the text of the answer does not go back into
   * the history. The ledger line says what was read (sessions the run touched, a daemon fact) and how to recover: read
   * the source again, which taints the new run the right way, instead of answering from memory or saying it has none.
   */
  recordTaintedAnswer(runId: string): void {
    const names = this.deps.store.sessionNamesOfRun(runId).slice(0, 3);
    const read =
      names.length > 0
        ? t("agentChat.service.readSessions", { names: names.map((n) => `"${label(n)}"`).join(", ") })
        : "";
    this.recordAction(runId, t("agentChat.service.answeredTainted", { read }));
  }

  noteDelivery(entry: {
    id: string;
    runId: string | null;
    kind: "delegation" | "inbox";
    session: SessionRef;
    state: string;
  }): void {
    this.deps.store.upsertDelivery({
      id: entry.id,
      at: this.deps.clock.now(),
      runId: entry.runId,
      kind: entry.kind,
      sessionId: entry.session.id.toLowerCase(),
      name: label(entry.session.name),
      state: entry.state,
    });
  }

  /** The session is open in the editor and the owner was asked whether to close it or continue (delivery in `awaiting_handoff`). */
  openHandoffQuestion(runId: string | null, delegationId: string, session: SessionRef): void {
    this.deps.store.openQuestion({
      at: this.deps.clock.now(),
      runId,
      kind: "handoff",
      text: t("agentChat.service.handoffQuestion", { session: label(session.name) }),
      refId: delegationId,
      candidates: [{ id: session.id.toLowerCase(), name: label(session.name) }],
      phrase: null,
    });
  }

  // ---- quote ----------------------------------------------------------------------------------

  /** Is the quoted message an assistant output recorded in the ledger? Returns the context, or `null`. */
  quoteOf(chatJid: string, messageId: string, text: string | null): QuoteContext | null {
    const out = this.deps.store.outbound(chatJid, messageId);
    if (!out || text === null || text.trim() === "") return null;
    const known = out.targetSession
      ? this.deps.store
          .recentTargets(0, 200)
          .find((t) => t.sessionId === (out.targetSession ?? "").toLowerCase())
      : undefined;
    return {
      messageId,
      text,
      runTainted: out.runTainted,
      runId: out.runId,
      targetSession: out.targetSession,
      targetName: known?.name ?? null,
    };
  }

  // ---- block ----------------------------------------------------------------------------------

  async block(now: number): Promise<string | null> {
    const store = this.deps.store;
    const since = now - 24 * HOUR_MS;
    const seen = new Set<string>();
    const targets: BlockTarget[] = [];
    for (const row of store.recentTargets(since, 30)) {
      if (seen.has(row.sessionId) || targets.length >= 4) continue;
      seen.add(row.sessionId);
      let inbox: string | null = null;
      let activity: BlockTarget["activity"] = "unknown";
      try {
        const readiness = await this.ports?.inboxReady?.(row.sessionId);
        inbox = readiness
          ? readiness.ready
            ? "ready"
            : t("agentChat.service.notReady", { reason: readiness.reason })
          : null;
        activity = (await this.ports?.activity?.(row.sessionId)) ?? "unknown";
      } catch {
        // Best effort: the block does not vanish because a probe failed.
      }
      targets.push({ sessionId: row.sessionId, name: row.name, at: row.at, how: row.how, inbox, activity });
    }
    const deliveries = store.recentDeliveries(since, 4).map((d) => {
      let state = d.state;
      try {
        const fresh =
          d.kind === "delegation"
            ? this.ports?.delegationState?.(d.id)
            : this.ports?.inboxState?.(d.sessionId, d.id);
        if (fresh) {
          state = fresh;
          if (fresh !== d.state) store.setDeliveryState(d.id, fresh);
        }
      } catch {
        // The stored state stays.
      }
      return { at: d.at, name: d.name, kind: d.kind, state };
    });
    const questions: { at: number; text: string }[] = [];
    for (const q of store.openQuestions(now - HANDOFF_QUESTION_TTL_MS)) {
      const targetTtl = q.text === HELD_QUESTION_TEXT ? HELD_MESSAGE_TTL_MS : TARGET_QUESTION_TTL_MS;
      if (q.kind === "target" && now - q.at > targetTtl) continue;
      if (q.kind === "handoff" && q.refId) {
        const state = this.ports?.delegationState?.(q.refId);
        if (state && state !== "awaiting_handoff") {
          store.closeQuestion(q.id);
          continue;
        }
      }
      questions.push({ at: q.at, text: q.text });
    }
    const latest = this.ownerLatestForBlock(now);
    return buildConversationStateBlock({
      now,
      ownerLatest: latest,
      targets,
      deliveries,
      questions,
      actions: store.recentActions(since, 8).map((a) => ({ at: a.at, text: a.text })),
    });
  }
}
