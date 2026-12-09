/**
 * Client of the local credential-vault socket (agent-vault): one JSON line per message.
 * Request `{ id, method, params }`, response `{ id, ok, result | error: { code } }`, notice `{ notice }` (after
 * `subscribe`). Only the `VaultBridge` uses it; the rest of the daemon talks to it through `VaultLink`.
 *
 * What does NOT live here: parameters, results and lines never go to a log. A vault error arrives only as a code.
 * Before connecting, checks that the socket belongs to the current user and that its folder is not writable by
 * others (same rule as the vault's "same user" mode): avoids talking to a fake socket planted by another user.
 */
import { createConnection, type Socket } from "node:net";
import { isOwnSocket } from "../core/own-socket.js";

export { isOwnSocket };
export const LINK_UNAVAILABLE = "vault_unavailable";
export const LINK_UNTRUSTED = "untrusted_socket";
export const LINK_TIMEOUT = "timeout";
export const LINK_CLOSED = "connection_closed";
const MAX_BUFFER_BYTES = 256 * 1024;

export class VaultLinkError extends Error {
  constructor(readonly code: string) {
    super(`agent-vault: ${code}`);
    this.name = "VaultLinkError";
  }
}

export interface VaultNoticeLine {
  type: string;
  at?: number;
  shortCode?: string;
  text?: string;
  until?: number;
  closed?: string;
  approval?: unknown;
  /** `code_needed`: carries no secret value. */
  codeKind?: string;
  itemLabel?: string;
  expiresAt?: number;
}

/** What the bridge needs from the vault; tests use an in-memory implementation. */
export interface VaultLink {
  call(method: string, params: object): Promise<unknown>;
  onNotice(listener: (notice: VaultNoticeLine) => void): void;
  onClose(listener: () => void): void;
  close(): void;
}

export type VaultConnector = () => Promise<VaultLink>;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

class SocketVaultLink implements VaultLink {
  private nextId = 1;
  private buffer = "";
  private closed = false;
  private readonly pending = new Map<number, PendingCall>();
  private readonly noticeListeners: ((notice: VaultNoticeLine) => void)[] = [];
  private readonly closeListeners: (() => void)[] = [];

  constructor(
    private readonly socket: Socket,
    private readonly timeoutMs: number,
  ) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.onData(chunk));
    socket.on("error", () => this.shutdown());
    socket.on("close", () => this.shutdown());
  }

  call(method: string, params: object): Promise<unknown> {
    if (this.closed) return Promise.reject(new VaultLinkError(LINK_CLOSED));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new VaultLinkError(LINK_TIMEOUT));
      }, this.timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  onNotice(listener: (notice: VaultNoticeLine) => void): void {
    this.noticeListeners.push(listener);
  }

  onClose(listener: () => void): void {
    this.closeListeners.push(listener);
  }

  close(): void {
    this.socket.destroy();
    this.shutdown();
  }

  private shutdown(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, call] of this.pending) {
      clearTimeout(call.timer);
      call.reject(new VaultLinkError(LINK_CLOSED));
      this.pending.delete(id);
    }
    for (const listener of this.closeListeners) listener();
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > MAX_BUFFER_BYTES) {
      this.close();
      return;
    }
    for (let index = this.buffer.indexOf("\n"); index >= 0; index = this.buffer.indexOf("\n")) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (line.trim() !== "") this.onLine(line);
    }
  }

  private onLine(line: string): void {
    let message: {
      id?: unknown;
      ok?: boolean;
      result?: unknown;
      error?: { code?: string };
      notice?: VaultNoticeLine;
    };
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.notice) {
      for (const listener of this.noticeListeners) listener(message.notice);
      return;
    }
    if (typeof message.id !== "number") return;
    const call = this.pending.get(message.id);
    if (!call) return;
    this.pending.delete(message.id);
    clearTimeout(call.timer);
    if (message.ok) call.resolve(message.result);
    else call.reject(new VaultLinkError(message.error?.code ?? "internal"));
  }
}

export function socketConnector(socketPath: string, timeoutMs = 15_000): VaultConnector {
  return () =>
    new Promise<VaultLink>((resolve, reject) => {
      if (!isOwnSocket(socketPath)) return reject(new VaultLinkError(LINK_UNTRUSTED));
      const socket = createConnection(socketPath);
      const onError = (): void => reject(new VaultLinkError(LINK_UNAVAILABLE));
      socket.once("error", onError);
      socket.once("connect", () => {
        socket.off("error", onError);
        resolve(new SocketVaultLink(socket, timeoutMs));
      });
    });
}
