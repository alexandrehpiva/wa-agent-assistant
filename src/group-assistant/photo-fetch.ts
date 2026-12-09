/**
 * Safe download of a listing photo, done by the DAEMON. The model only chooses the URL; this module does the fetching:
 * http(s) on standard ports only, no credentials in the URL, no cookies, a host that resolves to a public address (all
 * addresses checked and the connection pinned to the checked address, against DNS rebinding), at most 3 redirects
 * (each one checked again), a timeout, the body read as a stream and cut at the cap, and the type confirmed by the
 * magic bytes (the declared Content-Type is not enough). The network is a port (`PhotoTransport`) for the tests.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { GROUP_LIMITS, PHOTO_MIME_TYPES, type PhotoMime } from "./constants.js";

/** Stable reasons for a refusal or failure of the download (never server text). */
export type FetchFailure = "blocked" | "failed" | "not_image" | "too_large";

export type PhotoFetchResult =
  | { ok: true; bytes: Buffer; mime: PhotoMime; host: string }
  | { ok: false; reason: FetchFailure; host: string | null };

export interface TransportResponse {
  status: number;
  headers: Readonly<Record<string, string | undefined>>;
  body: AsyncIterable<Uint8Array>;
  /** Closes the connection (cut at the cap, or an error). */
  destroy(): void;
}

/** Makes ONE GET request to the already checked address; the URL only provides the host (Host/SNI), path and port. */
export type PhotoTransport = (
  url: URL,
  target: { address: string; family: 4 | 6 },
  options: { signal: AbortSignal },
) => Promise<TransportResponse>;

export type PhotoResolver = (host: string) => Promise<{ address: string; family: 4 | 6 }[]>;

const ALLOWED_PORTS = new Set(["", "80", "443"]);

// ---- non-public addresses ----------------------------------------------------------------------

function ipv4Parts(address: string): number[] | null {
  const parts = address.split(".").map((p) => Number(p));
  return parts.length === 4 && parts.every((p) => Number.isInteger(p) && p >= 0 && p <= 255) ? parts : null;
}

function isPrivateV4(address: string): boolean {
  const p = ipv4Parts(address);
  if (!p) return true;
  const [a, b, c] = p as [number, number, number, number];
  return (
    a === 0 || // "this network"
    a === 10 ||
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    (a === 169 && b === 254) || // link-local and cloud metadata (169.254.169.254)
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224 // multicast and reserved
  );
}

