import { createConnection, type Socket } from "node:net";
import { waitUntil } from "./wait.js";

export interface Reply {
  id: number | null;
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string };
}

/** Fake owner-channel provider: connects to the socket, sends lines and keeps replies and events. */
export class FakeProvider {
  readonly replies: Reply[] = [];
  readonly events: { type: string; [key: string]: unknown }[] = [];
  /** Ordem de chegada: `reply:<id>` ou `event:<tipo>`. */
  readonly arrivals: string[] = [];
  closed = false;
  private nextId = 1;
  private buffer = "";

  private constructor(readonly socket: Socket) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      for (let i = this.buffer.indexOf("\n"); i >= 0; i = this.buffer.indexOf("\n")) {
        const line = this.buffer.slice(0, i);
        this.buffer = this.buffer.slice(i + 1);
        const message = JSON.parse(line) as { event?: FakeProvider["events"][number] } & Reply;
        if (message.event) {
          this.events.push(message.event);
          this.arrivals.push(`event:${message.event.type}`);
        } else {
          this.replies.push(message);
          this.arrivals.push(`reply:${message.id}`);
        }
      }
    });
    socket.on("close", () => {
      this.closed = true;
    });
    socket.on("error", () => undefined);
  }

  static connect(path: string): Promise<FakeProvider> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(path);
      socket.once("error", reject);
      socket.once("connect", () => resolve(new FakeProvider(socket)));
    });
  }

  /** Sends a request and waits for the reply with the same id. */
  async call(method: string, params: object): Promise<Reply> {
    const id = this.nextId++;
    this.socket.write(`${JSON.stringify({ id, method, params })}\n`);
    return waitUntil(() => this.replies.find((reply) => reply.id === id), `reply to ${method}`);
  }

  hello(id = "teams", label = "Teams"): Promise<Reply> {
    return this.call("hello", { protocol: "owner-channel@1", provider: { id, label } });
  }

  raw(text: string): void {
    this.socket.write(text);
  }

  async event(type: string): Promise<(typeof this.events)[number]> {
    return waitUntil(() => this.events.find((event) => event.type === type), `event ${type}`);
  }

  close(): void {
    this.socket.destroy();
  }
}
