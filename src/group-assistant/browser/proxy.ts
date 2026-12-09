/**
 * Pinning proxy of the group browser. The headless Chromium goes out through THIS proxy (127.0.0.1, random port): the
 * proxy resolves the name, checks that ALL addresses are public and connects to the checked address. The browser never
 * resolves anything, so DNS rebinding, redirects to an internal network, literal IPs and page subresources do not get
 * through (a single exit point for everything). Ports 80 and 443 only. No authentication of its own: it listens on
 * loopback only and the only one who has the address is the daemon's browser.
 */
import http from "node:http";
import net, { isIP } from "node:net";
import { isPublicAddress, type PhotoResolver, resolveHost } from "../photo-fetch.js";

const ALLOWED_PORTS = new Set([80, 443]);
const IDLE_MS = 30_000;

export interface ProxyDeps {
  resolve?: PhotoResolver;
  /** Opens the connection to the checked address (tests replace it). */
  connect?: (target: { address: string; port: number }) => net.Socket;
  /** Called for each refused destination (the host only, never the path or query). */
  onBlocked?: (host: string, reason: "private_network" | "port" | "invalid") => void;
  /** Test hook: also accepts loopback addresses (never in production). */
  allowAddress?: (address: string) => boolean;
  /** Test hook: also accepts this port (production only 80 and 443). */
  allowPort?: (port: number) => boolean;
}

export interface PinnedProxy {
  port: number;
  close(): Promise<void>;
}

async function pin(
  host: string,
  port: number,
  deps: ProxyDeps,
): Promise<{ address: string; port: number } | "port" | "private_network" | "invalid"> {
  if (!ALLOWED_PORTS.has(port) && !deps.allowPort?.(port)) return "port";
  const bare = host.replace(/^\[|\]$/g, "");
  if (bare === "" || bare.toLowerCase() === "localhost" || bare.toLowerCase().endsWith(".localhost"))
    return "private_network";
  const okAddress = (address: string): boolean => deps.allowAddress?.(address) ?? isPublicAddress(address);
  if (isIP(bare) !== 0) return okAddress(bare) ? { address: bare, port } : "private_network";
  const found = await (deps.resolve ?? resolveHost)(bare).catch(() => []);
  if (found.length === 0) return "invalid";
  if (found.some((f) => !okAddress(f.address))) return "private_network";
  const first = found[0];
  return first ? { address: first.address, port } : "invalid";
}

export async function createPinnedProxy(deps: ProxyDeps = {}): Promise<PinnedProxy> {
  const connect = deps.connect ?? ((t) => net.connect({ host: t.address, port: t.port }));
  const sockets = new Set<net.Socket>();
  const track = (socket: net.Socket): void => {
    sockets.add(socket);
    socket.setTimeout(IDLE_MS, () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
  };

  const server = http.createServer(async (req, res) => {
    // Absolute form (`GET http://host/path`): plain HTTP going through the proxy.
    let url: URL;
    try {
      url = new URL(req.url ?? "");
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (url.protocol !== "http:") {
      res.writeHead(400).end();
      return;
    }
    const target = await pin(url.hostname, Number(url.port || 80), deps);
    if (typeof target === "string") {
      deps.onBlocked?.(url.hostname, target);
      res.writeHead(403, { "content-type": "text/plain" }).end("blocked");
      return;
    }
    const headers = { ...req.headers };
    for (const name of Object.keys(headers)) if (name.startsWith("proxy-")) delete headers[name];
    const upstream = http.request(
      {
        host: target.address,
        port: target.port,
        path: `${url.pathname}${url.search}`,
        method: req.method,
        headers: { ...headers, host: url.host },
        createConnection: () => connect(target),
      },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      },
    );
    upstream.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
    req.pipe(upstream);
  });
  server.on("connection", track);

  // HTTPS: a CONNECT tunnel to the checked address; TLS is between the browser and the site.
  server.on("connect", async (req, clientSocket: net.Socket, head) => {
    const [host = "", portText = "443"] = (req.url ?? "").includes("]")
      ? [(req.url ?? "").slice(0, (req.url ?? "").lastIndexOf(":")), (req.url ?? "").split(":").at(-1)]
      : (req.url ?? "").split(":");
    const target = await pin(host, Number(portText), deps);
    if (typeof target === "string") {
      deps.onBlocked?.(host, target);
      clientSocket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const upstream = connect(target);
    track(upstream);
    upstream.once("connect", () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.once("error", () => clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
  });

  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    close: () =>
      new Promise<void>((done) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => done());
      }),
  };
}
