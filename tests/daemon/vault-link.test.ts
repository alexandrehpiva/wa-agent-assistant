import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isOwnSocket, LINK_UNTRUSTED, socketConnector, VaultLinkError } from "../../src/daemon/vault-link.js";

let dir: string | null = null;
let server: Server | null = null;
afterEach(() => {
  server?.close();
  server = null;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

function listen(mode: number): Promise<{ path: string; sockets: Socket[]; received: string[] }> {
  dir = mkdtempSync(join(tmpdir(), "wa-vault-link-"));
  chmodSync(dir, mode);
  const path = join(dir, "agent-vault.sock");
  const sockets: Socket[] = [];
  const received: string[] = [];
  server = createServer((socket) => {
    sockets.push(socket);
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      for (const line of chunk.split("\n").filter(Boolean)) {
        received.push(line);
        const { id, method } = JSON.parse(line) as { id: number; method: string };
        if (method === "boom")
          socket.write(`${JSON.stringify({ id, ok: false, error: { code: "panic" } })}\n`);
        else {
          socket.write(`${JSON.stringify({ notice: { type: "panic", text: "x" } })}\n`);
          socket.write(`${JSON.stringify({ id, ok: true, result: { method } })}\n`);
        }
      }
    });
  });
  return new Promise((resolve) => server?.listen(path, () => resolve({ path, sockets, received })));
}

describe("socket link to the vault", () => {
  it("Given the vault socket of the same user, When calling, Then replies, notices and error codes arrive", async () => {
    const { path, received } = await listen(0o700);
    expect(isOwnSocket(path)).toBe(true);
    const link = await socketConnector(path)();
    const notices: string[] = [];
    link.onNotice((n) => notices.push(n.type));
    await expect(link.call("ping", {})).resolves.toEqual({ method: "ping" });
    expect(notices).toEqual(["panic"]);
    await expect(link.call("boom", {})).rejects.toMatchObject({ code: "panic" });
    expect(received).toHaveLength(2);
    link.close();
  });

  it("Given the vault closes the connection, When a call is pending, Then it fails closed and onClose fires", async () => {
    const { path, sockets } = await listen(0o700);
    const link = await socketConnector(path)();
    let closed = false;
    link.onClose(() => {
      closed = true;
    });
    sockets[0]?.destroy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closed).toBe(true);
    await expect(link.call("ping", {})).rejects.toBeInstanceOf(VaultLinkError);
  });

  it("Given a socket folder writable by group, When connecting, Then the socket is refused as untrusted", async () => {
    const { path } = await listen(0o770);
    expect(isOwnSocket(path)).toBe(false);
    await expect(socketConnector(path)()).rejects.toMatchObject({ code: LINK_UNTRUSTED });
  });

  it("Given a socket owned by another uid, When checking, Then it is not ours", async () => {
    const { path } = await listen(0o700);
    expect(isOwnSocket(path, (process.getuid?.() ?? 0) + 1)).toBe(false);
  });

  it("Given no socket at all, When connecting, Then it is refused without throwing from the checker", async () => {
    expect(isOwnSocket("/nonexistent/agent-vault.sock")).toBe(false);
  });
});