/** Expands an IPv6 into 8 groups of 16 bits; `null` if malformed. */
function expandV6(address: string): number[] | null {
  let text = address.toLowerCase().split("%")[0] ?? "";
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const v4 = ipv4Parts(dotted[1] ?? "");
    if (!v4) return null;
    const hi = (((v4[0] ?? 0) << 8) | (v4[1] ?? 0)).toString(16);
    const lo = (((v4[2] ?? 0) << 8) | (v4[3] ?? 0)).toString(16);
    text = `${text.slice(0, dotted.index)}${hi}:${lo}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;
  const groups = [...head, ...(halves.length === 2 ? Array(missing).fill("0") : []), ...tail];
  const nums = groups.map((g) => Number.parseInt(g, 16));
  return nums.length === 8 && nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? nums : null;
}

function isPrivateV6(address: string): boolean {
  const g = expandV6(address);
  if (!g) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (g.every((n) => n === 0)) return true; // ::
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1)
    return true; // ::1
  // IPv4-mapped (::ffff:a.b.c.d) and compatible: the embedded IPv4 decides.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0))
    return isPrivateV4(`${g6 >> 8}.${g6 & 255}.${g7 >> 8}.${g7 & 255}`);
  if (g0 === 0x64 && g1 === 0xff9b) return true; // NAT64: we do not trust the embedded destination
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 (includes fd00:ec2::254, the AWS metadata address)
  if ((g0 & 0xffc0) === 0xfe80) return true; // link-local
  if ((g0 & 0xff00) === 0xff00) return true; // multicast
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // documentation
  if (g0 === 0x2002) return true; // 6to4: embeds an arbitrary IPv4
  return false;
}

/** Is the address public and reachable from the internet (never an internal network, loopback, link-local or metadata)? */
export function isPublicAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return !isPrivateV4(address);
  if (kind === 6) return !isPrivateV6(address);
  return false;
}

// ---- default implementations -------------------------------------------------------------------

export const resolveHost: PhotoResolver = async (host) => {
  const found = await dnsLookup(host, { all: true, verbatim: true });
  return found.map((f) => ({ address: f.address, family: f.family === 6 ? 6 : 4 }));
};

/** Real transport: node:http(s), connection pinned to the checked address, no cookies, no Referer, no credentials. */
export const nodeTransport: PhotoTransport = (url, target, { signal }) =>
  new Promise((resolve, reject) => {
    const secure = url.protocol === "https:";
    const client = secure ? https : http;
    const request = client.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (secure ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: "GET",
        // The connection goes to the already checked address; the name only serves the Host and the SNI.
        lookup: (_host, options, callback) => {
          // Node asks for the list (`all: true`) when it picks the family itself; we always return only the checked address.
          const done = callback as (e: Error | null, address: unknown, family?: number) => void;
          if ((options as { all?: boolean }).all === true)
            done(null, [{ address: target.address, family: target.family }]);
          else done(null, target.address, target.family);
        },
        headers: {
          accept: "image/jpeg,image/png,image/webp;q=0.9,*/*;q=0.1",
          "user-agent": "Mozilla/5.0 (compatible; wa-agent-assistant group assistant)",
          "accept-encoding": "identity",
        },
        signal,
        agent: false,
      },
      (response) => {
        const headers: Record<string, string | undefined> = {};
        for (const [k, v] of Object.entries(response.headers)) headers[k] = Array.isArray(v) ? v[0] : v;
        resolve({
          status: response.statusCode ?? 0,
          headers,
          body: response,
          destroy: () => response.destroy(),
        });
      },
    );
    request.on("error", reject);
    request.end();
  });

// ---- type by bytes -----------------------------------------------------------------------------

/** Image type by magic bytes; `null` if it is not JPEG, PNG or WebP. */
export function sniffImage(bytes: Uint8Array): PhotoMime | null {
  const b = bytes;
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (
    b.length >= 8 &&
    b[0] === 0x89 &&
    b[1] === 0x50 &&
    b[2] === 0x4e &&
    b[3] === 0x47 &&
    b[4] === 0x0d &&
    b[5] === 0x0a &&
    b[6] === 0x1a &&
    b[7] === 0x0a
  )
    return "image/png";
  if (
    b.length >= 12 &&
    String.fromCharCode(b[0] ?? 0, b[1] ?? 0, b[2] ?? 0, b[3] ?? 0) === "RIFF" &&
    String.fromCharCode(b[8] ?? 0, b[9] ?? 0, b[10] ?? 0, b[11] ?? 0) === "WEBP"
  )
    return "image/webp";
  return null;
}

const mimeOf = (contentType: string | undefined): string =>
  (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";

// ---- the download ------------------------------------------------------------------------------

export interface PhotoFetchDeps {
  resolve?: PhotoResolver;
  transport?: PhotoTransport;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
}

/** Checks a URL and returns the address to use; `null` = blocked. */
export async function vetPublicUrl(
  raw: string,
  resolve: PhotoResolver,
): Promise<{ url: URL; address: string; family: 4 | 6 } | null> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (!ALLOWED_PORTS.has(url.port)) return null;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "" || host.toLowerCase() === "localhost" || host.endsWith(".localhost")) return null;
  const literal = isIP(host);
  if (literal !== 0) {
    return isPublicAddress(host) ? { url, address: host, family: literal === 6 ? 6 : 4 } : null;
  }
  const found = await resolve(host).catch(() => []);
  // All addresses must be public: a name with an internal address among them is refused.
  if (found.length === 0 || found.some((f) => !isPublicAddress(f.address))) return null;
  const first = found[0];
  return first ? { url, address: first.address, family: first.family } : null;
}

/** Host for the audit record (never the path or the query). */
export function hostOf(raw: string): string | null {
  try {
    return new URL(raw).hostname.slice(0, 120) || null;
  } catch {
    return null;
  }
}

export async function fetchPhoto(
  rawUrl: string,
  deps: PhotoFetchDeps = {},
  outerSignal?: AbortSignal,
): Promise<PhotoFetchResult> {
  const resolve = deps.resolve ?? resolveHost;
  const transport = deps.transport ?? nodeTransport;
  const maxBytes = deps.maxBytes ?? GROUP_LIMITS.photoMaxBytes;
  const maxRedirects = deps.maxRedirects ?? GROUP_LIMITS.photoMaxRedirects;
  const timeout = AbortSignal.timeout(deps.timeoutMs ?? GROUP_LIMITS.photoFetchTimeoutMs);
  const signal = outerSignal ? AbortSignal.any([timeout, outerSignal]) : timeout;
  let current = rawUrl;
  let host = hostOf(rawUrl);
  try {
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const vetted = await vetPublicUrl(current, resolve);
      if (!vetted) return { ok: false, reason: "blocked", host };
      host = vetted.url.hostname;
      const response = await transport(
        vetted.url,
        { address: vetted.address, family: vetted.family },
        { signal },
      );
      if (response.status >= 300 && response.status < 400) {
        response.destroy();
        const location = response.headers.location;
        if (!location || hop === maxRedirects) return { ok: false, reason: "failed", host };
        try {
          current = new URL(location, vetted.url).toString();
        } catch {
          return { ok: false, reason: "failed", host };
        }
        continue;
      }
      if (response.status !== 200) {
        response.destroy();
        return { ok: false, reason: "failed", host };
      }
      if (!(PHOTO_MIME_TYPES as readonly string[]).includes(mimeOf(response.headers["content-type"]))) {
        response.destroy();
        return { ok: false, reason: "not_image", host };
      }
      const declared = Number(response.headers["content-length"]);
      if (Number.isFinite(declared) && declared > maxBytes) {
        response.destroy();
        return { ok: false, reason: "too_large", host };
      }
      const chunks: Uint8Array[] = [];
      let total = 0;
      for await (const chunk of response.body) {
        total += chunk.length;
        if (total > maxBytes) {
          response.destroy();
          return { ok: false, reason: "too_large", host };
        }
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      const mime = sniffImage(bytes);
      if (mime === null) return { ok: false, reason: "not_image", host };
      return { ok: true, bytes, mime, host };
    }
    return { ok: false, reason: "failed", host };
  } catch {
    // Timeout, refused connection, reset: the photo is skipped; the exact reason does not matter to the group.
    return { ok: false, reason: "failed", host };
  }
}
