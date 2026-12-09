import { describe, expect, it } from "vitest";
import {
  fetchPhoto,
  isPublicAddress,
  type PhotoResolver,
  type PhotoTransport,
  sniffImage,
  type TransportResponse,
} from "../../src/group-assistant/photo-fetch.js";

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0, 0, 0, 0]), Buffer.from("WEBPVP8 ")]);

async function* chunks(...parts: Uint8Array[]): AsyncIterable<Uint8Array> {
  for (const p of parts) yield p;
}

function response(over: Partial<TransportResponse> & { status?: number } = {}): TransportResponse {
  return {
    status: 200,
    headers: { "content-type": "image/jpeg" },
    body: chunks(JPEG),
    destroy: () => undefined,
    ...over,
  };
}

const publicDns: PhotoResolver = async () => [{ address: "93.184.216.34", family: 4 }];

function rig(routes: (url: URL, address: string) => TransportResponse, resolve: PhotoResolver = publicDns) {
  const calls: { url: string; address: string }[] = [];
  const transport: PhotoTransport = async (url, target) => {
    calls.push({ url: url.toString(), address: target.address });
    return routes(url, target.address);
  };
  return { calls, deps: { resolve, transport } };
}

describe("non-public addresses", () => {
  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fe80::1",
    "fc00::1",
    "fd00:ec2::254",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.1",
    "::ffff:a9fe:a9fe",
    "64:ff9b::7f00:1",
    "2002:7f00:1::1",
  ])("given %s, when checked, then it is not public", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each(["93.184.216.34", "8.8.8.8", "172.32.0.1", "2606:2800:220:1:248:1893:25c8:1946"])(
    "given %s, when checked, then it is public",
    (address) => expect(isPublicAddress(address)).toBe(true),
  );
});

describe("safe photo download", () => {
  it("given a public JPEG, when fetched, then the bytes come back typed by their magic bytes and the connection is pinned to the vetted address", async () => {
    const { deps, calls } = rig(() => response());
    const out = await fetchPhoto("https://cdn.portal.example/a.jpg", deps);
    expect(out).toMatchObject({ ok: true, mime: "image/jpeg", host: "cdn.portal.example" });
    expect(calls[0]?.address).toBe("93.184.216.34");
  });

  it.each([
    ["file:///etc/passwd"],
    ["ftp://example.com/a.jpg"],
    ["javascript:alert(1)"],
    ["http://localhost/a.jpg"],
    ["http://foo.localhost/a.jpg"],
    ["http://127.0.0.1/a.jpg"],
    ["http://[::1]/a.jpg"],
    ["http://169.254.169.254/latest/meta-data/"],
    ["http://10.0.0.5/a.jpg"],
    ["http://[::ffff:7f00:1]/a.jpg"],
    ["https://user:pass@cdn.portal.example/a.jpg"],
    ["https://cdn.portal.example:8443/a.jpg"],
    ["http://cdn.portal.example:22/a.jpg"],
    ["not a url"],
  ])("given the blocked URL %s, when fetched, then nothing is requested", async (url) => {
    const { deps, calls } = rig(() => response());
    const out = await fetchPhoto(url, deps);
    expect(out.ok).toBe(false);
    expect(out).toMatchObject({ reason: "blocked" });
    expect(calls).toHaveLength(0);
  });

  it("given a host that resolves to a private address, when fetched, then it is blocked", async () => {
    const { deps, calls } = rig(
      () => response(),
      async () => [{ address: "10.0.0.8", family: 4 }],
    );
    expect(await fetchPhoto("https://internal.portal.example/a.jpg", deps)).toMatchObject({
      ok: false,
      reason: "blocked",
    });
    expect(calls).toHaveLength(0);
  });

  it("given a host with one public and one private address (rebinding), when fetched, then it is blocked", async () => {
    const { deps } = rig(
      () => response(),
      async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ],
    );
    expect(await fetchPhoto("https://rebind.example.com/a.jpg", deps)).toMatchObject({
      ok: false,
      reason: "blocked",
    });
  });

  it("given a redirect to a private IP, when followed, then it is blocked on the second hop", async () => {
    const { deps, calls } = rig((url) =>
      url.hostname === "cdn.portal.example"
        ? response({ status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } })
        : response(),
    );
    expect(await fetchPhoto("https://cdn.portal.example/a.jpg", deps)).toMatchObject({
      ok: false,
      reason: "blocked",
    });
    expect(calls).toHaveLength(1);
  });

  it("given a redirect to a name that resolves to loopback, when followed, then it is blocked", async () => {
    const resolve: PhotoResolver = async (host) =>
      host === "evil.example.com"
        ? [{ address: "127.0.0.1", family: 4 }]
        : [{ address: "93.184.216.34", family: 4 }];
    const { deps } = rig(
      (url) =>
        url.hostname === "cdn.portal.example"
          ? response({ status: 301, headers: { location: "https://evil.example.com/x.jpg" } })
          : response(),
      resolve,
    );
    expect(await fetchPhoto("https://cdn.portal.example/a.jpg", deps)).toMatchObject({
      ok: false,
      reason: "blocked",
    });
  });

  it("given a relative redirect to a public path, when followed, then the image is returned", async () => {
    const { deps, calls } = rig((url) =>
      url.pathname === "/a.jpg" ? response({ status: 302, headers: { location: "/b.jpg" } }) : response(),
    );
    expect(await fetchPhoto("https://cdn.portal.example/a.jpg", deps)).toMatchObject({ ok: true });
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/a.jpg", "/b.jpg"]);
  });

  it("given more than three redirects, when followed, then it gives up", async () => {
    const { deps, calls } = rig((url) =>
      response({ status: 302, headers: { location: `${url.origin}/n${calls.length}.jpg` } }),
    );
    expect(await fetchPhoto("https://cdn.portal.example/a.jpg", deps)).toMatchObject({
      ok: false,
      reason: "failed",
    });
    expect(calls).toHaveLength(4);
  });

  it("given an HTML page labelled as image/jpeg, when the bytes are read, then it is refused (fake type)", async () => {
    const { deps } = rig(() =>
      response({ body: chunks(Buffer.from("<html><script>alert(1)</script></html>")) }),
    );
    expect(await fetchPhoto("https://cdn.portal.example/a.jpg", deps)).toMatchObject({
      ok: false,
      reason: "not_image",
    });
  });

  it("given an HTML Content-Type, when the headers arrive, then it is refused without reading the body", async () => {
    let read = false;
    const { deps } = rig(() =>
      response({
        headers: { "content-type": "text/html; charset=utf-8" },
        body: (async function* () {
          read = true;
          yield JPEG;
        })(),
      }),
    );
    expect(await fetchPhoto("https://cdn.portal.example/a", deps)).toMatchObject({
      ok: false,
      reason: "not_image",
    });
    expect(read).toBe(false);
  });

  it("given an SVG, when fetched, then it is refused", async () => {
    const { deps } = rig(() =>
      response({ headers: { "content-type": "image/svg+xml" }, body: chunks(Buffer.from("<svg/>")) }),
    );
    expect(await fetchPhoto("https://cdn.portal.example/a.svg", deps)).toMatchObject({
      ok: false,
      reason: "not_image",
    });
  });

  it("given a body bigger than the cap with no Content-Length, when streamed, then it is cut at the cap and the connection is closed", async () => {
    let destroyed = false;
    const big = Buffer.concat([JPEG, Buffer.alloc(64)]);
    const { deps } = rig(() =>
      response({
        body: chunks(big, big, big),
        destroy: () => {
          destroyed = true;
        },
      }),
    );
    const out = await fetchPhoto("https://cdn.portal.example/a.jpg", { ...deps, maxBytes: 100 });
    expect(out).toMatchObject({ ok: false, reason: "too_large" });
    expect(destroyed).toBe(true);
  });

  it("given a Content-Length over the cap, when the headers arrive, then it is refused before reading", async () => {
    const { deps } = rig(() =>
      response({ headers: { "content-type": "image/jpeg", "content-length": String(50 * 1024 * 1024) } }),
    );
    expect(await fetchPhoto("https://cdn.portal.example/a.jpg", deps)).toMatchObject({
      ok: false,
      reason: "too_large",
    });
  });

  it("given a non-200 answer, when fetched, then it fails", async () => {
    const { deps } = rig(() => response({ status: 403 }));
    expect(await fetchPhoto("https://cdn.portal.example/a.jpg", deps)).toMatchObject({
      ok: false,
      reason: "failed",
    });
  });

  it("given a transport that never answers, when the timeout passes, then it fails instead of hanging", async () => {
    const transport: PhotoTransport = (_url, _target, { signal }) =>
      new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
    const out = await fetchPhoto("https://cdn.portal.example/a.jpg", {
      resolve: publicDns,
      transport,
      timeoutMs: 30,
    });
    expect(out).toMatchObject({ ok: false, reason: "failed" });
  });

  it("given the request headers of the real transport contract, when built, then no cookies or credentials are part of the interface", async () => {
    const seen: string[] = [];
    const transport: PhotoTransport = async (url, target, options) => {
      seen.push(JSON.stringify({ url: url.toString(), target, hasSignal: !!options.signal }));
      return response();
    };
    await fetchPhoto("https://cdn.portal.example/a.jpg", { resolve: publicDns, transport });
    expect(seen[0]).not.toMatch(/cookie|authorization/i);
  });
});

