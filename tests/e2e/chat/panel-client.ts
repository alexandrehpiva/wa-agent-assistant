/**
 * What a browser does against the panel, for the end-to-end tests: the owner's cookie and Origin on writes, the JSON
 * routes under `/api/chat/*`, and a reader of the `/api/stream` event stream that can be cut and resumed with
 * `Last-Event-ID`, as a browser does by itself when the network drops.
 */
import {
  type ChatEvent,
  ChatEventType,
  type ChatSseData,
  chatSseDataSchema,
  type FileRef,
} from "@wa-agent/contracts";
import type { Panel } from "./stack.js";

export interface HttpAnswer<T = unknown> {
  status: number;
  body: T;
}

export class PanelClient {
  constructor(private readonly panel: Pick<Panel, "url" | "cookie">) {}

  private async call<T>(
    method: string,
    path: string,
    body?: unknown,
    over: Record<string, string> = {},
  ): Promise<HttpAnswer<T>> {
    const response = await fetch(`${this.panel.url}${path}`, {
      method,
      headers: {
        cookie: this.panel.cookie,
        origin: this.panel.url,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...over,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text === "" ? null : JSON.parse(text);
    } catch {
      parsed = text;
    }
    return { status: response.status, body: parsed as T };
  }

  send(text: string, extra: Record<string, unknown> = {}, clientId?: string) {
    return this.call<{ message: { id: string; text: string } }>("POST", "/api/chat/messages", {
      clientId: clientId ?? `c-${Math.random().toString(36).slice(2, 12)}`,
      text,
      ...extra,
    });
  }
  history(query = "") {
    return this.call<{
      messages: { id: string; seq: number; role: string; text: string; cards: unknown[] }[];
    }>("GET", `/api/chat/messages${query}`);
  }
  state() {
    return this.call<
      Record<string, unknown> & {
        lastEventId: number;
        status: string;
        turnId: string | null;
        queuePosition: number | null;
        pendingApprovals: { approvalId: string }[];
        pendingGate: { gateId: string } | null;
      }
    >("GET", "/api/chat/state");
  }
  summary() {
    return this.call<{ summary: { text: string; at: number; edited: boolean } | null }>(
      "GET",
      "/api/chat/summary",
    );
  }
  setSummary(text: string) {
    return this.call<{ summary: { text: string; at: number; edited: boolean } | null }>(
      "PUT",
      "/api/chat/summary",
      { text },
    );
  }
  clearSummary() {
    return this.call<{ summary: null }>("DELETE", "/api/chat/summary");
  }
  search(query: string) {
    return this.call<{ results: { messageId: string; seq: number; excerpt: string }[] }>(
      "GET",
      `/api/chat/search?q=${encodeURIComponent(query)}`,
    );
  }
  cancel() {
    return this.call<{ cancelled: boolean }>("POST", "/api/chat/cancel", {});
  }
  newConversation() {
    return this.call<{ rotatedAt: number }>("POST", "/api/chat/new", {});
  }
  decide(approvalId: string, decision: "approve" | "reject") {
    return this.call<{ state: string }>("POST", `/api/chat/approvals/${approvalId}/decision`, { decision });
  }
  submitCode(gateId: string, code: string) {
    return this.call<{ result: string; attemptsLeft: number }>("POST", `/api/chat/gates/${gateId}/code`, {
      code,
    });
  }
  /** Uploads one file the way the browser does: multipart, one `file` part. */
  async upload(name: string, content: Uint8Array): Promise<HttpAnswer<{ file: FileRef }>> {
    const form = new FormData();
    form.append("file", new Blob([Buffer.from(content)]), name);
    const response = await fetch(`${this.panel.url}/api/chat/files`, {
      method: "POST",
      headers: { cookie: this.panel.cookie, origin: this.panel.url },
      body: form,
    });
    return { status: response.status, body: (await response.json()) as { file: FileRef } };
  }
  /** The bytes of a file, as a link or the owner's cookie would fetch them. */
  async download(path: string, headers: Record<string, string> = {}) {
    const response = await fetch(`${this.panel.url}${path}`, {
      headers: { cookie: this.panel.cookie, ...headers },
    });
    return {
      status: response.status,
      headers: response.headers,
      bytes: new Uint8Array(await response.arrayBuffer()),
    };
  }
  link(id: string) {
    return this.call<{ url: string; expiresAt: number }>("GET", `/api/chat/files/${id}/link`);
  }
  pin(messageId: string) {
    return this.call<{ pins: { messageId: string }[] }>("POST", `/api/chat/messages/${messageId}/pin`, {});
  }
  unpin(messageId: string) {
    return this.call<{ pins: { messageId: string }[] }>("DELETE", `/api/chat/messages/${messageId}/pin`);
  }
  /** A write with a header set by the test (an Origin that is not the panel's, or none). */
  raw(method: string, path: string, body: unknown, headers: Record<string, string>) {
    return this.call<unknown>(method, path, body, headers);
  }
}

/** One frame of the SSE stream. */
export interface Frame {
  event: string;
  id: string | null;
  data: string;
}

/** Reads `/api/stream` like a browser tab: it counts as an open tab for the assistant while it is connected. */
export class ChatStream {
  readonly frames: Frame[] = [];
  readonly events: ChatEvent[] = [];
  /** `chat.connection` frames and anything else that is not an assistant event. */
  readonly others: ChatSseData[] = [];
  private controller = new AbortController();
  private done: Promise<void> = Promise.resolve();
  private waiters: (() => void)[] = [];
  /** Highest `id:` seen; what a browser sends back as `Last-Event-ID`. */
  lastId: number | null = null;
  status = 0;

  constructor(private readonly panel: Pick<Panel, "url" | "cookie">) {}

  /** Opens the stream; `lastEventId` goes as the header (a resume) or as the query (the first connection of a page). */
  async open(options: { header?: number | null; query?: number | null } = {}): Promise<void> {
    this.controller = new AbortController();
    const query =
      options.query === undefined || options.query === null ? "" : `?lastEventId=${options.query}`;
    const response = await fetch(`${this.panel.url}/api/stream${query}`, {
      headers: {
        cookie: this.panel.cookie,
        accept: "text/event-stream",
        ...(options.header === undefined || options.header === null
          ? {}
          : { "last-event-id": String(options.header) }),
      },
      signal: this.controller.signal,
    });
    this.status = response.status;
    if (!response.ok || response.body === null) throw new Error(`stream answered ${response.status}`);
    this.done = this.read(response.body).catch(() => undefined);
  }

  private async read(body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let cut = buffer.indexOf("\n\n");
      while (cut >= 0) {
        this.accept(buffer.slice(0, cut));
        buffer = buffer.slice(cut + 2);
        cut = buffer.indexOf("\n\n");
      }
    }
  }

  private accept(block: string): void {
    let event = "message";
    let id: string | null = null;
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith(":") || line.startsWith("retry:")) continue;
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("id:")) id = line.slice(3).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (data.length === 0 && id === null) return;
    const frame: Frame = { event, id, data: data.join("\n") };
    this.frames.push(frame);
    if (id !== null) {
      const n = Number(id);
      if (Number.isFinite(n)) this.lastId = Math.max(this.lastId ?? 0, n);
    }
    if (event === "chat") {
      const parsed = chatSseDataSchema.safeParse(JSON.parse(frame.data));
      if (!parsed.success) throw new Error(`a chat frame is not valid: ${parsed.error.message}`);
      if ("type" in parsed.data && Object.values(ChatEventType).includes(parsed.data.type as never)) {
        this.events.push(parsed.data as ChatEvent);
      } else this.others.push(parsed.data);
    }
    for (const wake of this.waiters.splice(0)) wake();
  }

  /** Drops the connection the way a lost network does (no goodbye). */
  async drop(): Promise<void> {
    this.controller.abort();
    await this.done;
  }

  ofType<T extends ChatEvent["type"]>(type: T): Extract<ChatEvent, { type: T }>[] {
    return this.events.filter((e): e is Extract<ChatEvent, { type: T }> => e.type === type);
  }

  /** Waits for a fact in the events read so far; a deadline turns a stuck wait into a readable error. */
  async waitFor<T>(read: () => T | undefined | false | null, what: string, timeoutMs = 10_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = read();
      if (value) return value;
      const left = deadline - Date.now();
      if (left <= 0) {
        throw new Error(
          `timed out waiting for ${what}; events so far: ${this.events.map((e) => e.type).join(", ")}`,
        );
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(left, 100));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }
}

/**
 * The text of an answer as the screen builds it from the stream: a delta replaces the tail of the text from its offset,
 * a snapshot replaces the whole text, and the final message replaces everything (spec 2.2).
 */
export function buildScreenText(events: readonly ChatEvent[], turnId: string): string {
  let text = "";
  for (const e of events) {
    if (e.type === ChatEventType.AssistantDelta && e.turnId === turnId)
      text = text.slice(0, e.offset) + e.text;
    else if (e.type === ChatEventType.AssistantSnapshot && e.turnId === turnId) text = e.text;
    else if (e.type === ChatEventType.AssistantMessage && e.turnId === turnId) text = e.message.text;
  }
  return text;
}
