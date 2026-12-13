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
}

/** What a finished run says about the session it answered in. */
export interface SessionOutcome {
  ok: boolean;
  sessionId: string;
  costUsdTotal: number;
  /** The session that answered is not the one that was resumed (another account, or a recovery in a new process). */
  fresh: boolean;
  memoryHash: string | null;
}

export interface ConversationSessionsDeps {
  conversations: ConversationStateStore;
  clock: Clock;
  /** `assistant.session`, read at each turn. */
  config: () => { rotateAfterTurns: number; rotateAfterIdleHours: number };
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
    const lastActivity = conversation.lastActivityAt ?? conversation.sessionStartedAt ?? now;
    const tainted =
      conversation.claudeSessionId !== null &&
      conversation.sessionTurns > 0 &&
      this.deps.isTainted(conversation.claudeSessionId);
    if (tainted) this.deps.onTaintedRotation?.(conversationId);
    const instructionsHash = this.deps.instructionsHash?.(conversationId) ?? null;
    const rotate =
      conversation.claudeSessionId === null ||
      tainted ||
      conversation.personaVersion !== this.deps.personaVersion() ||
      conversation.instructionsHash !== instructionsHash ||
      conversation.sessionTurns >= config.rotateAfterTurns ||
      now - lastActivity > config.rotateAfterIdleHours * 3_600_000;
    const rotated = rotate && conversation.claudeSessionId !== null && conversation.sessionTurns > 0;
    if (rotate) {
      conversation = conversations.patch(conversationId, {
        claudeSessionId: randomUUID(),
        sessionStartedAt: now,
        sessionTurns: 0,
        sessionLastTotalCost: 0,
        memoryHashSent: null,
        personaVersion: this.deps.personaVersion(),
        instructionsHash,
      });
    }
    return {
      sessionId: conversation.claudeSessionId ?? randomUUID(),
      resume: conversation.sessionTurns > 0,
      conversation,
      rotated,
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
    });
  }
}
