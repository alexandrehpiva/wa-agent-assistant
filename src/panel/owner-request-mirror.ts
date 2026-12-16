/**
 * Mirror of what the daemon asks the owner to the panel.
 *
 * The daemon asks the owner in his own WhatsApp chat (a message to himself), and WhatsApp does not notify him of those:
 * a request that expires (a yes or no, the confirmation of a send to a group, the authenticator code, a question of a
 * session, a card) can lapse while he has no idea. This mirror reads every request that waits for him, as one list the
 * composition assembles from the modules that own them, and tells the panel: it opens an urgent entry (bell, banner with
 * a countdown, urgent push) when one appears and ends it when it leaves the list (answered or expired). The request
 * itself stays where it is and is answered where it always was; the mirror decides nothing, answers nothing and holds no
 * code. A panel that is not installed or not reachable is not an error: the request still waits on WhatsApp.
 *
 * Reading the list is the whole trigger (no event of any owner module is needed), so a new kind of request only needs a
 * line in the list. What each line carries is one short text the owning module already shows the owner, never a code.
 */
import type { OwnerRequestKind, OwnerRequestOpen, OwnerRequestSettle } from "@wa-agent/contracts";

/** One request that waits for the owner right now. */
export interface OwnerRequestView {
  /** Stable while the request lives, unique among the open ones (`<source>:<id>`), made of `[A-Za-z0-9._:-]`. */
  key: string;
  kind: OwnerRequestKind;
  /** One short line: what is asked. Never a code, a token or a secret. */
  text: string;
  /** Deadline, epoch ms. */
  expiresAt: number;
}

/** Where the mirror writes: the panel. Each call may fail (the mirror tries again on the next round). */
export interface OwnerRequestSink {
  open(request: OwnerRequestOpen): Promise<void>;
  settle(request: OwnerRequestSettle): Promise<void>;
}

export interface OwnerRequestMirrorOptions {
  /** Every request that waits right now. Must not throw for a source that fails: the mirror treats a throw as "none changed". */
  list(now: number): readonly OwnerRequestView[];
  sink: OwnerRequestSink;
  now?: () => number;
  /** How often the list is read, in ms. */
  intervalMs?: number;
  logger?: { warn(obj: object, msg?: string): void };
}

export const OWNER_REQUEST_MIRROR_INTERVAL_MS = 2_000;
/** After this many failed tries to end a request, the mirror stops trying (the panel closes it by its own deadline). */
const SETTLE_TRIES_MAX = 5;
const TEXT_MAX = 240;
const KEY_MAX = 100;

interface Tracked {
  view: OwnerRequestView;
  /** The panel knows it. */
  opened: boolean;
}

/** The key as the panel stores it: only the characters the contract allows, and at most `KEY_MAX` of them. */
export function safeKey(key: string): string {
  return key.replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, KEY_MAX);
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(flat);
  return chars.length <= TEXT_MAX ? flat : `${chars.slice(0, TEXT_MAX - 1).join("")}…`;
}

export class OwnerRequestMirror {
  private readonly tracked = new Map<string, Tracked>();
  /** Requests that ended and the panel still has to be told, with the tries left. */
  private readonly ending = new Map<string, { state: OwnerRequestSettle["state"]; triesLeft: number }>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private readonly now: () => number;

  constructor(private readonly options: OwnerRequestMirrorOptions) {
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(
      () => void this.refresh(),
      this.options.intervalMs ?? OWNER_REQUEST_MIRROR_INTERVAL_MS,
    );
    this.timer.unref();
    void this.refresh();
  }

  /** Stops reading. What is open on the panel closes by its own deadline; nothing is lost on the WhatsApp side. */
  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  /** One round: reads the list, opens what is new, ends what left. Never throws and never overlaps itself. */
  async refresh(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.round();
    } catch {
      // A round that fails is tried again by the next one; the request itself is untouched.
    } finally {
      this.running = false;
    }
  }

  /** Open requests the mirror knows (for tests and diagnostics). */
  keys(): string[] {
    return [...this.tracked.keys()];
  }

  private async round(): Promise<void> {
    const at = this.now();
    let views: readonly OwnerRequestView[];
    try {
      views = this.options.list(at);
    } catch {
      return;
    }
    const current = new Map<string, OwnerRequestView>();
    for (const view of views) {
      const key = safeKey(view.key);
      if (key !== "" && !current.has(key)) {
        current.set(key, { ...view, key, text: oneLine(view.text) });
      }
    }

    for (const [key, view] of current) {
      if (!this.tracked.has(key)) this.tracked.set(key, { view, opened: false });
    }
    for (const [key, entry] of [...this.tracked]) {
      if (current.has(key)) continue;
      this.tracked.delete(key);
      if (!entry.opened) continue;
      // It left the list: past its deadline it expired, before it somebody answered it (or it was called off).
      this.ending.set(key, {
        state: at >= entry.view.expiresAt ? "expired" : "answered",
        triesLeft: SETTLE_TRIES_MAX,
      });
    }

    for (const [key, entry] of this.tracked) {
      if (entry.opened) continue;
      if (at >= entry.view.expiresAt) continue;
      try {
        const { kind, text, expiresAt } = entry.view;
        await this.options.sink.open({ key, kind, text, expiresAt });
        entry.opened = true;
      } catch {
        // The panel is off or unreachable: the next round tries again while the request still waits.
      }
    }

    for (const [key, ending] of [...this.ending]) {
      try {
        await this.options.sink.settle({ key, state: ending.state });
        this.ending.delete(key);
      } catch {
        ending.triesLeft -= 1;
        if (ending.triesLeft <= 0) this.ending.delete(key);
      }
    }
  }
}
