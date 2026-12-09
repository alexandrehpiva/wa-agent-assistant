/**
 * TriggerPolicy: decides whether a candidate becomes a request. `LoopGuard` first; then master switch, pause,
 * accepted kind, empty content and audio caps. Each refusal has a stable reason (stored in `agent_inbox`).
 */
import type {
  IgnoreReason,
  InboundCandidate,
  RequestOrigin,
  TriggerDecision,
  TriggerPolicy,
} from "../../core/agent-ports.js";
import type { LoopGuard } from "./loop-guard.js";

export interface TriggerPolicyDeps {
  guard: LoopGuard;
  isEnabled(): boolean;
  isPaused(): boolean;
  acceptKinds(): readonly string[];
  audio: { enabled(): boolean; maxBytes(): number; maxSeconds(): number };
}

/** Message kind -> request origin; `null` = the assistant does not handle this kind. */
function originOf(kind: InboundCandidate["kind"]): RequestOrigin | null {
  switch (kind) {
    case "text":
      return "text";
    case "voice":
    case "audio":
      return "voice";
    case "image":
      return "image";
    case "document":
      return "document";
    default:
      return null;
  }
}

export class DefaultTriggerPolicy implements TriggerPolicy {
  constructor(private readonly deps: TriggerPolicyDeps) {}

  /** Loop checks only (used before commands, which also apply while the assistant is paused). */
  guard(c: InboundCandidate, now: number): IgnoreReason | null {
    return this.deps.guard.check(c, now);
  }

  decide(c: InboundCandidate, now: number): TriggerDecision {
    const blocked = this.guard(c, now);
    if (blocked) return { trigger: false, reason: blocked };
    return this.decideEligible(c);
  }

  /** Decision for a candidate that already went through the `LoopGuard` (the pipeline does not repeat it). */
  decideEligible(c: InboundCandidate): TriggerDecision {
    if (!this.deps.isEnabled()) return { trigger: false, reason: "disabled" };
    if (this.deps.isPaused()) return { trigger: false, reason: "paused" };
    const origin = originOf(c.kind);
    if (origin === null || !this.deps.acceptKinds().includes(c.kind)) {
      return { trigger: false, reason: "unsupported_kind" };
    }
    if (origin === "voice") {
      if (!this.deps.audio.enabled()) return { trigger: false, reason: "unsupported_kind" };
      const media = c.media;
      if (media?.sizeBytes != null && media.sizeBytes > this.deps.audio.maxBytes()) {
        return { trigger: false, reason: "too_large" };
      }
      if (media?.durationSeconds != null && media.durationSeconds > this.deps.audio.maxSeconds()) {
        return { trigger: false, reason: "too_large" };
      }
      return { trigger: true, origin };
    }
    if (origin === "text" && (c.text === null || c.text.trim() === "")) {
      return { trigger: false, reason: "empty" };
    }
    return { trigger: true, origin };
  }
}
