/**
 * Resend card: the rejected-note notice numbers the ones that can be resent, and the owner answers with the number (a
 * digit, decided without a model) or in words (a card interpreter with no tools). The card keeps only daemon references
 * (folder, file, id); the resend rereads the file and checks the signature again on the spot. One card at a time: a new
 * notice replaces the previous one (the old ones can still be resent with `wa inbox resend`).
 */
/** Just an option digit (the same format as the session card, `OPTION_DIGIT` in `session-match.ts`). */
const OPTION_DIGIT = /^\s*([1-9])\s*[.!]?\s*$/;

function optionDigit(text: string): number | null {
  const digit = OPTION_DIGIT.exec(text);
  return digit ? Number(digit[1]) : null;
}

/** Card validity: the owner may see the notice hours later (the session was closed). */
export const RESEND_CARD_TTL_MS = 12 * 3_600_000;

export interface ResendOption {
  /** `<folder>/<file>` of the rejected note. */
  key: string;
  id: string;
  sessionName: string;
}

interface OpenCard {
  id: string;
  at: number;
  options: ResendOption[];
}

export class ResendCards {
  private current: OpenCard | null = null;
  private seq = 0;

  constructor(private readonly now: () => number) {}

  /** Opens the card with the options in the notice order (1..n); with no option, closes any existing card. */
  open(options: readonly ResendOption[]): string | null {
    if (options.length === 0) {
      this.current = null;
      return null;
    }
    this.seq += 1;
    const at = this.now();
    this.current = { id: `resend-${at}-${this.seq}`, at, options: [...options] };
    return this.current.id;
  }

  card(): { id: string; options: number; expiresAt: number } | null {
    const c = this.current;
    if (!c) return null;
    const expiresAt = c.at + RESEND_CARD_TTL_MS;
    if (this.now() >= expiresAt) {
      this.current = null;
      return null;
    }
    return { id: c.id, options: c.options.length, expiresAt };
  }

  /** The owner replied with just an option digit: returns it (the card closes when the last option is used). */
  takeDigit(text: string): ResendOption | null {
    const card = this.card();
    const digit = optionDigit(text);
    if (!card || digit === null) return null;
    return this.takeOption(card.id, digit);
  }

  /** Option `option` (1..n) of card `id`; each option can be taken only once. */
  takeOption(id: string, option: number): ResendOption | null {
    const card = this.card();
    const c = this.current;
    if (!card || !c || card.id !== id) return null;
    const picked = c.options[option - 1];
    if (!picked) return null;
    c.options[option - 1] = { ...picked, key: "" };
    if (c.options.every((o) => o.key === "")) this.current = null;
    return picked.key === "" ? null : picked;
  }

  drop(id: string): boolean {
    if (this.current?.id !== id) return false;
    this.current = null;
    return true;
  }
}