describe("tipo pelos bytes", () => {
  it("given JPEG, PNG and WebP headers, when sniffed, then each is recognised", () => {
    expect(sniffImage(JPEG)).toBe("image/jpeg");
    expect(sniffImage(PNG)).toBe("image/png");
    expect(sniffImage(WEBP)).toBe("image/webp");
  });
  it("given GIF, HTML or empty bytes, when sniffed, then none is accepted", () => {
    expect(sniffImage(Buffer.from("GIF89a"))).toBeNull();
    expect(sniffImage(Buffer.from("<html>"))).toBeNull();
    expect(sniffImage(Buffer.alloc(0))).toBeNull();
  });
});

describe("transporte real", () => {
  it("given a local server, when requested through the transport, then the connection goes to the vetted address and no cookie or credential is sent", async () => {
    const { createServer } = await import("node:http");
    const { nodeTransport } = await import("../../src/group-assistant/photo-fetch.js");
    let seen: Record<string, string | string[] | undefined> = {};
    const server = createServer((req, res) => {
      seen = req.headers;
      res.writeHead(200, { "content-type": "image/jpeg" });
      res.end(JPEG);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const port = (server.address() as { port: number }).port;
    try {
      // The name in the URL resolves nowhere: it only reaches the server because the connection is pinned to the given address.
      const res = await nodeTransport(
        new URL(`http://photos.invalid:${port}/a.jpg`),
        { address: "127.0.0.1", family: 4 },
        { signal: AbortSignal.timeout(3000) },
      );
      const body: Uint8Array[] = [];
      for await (const c of res.body) body.push(c);
      expect(res.status).toBe(200);
      expect(Buffer.concat(body)).toEqual(JPEG);
      expect(seen.cookie).toBeUndefined();
      expect(seen.authorization).toBeUndefined();
      expect(seen.referer).toBeUndefined();
      expect(seen.host).toBe(`photos.invalid:${port}`);
    } finally {
      server.close();
    }
  });
});
