/**
 * The Claude session of each conversation (ADR 0006). Every channel has its own session id, turn count, cost and memory
 * hash, so a long web conversation never pushes the WhatsApp one toward its rotation limits and the reverse.
 *
 * The rotation rules are the ones the assistant always had, applied per conversation: no session yet, a session that
 * read third-party text (taint is sticky across `--resume`), a persona change (language included), too many turns, or
 * too long idle. Taint itself stays by session id in the pipeline; this module only asks about it.
 */
import { randomUUID } from "node:crypto";
import type { Clock } from "../../core/agent-ports.js";
import type { ConversationId } from "../../core/channel-ports.js";
import type { ConversationRecord, ConversationStateStore } from "../../core/channel-store.js";

export interface SessionPlan {
  sessionId: string;
  /** `--resume` only after Claude has recorded at least one turn in this session. */
  resume: boolean;
  conversation: ConversationRecord;
  /** A session that already had turns was replaced by a new one (a rotation rule applied); not the first start. */
  rotated: boolean;
  /** When the session that was replaced began (`null` when there was none): what its summary has not covered yet. */
  previousStartedAt: number | null;
  /** The rotation was because the context window filled past the configured percentage (not for another rule). */
  rotatedByContext: boolean;
}

/** What a finished run says about the session it answered in. */
export interface SessionOutcome {
  ok: boolean;
  sessionId: string;
  costUsdTotal: number;
  /** The session that answered is not the one that was resumed (another account, or a recovery in a new process). */
  fresh: boolean;
  memoryHash: string | null;
  /** How full the context window is after the turn, in percent; `null` when the runner could not tell. */
  contextPercent: number | null;
}

export interface ConversationSessionsDeps {
  conversations: ConversationStateStore;
  clock: Clock;
  /** `assistant.session`, read at each turn. */
  config: () => { rotateAfterTurns: number; rotateAfterIdleHours: number; rotateAtContextPercent: number };
  /**
   * Does the rotation by context use apply to this conversation? The web conversation always has it; WhatsApp only
   * while `assistant.continuity.inWhatsapp` is on, so with it off WhatsApp rotates exactly as it did before.
   */
  contextTrigger?: (conversationId: ConversationId) => boolean;
  /**
   * When did the conversation last have activity, when that is not the time its own last turn ended? WhatsApp answers
   * with the end of the latest run of any kind (a card reply, a group reply or a routine renews it too), as it always
   * has: a number or `null` (no run ended yet) overrides, `undefined` leaves the conversation's own last turn (the web
   * conversation counts only its own turns).
   */
  lastActivityOverride?: (conversationId: ConversationId) => number | null | undefined;
  /** The persona version a session must have been started with (it changes with the language and the fixed text). */
  personaVersion: () => number;
  /**
   * The hash of the channel's own instructions a conversation must have been started with (the web channel has a pack,
   * WhatsApp has none). A session started under another hash is not resumed: like a persona change, it starts again.
   */
  instructionsHash?: (conversationId: ConversationId) => string | null;
  /** Did the session read third-party text? A tainted session is not resumed. */
  isTainted: (sessionId: string) => boolean;
  /** Told when a tainted conversation is rotated (the pipeline logs it). */
  onTaintedRotation?: (conversationId: ConversationId) => void;
}

export class ConversationSessions {
  constructor(private readonly deps: ConversationSessionsDeps) {}

  /** Picks the Claude session of a conversation: continues it, or starts a new one when a rotation rule applies. */
  prepare(conversationId: ConversationId): SessionPlan {
    const { conversations, clock } = this.deps;
    const now = clock.now();
    const config = this.deps.config();
    let conversation = conversations.ensure(conversationId);
    const override = this.deps.lastActivityOverride?.(conversationId);
    const lastActivity =
      override === undefined
        ? (conversation.lastActivityAt ?? conversation.sessionStartedAt ?? now)
        : (override ?? conversation.sessionStartedAt ?? now);
    const tainted =
      conversation.claudeSessionId !== null &&
      conversation.sessionTurns > 0 &&
      this.deps.isTainted(conversation.claudeSessionId);
    if (tainted) this.deps.onTaintedRotation?.(conversationId);
    const instructionsHash = this.deps.instructionsHash?.(conversationId) ?? null;
    // The percentage Claude reported at the end of the last turn marks the conversation; the next turn acts on it.
    const contextFull =
      this.deps.contextTrigger?.(conversationId) === true &&
      conversation.claudeSessionId !== null &&
      conversation.sessionTurns > 0 &&
      conversation.contextPercent !== null &&
      conversation.contextPercent >= config.rotateAtContextPercent;
    const rotate =
      conversation.claudeSessionId === null ||
      tainted ||
      conversation.personaVersion !== this.deps.personaVersion() ||
      conversation.instructionsHash !== instructionsHash ||
      contextFull ||
      conversation.sessionTurns >= config.rotateAfterTurns ||
      now - lastActivity > config.rotateAfterIdleHours * 3_600_000;
    const rotated = rotate && conversation.claudeSessionId !== null && conversation.sessionTurns > 0;
    const previousStartedAt = conversation.sessionStartedAt;
    if (rotate) {
      conversation = conversations.patch(conversationId, {
        claudeSessionId: randomUUID(),
        sessionStartedAt: now,
        sessionTurns: 0,
        sessionLastTotalCost: 0,
        memoryHashSent: null,
        personaVersion: this.deps.personaVersion(),
        instructionsHash,
        contextPercent: null,
      });
    }
    return {
      sessionId: conversation.claudeSessionId ?? randomUUID(),
      resume: conversation.sessionTurns > 0,
      conversation,
      rotated,
      previousStartedAt: rotated ? previousStartedAt : null,
      rotatedByContext: rotated && contextFull,
    };
  }

  /** Records how a turn ended in the conversation it ran in. */
  update(conversationId: ConversationId, outcome: SessionOutcome): void {
    const { conversations, clock } = this.deps;
    const now = clock.now();
    const conversation = conversations.ensure(conversationId);
    if (outcome.ok && outcome.fresh) {
      // New conversation (on another account or in a new recovery process); this is its first turn.
      conversations.patch(conversationId, {
        claudeSessionId: outcome.sessionId,
        sessionStartedAt: now,
        sessionTurns: 1,
        sessionLastTotalCost: outcome.costUsdTotal,
        memoryHashSent: outcome.memoryHash,
        contextPercent: outcome.contextPercent,
        lastActivityAt: now,
      });
      return;
    }
    if (outcome.ok) {
      conversations.patch(conversationId, {
        claudeSessionId: outcome.sessionId,
        sessionTurns: conversation.sessionTurns + 1,
        sessionLastTotalCost: outcome.costUsdTotal,
        memoryHashSent: outcome.memoryHash ?? conversation.memoryHashSent,
        contextPercent: outcome.contextPercent,
        lastActivityAt: now,
      });
      return;
    }
    // A session that never recorded a turn: the next request uses a new id (avoids "session already in use").
    conversations.patch(conversationId, {
      ...(conversation.sessionTurns === 0 ? { claudeSessionId: null } : {}),
      lastActivityAt: now,
    });
  }

  /** `/new`: the next turn of this conversation starts a fresh session. */
  reset(conversationId: ConversationId): void {
    this.deps.conversations.ensure(conversationId);
    this.deps.conversations.patch(conversationId, {
      claudeSessionId: null,
      sessionTurns: 0,
      sessionLastTotalCost: 0,
      memoryHashSent: null,
      contextPercent: null,
    });
  }
}
