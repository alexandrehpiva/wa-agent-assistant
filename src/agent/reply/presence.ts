/**
 * "Typing..." indicator in the owner's own chat while the assistant works.
 *
 * - Count of active runs: turns on at the first (`begin`) and only turns off when the last one ends (`end`); a run
 *   that finishes does not clear the indicator of another one still working (queue, wake, revival).
 * - Renewal: WhatsApp presence expires after about 10 s (Baileys 7 README, "Update Presence"); while a run is
 *   active, `composing` is re-sent every `renewMs` (default 8 s).
 * - Best effort: a send failure is ignored and never breaks the request. It does not go through the reply limiter
 *   (presence is not a reply) nor through the interaction policy: it only goes to the owner's own chat.
 */

export type PresenceState = "composing" | "paused";

export interface PresenceTimers {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface PresenceControllerDeps {
  /** Sends the presence to the owner's own chat. */
  send: (state: PresenceState) => Promise<unknown> | unknown;
  /** `assistant.reply.typingIndicator`, read at each start (the current setting applies). */
  enabled?: () => boolean;
  renewMs?: number;
  timers?: PresenceTimers;
}

/** Below the ~10 s after which presence expires on WhatsApp. */
export const PRESENCE_RENEW_MS = 8_000;

const SYSTEM_TIMERS: PresenceTimers = {
  setInterval: (fn, ms) => {
    const handle = setInterval(fn, ms);
    handle.unref?.();
    return handle;
  },
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

export class PresenceController {
  private active = 0;
  private timer: unknown = null;
  private readonly renewMs: number;
  private readonly timers: PresenceTimers;

  constructor(private readonly deps: PresenceControllerDeps) {
    this.renewMs = deps.renewMs ?? PRESENCE_RENEW_MS;
    this.timers = deps.timers ?? SYSTEM_TIMERS;
  }

  /** How many runs hold the indicator right now. */
  get activeCount(): number {
    return this.active;
  }

  /** A run started. Returns the function that ends it (idempotent). */
  begin(): () => void {
    let ended = false;
    this.active += 1;
    if (this.active === 1 && this.isEnabled()) {
      this.send("composing");
      this.timer = this.timers.setInterval(() => this.send("composing"), this.renewMs);
    }
    return () => {
      if (ended) return;
      ended = true;
      this.end();
    };
  }

  /** Turns everything off (pipeline shutdown): stops the renewal and sends `paused` if it was on. */
  dispose(): void {
    this.active = 0;
    this.stop();
  }

  private end(): void {
    this.active = Math.max(0, this.active - 1);
    if (this.active === 0) this.stop();
  }

  private stop(): void {
    if (this.timer === null) return;
    this.timers.clearInterval(this.timer);
    this.timer = null;
    this.send("paused");
  }

  private isEnabled(): boolean {
    try {
      return this.deps.enabled?.() ?? true;
    } catch {
      return false;
    }
  }

  private send(state: PresenceState): void {
    try {
      void Promise.resolve(this.deps.send(state)).catch(() => undefined);
    } catch {
      // best effort
    }
  }
}
