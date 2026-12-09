/**
 * Cursor Desktop Bridge client. The endpoint discovery and message calls follow the bridge as observed on one
 * Cursor desktop version; the bridge is not a documented API, so behavior on other versions is not confirmed.
 * Gate Statsig `desktop_bridge` + setting "Allow CLI to access desktop agents".
 */
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import http from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { EnvKey, readEnv } from "../core/env.js";

export interface DesktopBridgeDiscovery {
  path: string;
  protocolVersion: number;
  pid: number;
  socketPath: string;
  token: string;
  appName?: string;
  appVersion?: string;
}

export function desktopBridgeDir(home = homedir()): string {
  return readEnv(EnvKey.CursorDesktopBridgeDir) ?? path.join(home, ".cursor", "desktop-bridge");
}

export function cursorUserDataDir(home = homedir()): string {
  return readEnv(EnvKey.CursorUserDataDir) ?? path.join(home, "Library", "Application Support", "Cursor");
}

function preferredDiscoveryName(userDataDir: string): string {
  return `${createHash("sha256").update(userDataDir).digest("hex").slice(0, 16)}.json`;
}

export async function loadDesktopBridgeDiscovery(
  home = homedir(),
): Promise<{ ok: true; discovery: DesktopBridgeDiscovery } | { ok: false; reason: string }> {
  const dir = desktopBridgeDir(home);
  const preferred = path.join(dir, preferredDiscoveryName(cursorUserDataDir(home)));
  try {
    const raw = await readFile(preferred, "utf8");
    const data = JSON.parse(raw) as Record<string, unknown>;
    if (typeof data.socketPath !== "string" || typeof data.token !== "string") {
      return { ok: false, reason: "discovery_incomplete" };
    }
    return {
      ok: true,
      discovery: {
        path: preferred,
        protocolVersion: typeof data.protocolVersion === "number" ? data.protocolVersion : 0,
        pid: typeof data.pid === "number" ? data.pid : 0,
        socketPath: data.socketPath,
        token: data.token,
        appName: typeof data.appName === "string" ? data.appName : undefined,
        appVersion: typeof data.appVersion === "string" ? data.appVersion : undefined,
      },
    };
  } catch {
    // fall through
  }
  let names: string[] = [];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith(".json"));
  } catch {
    return {
      ok: false,
      reason:
        "bridge_off: ~/.cursor/desktop-bridge missing (enable Cursor Beta «Allow CLI to access desktop agents» and restart when Statsig gate desktop_bridge is on)",
    };
  }
  if (names.length === 0) return { ok: false, reason: "bridge_off: no discovery file" };
  const scored: { path: string; mtimeMs: number }[] = [];
  for (const name of names) {
    const p = path.join(dir, name);
    try {
      scored.push({ path: p, mtimeMs: (await stat(p)).mtimeMs });
    } catch {
      // skip
    }
  }
  scored.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const best = scored[0];
  if (!best) return { ok: false, reason: "bridge_off: no readable discovery" };
  try {
    const data = JSON.parse(await readFile(best.path, "utf8")) as Record<string, unknown>;
    if (typeof data.socketPath !== "string" || typeof data.token !== "string") {
      return { ok: false, reason: "discovery_incomplete" };
    }
    return {
      ok: true,
      discovery: {
        path: best.path,
        protocolVersion: typeof data.protocolVersion === "number" ? data.protocolVersion : 0,
        pid: typeof data.pid === "number" ? data.pid : 0,
        socketPath: data.socketPath,
        token: data.token,
        appName: typeof data.appName === "string" ? data.appName : undefined,
        appVersion: typeof data.appVersion === "string" ? data.appVersion : undefined,
      },
    };
  } catch {
    return { ok: false, reason: "discovery_unreadable" };
  }
}

function postBridge(disc: DesktopBridgeDiscovery, body: object): Promise<unknown> {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: disc.socketPath,
        path: "/",
        method: "POST",
        headers: {
          authorization: `Bearer ${disc.token}`,
          "content-type": "application/json",
          "content-length": payload.byteLength,
        },
        timeout: 30_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown;
          try {
            parsed = JSON.parse(text || "null");
          } catch {
            reject(new Error(`non-JSON ${res.statusCode}: ${text.slice(0, 200)}`));
            return;
          }
          if (res.statusCode && res.statusCode >= 400) {
            reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { body: parsed }));
            return;
          }
          resolve(parsed);
        });
      },
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("timeout"));
    });
    req.write(payload);
    req.end();
  });
}

export async function desktopBridgeStatus(home = homedir()) {
  const loaded = await loadDesktopBridgeDiscovery(home);
  if (!loaded.ok) return { available: false as const, reason: loaded.reason };
  return {
    available: true as const,
    discoveryPath: loaded.discovery.path,
    protocolVersion: loaded.discovery.protocolVersion,
    pid: loaded.discovery.pid,
    appName: loaded.discovery.appName ?? null,
    appVersion: loaded.discovery.appVersion ?? null,
  };
}

export async function desktopBridgeListThreads(home = homedir()) {
  const loaded = await loadDesktopBridgeDiscovery(home);
  if (!loaded.ok) throw new Error(loaded.reason);
  return postBridge(loaded.discovery, { type: "listThreads" });
}

export async function desktopBridgeSendMessage(
  home: string,
  input: { threadId: string; text: string; force?: boolean },
) {
  const loaded = await loadDesktopBridgeDiscovery(home);
  if (!loaded.ok) throw new Error(loaded.reason);
  return postBridge(loaded.discovery, {
    type: "sendMessage",
    threadId: input.threadId,
    text: input.text,
    ...(input.force === undefined ? {} : { force: input.force }),
  });
}
