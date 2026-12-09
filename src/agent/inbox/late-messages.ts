/**
 * Coordinator of owner messages that arrived late. A single count for both paths (the startup scan of the
 * `InboxWatcher` and the batch that arrives live after reconnecting without a restart): each message that is too
 * old is noted here. When the batch ends (a window without new late messages; the driver does not expose the end of
 * the offline history to the assistant layer) the coordinator triggers ONE recovery:
 * - `act` (default): an assistant turn with the late messages, as if they were new;
 * - `ask`: only lists them and opens the card "1 run all, 2 choose, 3 discard";
 * - assistant paused: only the notice, the messages stay stored.
 */
import type { Clock } from "../../core/agent-ports.js";
import { LateMessagesMode } from "../../policy/assistant-config-schema.js";
import type { AgentPipeline } from "../pipeline.js";
import { LATE_MAX_WAIT_MS, LATE_QUIET_WINDOW_MS } from "./late-types.js";

export interface LateMessagesDeps {
  clock: Clock;
  logger: { warn(obj: object, msg: string): void; error(obj: object, msg: string): void };
  mode(): LateMessagesMode;
  pipeline: Pick<AgentPipeline, "recoverLate" | "offerLate" | "digestStale" | "isPaused">;
  quietWindowMs?: number;
  maxWaitMs?: number;
}

export class LateMessages {
  /** id -> send time, of the late messages counted since the last recovery. */
  private readonly noted = new Map<string, number>();
  private cancelQuiet: (() => void) | null = null;
  private cancelMax: (() => void) | null = null;
  private running: Promise<void> = Promise.resolve();

  constructor(private readonly deps: LateMessagesDeps) {}

  /** How many late messages are counted and not yet recovered. */
  get count(): number {
    return this.noted.size;
  }

  /** Notes a message that is too old (any path). Each new one restarts the no-new-messages window. */
  note(messageId: string, sentAt: number): void {
    this.noted.set(messageId, sentAt);
    this.arm();
  }

  /** The path that noted messages finished scanning (end of the startup scan): closes the batch after the short window. */
  settle(): void {
    if (this.noted.size > 0) this.arm();
  }

  /** Waits for the recovery in progress (tests and shutdown). */
  async flush(): Promise<void> {
    await this.running;
  }

  stop(): void {
    this.cancelQuiet?.();
    this.cancelMax?.();
    this.cancelQuiet = null;
    this.cancelMax = null;
  }

  private arm(): void {
    const quiet = this.deps.quietWindowMs ?? LATE_QUIET_WINDOW_MS;
    this.cancelQuiet?.();
    this.cancelQuiet = this.deps.clock.setTimer(() => this.fire(), quiet);
    if (this.cancelMax === null) {
      // A continuous stream does not postpone the recovery forever.
      this.cancelMax = this.deps.clock.setTimer(() => this.fire(), this.deps.maxWaitMs ?? LATE_MAX_WAIT_MS);
    }
  }

  private fire(): void {
    this.stop();
    if (this.noted.size === 0) return;
    const ids = [...this.noted.keys()];
    const oldest = Math.min(...this.noted.values());
    this.noted.clear();
    this.running = this.running
      .then(() => this.recover(ids, oldest))
      .catch((error) => {
        this.deps.logger.error(
          { err: error instanceof Error ? error.message : String(error) },
          "late message recovery failed",
        );
      });
  }

  private async recover(ids: readonly string[], oldestSentAt: number): Promise<void> {
    const { pipeline } = this.deps;
    if (pipeline.isPaused()) {
      await pipeline.digestStale(ids.length, this.deps.clock.now() - oldestSentAt);
      return;
    }
    if (this.deps.mode() === LateMessagesMode.Ask) {
      await pipeline.offerLate({ ids });
      return;
    }
    await pipeline.recoverLate({ ids });
  }
}
