/**
 * One server-sent-events connection: frames, the heartbeat comment, and the pending ceiling. A client that reads slower
 * than the panel writes ends up with more than `ceilingBytes` waiting in the socket buffer; it is cut instead of letting
 * memory grow, and the browser reconnects with its last event id and gets what it missed.
 */
import type { Writable } from "node:stream";
import type { TimerHandle, Timers } from "../contracts/chat.js";

export interface SseConnectionOptions {
  timers: Timers;
  /** Period of the heartbeat comment, in ms. */
  heartbeatMs: number;
  /** Bytes allowed to wait unread before the connection is cut. */
  ceilingBytes: number;
  /** `retry:` the browser waits before it reconnects, in ms. */
  retryMs: number;
  /** Called once when the connection ends, whatever the reason. */
  onClose: () => void;
}

export interface SseFrame {
  event: string;
  /** The `id:` line; left out for frames that must not move the resume point. */
  id?: number;
  data: unknown;
}

export class SseConnection {
  private readonly heartbeat: TimerHandle;
  private ended = false;
  /**
   * Bytes allowed to stay unread on top of the ceiling. Until `settle()` there is no limit: a browser that resumes is
   * sent what it missed in one go, which can exceed the ceiling while it is perfectly healthy.
   */
  private allowance = Number.POSITIVE_INFINITY;

  constructor(
    private readonly raw: Writable,
    private readonly options: SseConnectionOptions,
  ) {
    raw.on("error", () => this.close());
    raw.on("close", () => this.close());
    this.write(`retry: ${options.retryMs}\n: connected\n\n`);
    this.heartbeat = options.timers.setInterval(() => this.comment("ping"), options.heartbeatMs);
  }

  get closed(): boolean {
    return this.ended;
  }

  comment(text: string): void {
    this.write(`: ${text}\n\n`);
  }

  send(frame: SseFrame): void {
    const id = frame.id === undefined ? "" : `id: ${frame.id}\n`;
    this.write(`${id}event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`);
  }

  /**
   * The backlog of a resume has been written: from now on the ceiling counts what piles up beyond what is still
   * waiting from the backlog, so a slow client is cut but a big resume is not.
   */
  settle(): void {
    this.allowance = this.raw.writableLength;
  }

  /** Ends the connection; `cut` drops what is still unread instead of waiting for it to drain. */
  close(cut = false): void {
    if (this.ended) return;
    this.ended = true;
    this.options.timers.clearInterval(this.heartbeat);
    if (cut) this.raw.destroy();
    else this.raw.end();
    this.options.onClose();
  }

  private write(chunk: string): void {
    if (this.ended) return;
    this.raw.write(chunk);
    if (this.raw.writableLength > this.options.ceilingBytes + this.allowance) this.close(true);
  }
}
