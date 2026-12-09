/**
 * Card the daemon opens when a message lands in a CLOSED session that is not on the open-in-VS-Code list: "Reply 1 to
 * add this session to the list and open it now". The digit is decided without a model; the addition still asks for the
 * authenticator code (the assistant does not satisfy the human gate). One card at a time: a new one replaces the
 * previous one. It keeps only daemon references (session id and message id).
 */
const OPTION_ONE = /^\s*1\s*[.!]?\s*$/;

/** The owner may see the notice a while later; the message itself lives longer (inbox TTL). */
export const OPEN_ADD_CARD_TTL_MS = 30 * 60_000;

export interface OpenAddOffer {
  sessionId: string;
  envelopeId: string;
  sessionName: string;
}

export class OpenAddCards {
  private current: (OpenAddOffer & { id: string; at: number }) | null = null;
  private seq = 0;

  constructor(private readonly now: () => number) {}

  open(offer: OpenAddOffer): string {
    this.seq += 1;
    const at = this.now();
    this.current = { ...offer, id: `open-add-${at}-${this.seq}`, at };
    return this.current.id;
  }

  card(): { id: string; sessionName: string; expiresAt: number } | null {
    const c = this.current;
    if (!c) return null;
    const expiresAt = c.at + OPEN_ADD_CARD_TTL_MS;
    if (this.now() >= expiresAt) {
      this.current = null;
      return null;
    }
    return { id: c.id, sessionName: c.sessionName, expiresAt };
  }

  /** The owner replied just "1" with a valid card: returns the offer and closes the card. */
  takeDigit(text: string): OpenAddOffer | null {
    if (!this.card() || !OPTION_ONE.test(text)) return null;
    const { sessionId, envelopeId, sessionName } = this.current as OpenAddOffer;
    this.current = null;
    return { sessionId, envelopeId, sessionName };
  }

  drop(): void {
    this.current = null;
  }
}
