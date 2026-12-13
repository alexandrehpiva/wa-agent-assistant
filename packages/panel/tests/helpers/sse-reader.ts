/** Reads a server-sent-events response frame by frame, as the browser's EventSource would. */
export interface SseFrame {
  /** `id:` line, when the frame had one. */
  id: string | null;
  event: string | null;
  data: string | null;
  /** The comment lines (`: ping`), without the colon. */
  comments: string[];
  retry: number | null;
}

export class SseReader {
  readonly frames: SseFrame[] = [];
  /** Everything read, raw, for checks on the wire text. */
  raw = "";
  private pending = "";
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private readonly pump: Promise<void>;
  ended = false;

  constructor(
    response: Response,
    private readonly controller: AbortController,
  ) {
    this.reader = (response.body as ReadableStream<Uint8Array>).getReader();
    this.pump = this.run();
  }

  private async run(): Promise<void> {
    try {
      for (;;) {
        const chunk = await this.reader.read();
        if (chunk.done) break;
        const text = this.decoder.decode(chunk.value, { stream: true });
        this.raw += text;
        this.pending += text;
        let split = this.pending.indexOf("\n\n");
        while (split >= 0) {
          this.frames.push(parseFrame(this.pending.slice(0, split)));
          this.pending = this.pending.slice(split + 2);
          split = this.pending.indexOf("\n\n");
        }
      }
    } catch {
      // Aborted or cut: the reader is done.
    }
    this.ended = true;
  }

  /** Frames of one event name, data parsed as JSON. */
  events(name: string): { id: string | null; data: Record<string, unknown> }[] {
    return this.frames
      .filter((frame) => frame.event === name && frame.data !== null)
      .map((frame) => ({ id: frame.id, data: JSON.parse(frame.data as string) as Record<string, unknown> }));
  }

  /** The `chat` events of one type. */
  chat(type: string) {
    return this.events("chat").filter((event) => event.data.type === type);
  }

  async stop(): Promise<void> {
    this.controller.abort();
    await this.pump;
  }
}

function parseFrame(block: string): SseFrame {
  const frame: SseFrame = { id: null, event: null, data: null, comments: [], retry: null };
  for (const line of block.split("\n")) {
    if (line.startsWith(":")) frame.comments.push(line.slice(1).trim());
    else if (line.startsWith("id: ")) frame.id = line.slice(4);
    else if (line.startsWith("event: ")) frame.event = line.slice(7);
    else if (line.startsWith("data: ")) frame.data = line.slice(6);
    else if (line.startsWith("retry: ")) frame.retry = Number(line.slice(7));
  }
  return frame;
}

/** Opens `/api/stream` the way a browser does: with the owner cookie, optionally resuming. */
export async function openStream(
  origin: string,
  cookie: string,
  options: { lastEventIdHeader?: string; query?: string } = {},
): Promise<SseReader> {
  const controller = new AbortController();
  const response = await fetch(`${origin}/api/stream${options.query ?? ""}`, {
    headers: {
      cookie,
      ...(options.lastEventIdHeader === undefined ? {} : { "last-event-id": options.lastEventIdHeader }),
    },
    signal: controller.signal,
  });
  return new SseReader(response, controller);
}
