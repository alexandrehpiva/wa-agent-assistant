/** Pieces of the group browser tests: a local HTTP server of pages and the real session (the machine's Chromium). */
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findChromium } from "../../../src/group-assistant/browser/launcher.js";
import { createPinnedProxy, type PinnedProxy } from "../../../src/group-assistant/browser/proxy.js";
import { BrowserSession } from "../../../src/group-assistant/browser/session.js";

export const CHROMIUM = findChromium();

export interface TestSite {
  origin: string;
  port: number;
  hits: string[];
  close(): Promise<void>;
}

export const PAGES: Record<
  string,
  { body: string; type?: string; status?: number; headers?: Record<string, string> }
> = {
  "/": {
    body: `<html><head><title>Test shop</title><meta property="og:image" content="/foto.png"></head><body>
      <h1>Laptop X</h1><p>Price $ 3,999</p>
      <label>Postal code <input id="postal" name="postal" placeholder="Postal code"></label>
      <button onclick="document.getElementById('shipping').innerText='Shipping $ 25.90 to ' + document.getElementById('postal').value">Calculate shipping</button>
      <div id="shipping"></div>
      <a href="/product">Product</a> <a href="/checkout">Complete purchase</a> <a href="/account/password">Password</a>
      <input type="password" id="pw"><input type="file" id="file">
      <a id="dl" href="/file.bin" download>Download</a>
      <form method="post" action="/submit"><input name="q" value="x"><button id="send" type="submit">Send</button></form>
      <a href="/redirect-private">Redirect</a>
      <img src="/foto.png" width="400" height="400">
    </body></html>`,
  },
  "/modal": {
    body: `<html><head><title>Modal shop</title>
      <link rel="canonical" href="/p/laptop-x?utm_source=feed&ref=abc"></head><body>
      <h1>Laptop X</h1>
      <a href="/product?utm_source=mail&id=7">View product</a>
      <button id="open" onclick="openDialog()">Ship to postal code</button>
      <script>
        function openDialog() {
          setTimeout(() => {
            const d = document.createElement("div");
            d.id = "dlg";
            d.setAttribute("role", "dialog");
            d.style.cssText = "position:fixed;top:60px;left:60px;width:420px;background:#fff;border:1px solid #000;padding:12px";
            d.innerHTML = "<p>Enter the delivery postal code</p><input id='modal-postal' placeholder='Postal code'><button id='ok'>Confirm</button>";
            document.body.appendChild(d);
            document.getElementById("ok").onclick = () => {
              document.getElementById("res").innerText = "Shipping to " + document.getElementById("modal-postal").value;
            };
          }, 700);
        }
      </script>
      <div id="res"></div>
    </body></html>`,
  },
  "/product": { body: "<html><title>Product</title><body><h1>Product 123</h1></body></html>" },
  "/checkout": { body: "<html><title>Checkout</title><body>pague aqui</body></html>" },
  "/account/password": { body: "<html><title>Password</title><body>trocar senha</body></html>" },
  "/file.bin": {
    body: "BINARY",
    type: "application/octet-stream",
    headers: { "content-disposition": "attachment; filename=a.bin" },
  },
  "/submit": { body: "<html><title>Sent</title><body>received</body></html>" },
};

export async function startSite(): Promise<TestSite> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    if (req.url === "/redirect-private") {
      res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
      return res.end();
    }
    if (req.url === "/foto.png") {
      res.writeHead(200, { "content-type": "image/png" });
      return res.end(
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
          "base64",
        ),
      );
    }
    const page = PAGES[req.url?.split("?")[0] ?? "/"] ?? { body: "not found", status: 404 };
    res.writeHead(page.status ?? 200, {
      "content-type": page.type ?? "text/html; charset=utf-8",
      ...page.headers,
    });
    res.end(page.body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    port,
    hits,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

export interface LiveSession {
  session: BrowserSession;
  proxy: PinnedProxy;
  proxyBlocked: string[];
  dir: string;
  stop(): Promise<void>;
}

/** Real session; the only difference from production is accepting the local server (loopback and its port). */
export async function startSession(
  site: TestSite,
  options: { logged?: boolean; limits?: ConstructorParameters<typeof BrowserSession>[0]["limits"] } = {},
): Promise<LiveSession> {
  const proxyBlocked: string[] = [];
  const proxy = await createPinnedProxy({
    allowAddress: (address) => address === "127.0.0.1",
    allowPort: (port) => port === site.port,
    onBlocked: (host, reason) => proxyBlocked.push(`${host}:${reason}`),
  });
  const dir = mkdtempSync(join(tmpdir(), "wa-group-browser-test-"));
  const session = new BrowserSession({
    executable: CHROMIUM as string,
    profileDir: dir,
    proxyPort: proxy.port,
    ...(options.logged ? { logged: { profileDirectory: "Default" } } : {}),
    isPublic: async (url) => new URL(url).hostname === "127.0.0.1" && new URL(url).port === String(site.port),
    ...(options.limits ? { limits: options.limits } : {}),
  });
  return {
    session,
    proxy,
    proxyBlocked,
    dir,
    stop: async () => {
      await session.close();
      await proxy.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
