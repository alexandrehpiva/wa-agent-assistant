/**
 * Daemon card (`assistant.lateMessages = "ask"`) "1 run all, 2 choose, 3 discard" for owner messages that arrived
 * late. Holds only ids of owner messages (daemon facts). The digit is decided without a model; free words go to the
 * card interpreter. One card at a time: a new notice replaces the previous one.
 */

/** Card validity: the owner may see the notice hours later. */
export const LATE_CARD_TTL_MS = 12 * 3_600_000;

export enum LateChoice {
  RunAll = 1,
  Choose = 2,
  Discard = 3,
}

const OPTION_DIGIT = /^\s*([1-3])\s*[.!]?\s*$/;

interface OpenLateCard {
  id: string;
  at: number;
  ids: string[];
}

export class LateCards {
  private current: OpenLateCard | null = null;
  private seq = 0;

  constructor(private readonly now: () => number) {}

  open(ids: readonly string[]): string | null {
    if (ids.length === 0) {
      this.current = null;
      return null;
    }
    this.seq += 1;
    const at = this.now();
    this.current = { id: `late-${at}-${this.seq}`, at, ids: [...ids] };
    return this.current.id;
  }

  card(): { id: string; options: number; expiresAt: number } | null {
    const c = this.current;
    if (!c) return null;
    const expiresAt = c.at + LATE_CARD_TTL_MS;
    if (this.now() >= expiresAt) {
      this.current = null;
      return null;
    }
    return { id: c.id, options: 3, expiresAt };
  }

  /** Only an option digit (1, 2 or 3): returns the choice and the ids, and closes the card. */
  takeDigit(text: string): { choice: LateChoice; ids: string[] } | null {
    const card = this.card();
    const digit = OPTION_DIGIT.exec(text);
    if (!card || !digit) return null;
    return this.take(card.id, Number(digit[1]));
  }

  /** Choice `option` (1..3) of card `id`; the card closes. */
  take(id: string, option: number): { choice: LateChoice; ids: string[] } | null {
    const card = this.card();
    const c = this.current;
    if (!card || !c || card.id !== id) return null;
    if (option !== 1 && option !== 2 && option !== 3) return null;
    this.current = null;
    return { choice: option as LateChoice, ids: c.ids };
  }
}
