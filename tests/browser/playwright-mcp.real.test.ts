/**
 * MANUAL, opt-in test against the real browser and the real `@playwright/mcp@0.0.85`. Runs only with
 * `WA_TEST_REAL_BROWSER=1 pnpm exec vitest run tests/browser/playwright-mcp.real.test.ts`; otherwise it is
 * skipped, because it downloads the package with npx and opens the system default browser headless and isolated.
 * It only navigates to a local page on 127.0.0.1 served by the test itself and to `file://` (which must fail).
 */
import { type ChildProcessByStdio, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRealBrowserSetupDeps, resolveBrowserSetup } from "../../src/browser/setup.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

class McpClient {
  private buf = "";
  private id = 0;
  private readonly waiting = new Map<number, (message: Record<string, unknown>) => void>();
  constructor(private readonly child: ChildProcessByStdio<Writable, Readable, null>) {
    child.stdout.on("data", (chunk: Buffer) => {
      this.buf += chunk.toString();
      let i = this.buf.indexOf("\n");
      while (i >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        if (line.trim()) {
          const message = JSON.parse(line) as Record<string, unknown>;
          if (typeof message.id === "number" && this.waiting.has(message.id)) {
            this.waiting.get(message.id)?.(message);
            this.waiting.delete(message.id);
          } else if (message.method === "roots/list") {
            child.stdin.write(
              `${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { roots: [] } })}\n`,
            );
          }
        }
        i = this.buf.indexOf("\n");
      }
    });
  }
  rpc(method: string, params: unknown): Promise<Record<string, unknown>> {
    this.id += 1;
    const id = this.id;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }
  async init(): Promise<void> {
    await this.rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "wa-agent-assistant-test", version: "0" },
    });
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  }
  async call(name: string, args: Record<string, unknown>): Promise<string> {
    const reply = await this.rpc("tools/call", { name, arguments: args });
    const result = reply.result as { content?: { type: string; text?: string }[] } | undefined;
    return (result?.content ?? [])
      .map((c) => (c.type === "text" ? (c.text ?? "") : `[${c.type}]`))
      .join("\n");
  }
  stop(): void {
    this.child.kill("SIGTERM");
  }
}

describe.skipIf(process.env.WA_TEST_REAL_BROWSER !== "1")(
  "session browser against the real @playwright/mcp",
  () => {
    let server: Server;
    let port = 0;
    let tmp = "";
    let work = "";
    let out = "";
    let spec: { command: string; args: string[]; env: Record<string, string> };

    beforeAll(async () => {
      server = createServer((req, res) => {
        if (req.url === "/img.png") {
          res.writeHead(200, { "content-type": "image/png" });
          res.end(PNG);
          return;
        }
        res.writeHead(200, { "content-type": "text/html" });
        res.end('<html><body><h1>local test</h1><img id="pic" alt="pixel" src="/img.png"></body></html>');
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      port = (server.address() as { port: number }).port;
      tmp = mkdtempSync(join(tmpdir(), "wa-real-browser-"));
      work = join(tmp, "project");
      out = join(tmp, "state", "browser", "out");
      mkdirSync(work, { recursive: true });
      const setup = await resolveBrowserSetup({
        ...createRealBrowserSetupDeps({
          settings: { enabled: true, executablePath: null, retentionDays: 7, maxOutputMb: 200 },
          stateDir: join(tmp, "state"),
          home: homedir(),
        }),
      });
      if (!setup.server) throw new Error(`browser unavailable: ${setup.reason}`);
      spec = setup.server;
    }, 60_000);

    afterAll(async () => {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      if (tmp) rmSync(tmp, { recursive: true, force: true });
    });

    function start(args: string[]): McpClient {
      const child = spawn(spec.command, args, {
        cwd: work,
        env: { ...spec.env },
        stdio: ["pipe", "pipe", "inherit"],
      });
      return new McpClient(child);
    }

    /** The same argv as the daemon without `--blocked-origins`: the test page lives on 127.0.0.1, which the real argv blocks. */
    function withoutBlocks(args: string[]): string[] {
      const i = args.indexOf("--blocked-origins");
      return [...args.slice(0, i), ...args.slice(i + 2)];
    }

    it("given the daemon argv without the blocks, when saving an image, then the exact bytes land in the project and a screenshot lands in the out dir; file:// and path escapes fail", async () => {
      const client = start(withoutBlocks(spec.args));
      try {
        await client.init();
        expect(await client.call("browser_navigate", { url: `http://127.0.0.1:${port}/img.png` })).toContain(
          "Page URL: http://127.0.0.1",
        );
        await client.call("browser_take_screenshot", {});
        const shots = readdirSync(out).filter((f) => f.endsWith(".png"));
        expect(shots).toHaveLength(1);
        expect(
          readFileSync(join(out, shots[0] as string))
            .subarray(1, 4)
            .toString(),
        ).toBe("PNG");

        const listing = await client.call("browser_network_requests", { static: true });
        expect(listing).toContain("/img.png");
        await client.call("browser_network_request", {
          index: 1,
          part: "response-body",
          filename: "saved.png",
        });
        expect(readFileSync(join(work, "saved.png")).equals(PNG)).toBe(true);

        expect(await client.call("browser_navigate", { url: "file:///etc/hosts" })).toMatch(/blocked/i);
        await client.call("browser_network_request", {
          index: 1,
          part: "response-body",
          filename: "../escape.png",
        });
        expect(existsSync(join(tmp, "escape.png"))).toBe(false);
        writeFileSync(join(work, ".keep"), "");
      } finally {
        client.stop();
      }
    }, 120_000);

    it("given the exact daemon argv, when navigating to loopback names, then the browser refuses", async () => {
      const client = start(spec.args);
      try {
        await client.init();
        for (const host of ["127.0.0.1", "localhost"]) {
          const reply = await client.call("browser_navigate", { url: `http://${host}:${port}/` });
          expect(reply).toMatch(/ERR_BLOCKED_BY_CLIENT|interrupted|blocked/i);
        }
      } finally {
        client.stop();
      }
    }, 120_000);
  },
);
