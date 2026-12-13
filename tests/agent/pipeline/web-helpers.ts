/**
 * Helpers for the tests of the panel chat turn: a channel that records every turn event the pipeline emits, and the way
 * a request of the chat enters the pipeline (a candidate plus the turn input that `ChatTurnPort.submit` builds).
 */

import type { WebTurnInput } from "../../../src/agent/channels/index.js";
import type { InboundCandidate } from "../../../src/core/agent-ports.js";
import type { TurnEvent } from "../../../src/core/channel-ports.js";
import { MemoryChannel, webCandidate } from "./channel-helpers.js";

/** The in-memory channel with the chat's capabilities and a log of the turn events it received. */
export class EventChannel extends MemoryChannel {
  readonly events: TurnEvent[] = [];

  constructor() {
    super();
    (this.capabilities as { streaming: boolean }).streaming = true;
  }

  onTurnEvent(event: TurnEvent): void {
    this.events.push(event);
  }

  kinds(): string[] {
    return this.events.map((event) => event.kind);
  }

  ofKind<K extends TurnEvent["kind"]>(kind: K): Extract<TurnEvent, { kind: K }>[] {
    return this.events.filter((event): event is Extract<TurnEvent, { kind: K }> => event.kind === kind);
  }
}

export function webInput(over: Partial<WebTurnInput> = {}): WebTurnInput {
  return { turnId: "turn-1", subjectId: null, quoted: null, pendingRefs: [], files: [], ...over };
}

export function webRequest(over: Partial<InboundCandidate> = {}, now = 1_800_000_000_000): InboundCandidate {
  return webCandidate({ chatJid: "web", seq: 0, timestamp: now - 500, receivedAt: now, ...over });
}
