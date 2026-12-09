/**
 * Lines of `wa doctor` about the inbox doorbell. It only READS: the Claude Code session registry, the user and managed
 * settings (the `crossSessionInbound` key) and the last ring recorded by the daemon. It never sends a message to a
 * session (not even a test one) and never writes to the owner's settings.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { DoctorCheck } from "../cli/doctor.js";
import { MIN_CLAUDE_MESSAGING_VERSION, SUPPORTED_PEER_PROTOCOL, WAKE_OUTCOMES } from "./session-wake.js";

export interface WakeDoctorEnv {
  /** `assistant.inbox.enabled` e `assistant.inbox.wakeSessions`. */
  inboxEnabled: boolean;
  wakeSessions: boolean;
  /** `<claudeDir>/sessions`. */
  sessionsDir: string;
  /** Settings files in Claude Code's precedence order for this key (managed, then user). */
  settingsFiles: { scope: "managed" | "user"; file: string }[];
  /** `<stateDir>/inbox-wake.json`. */
  lastWakePath: string;
  pidAlive: (pid: number) => boolean;
  readText?: (file: string) => Promise<string>;
  now: () => number;
}

function versionAtLeast(found: string, min: string): boolean {
  const a = found.split(".").map(Number);
  const b = min.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (Number.isNaN(d)) return false;
    if (d !== 0) return d > 0;
  }
  return true;
}

/** Effective value of `crossSessionInbound` between managed and user (project/local only tighten; not considered here). */
async function inboundSetting(
  env: WakeDoctorEnv,
  read: (f: string) => Promise<string>,
): Promise<{ value: string | null; scope: string | null; file: string | null }> {
  for (const { scope, file } of env.settingsFiles) {
    try {
      const parsed = JSON.parse(await read(file)) as Record<string, unknown>;
      if (typeof parsed.crossSessionInbound === "string")
        return { value: parsed.crossSessionInbound, scope, file };
    } catch {
      // missing or unreadable: keep going
    }
  }
  return { value: null, scope: null, file: null };
}

export async function wakeDoctorChecks(env: WakeDoctorEnv): Promise<DoctorCheck[]> {
  const read = env.readText ?? ((f: string) => readFile(f, "utf8"));
  if (!env.inboxEnabled) return [];
  if (!env.wakeSessions)
    return [
      {
        name: "Session doorbell",
        status: "ok",
        detail: "off (assistant.inbox.wakeSessions is false): notes wait in the box until the session acts",
      },
    ];
  const versions = new Set<string>();
  let live = 0;
  let ready = 0;
  let oldOrUnknown = 0;
  try {
    for (const name of (await readdir(env.sessionsDir)).filter((n) => n.endsWith(".json"))) {
      try {
        const raw = JSON.parse(await read(path.join(env.sessionsDir, name))) as Record<string, unknown>;
        if (typeof raw.pid !== "number" || !env.pidAlive(raw.pid)) continue;
        live += 1;
        const version = typeof raw.version === "string" ? raw.version : "?";
        versions.add(version);
        const okVersion = version !== "?" && versionAtLeast(version, MIN_CLAUDE_MESSAGING_VERSION);
        if (
          okVersion &&
          raw.peerProtocol === SUPPORTED_PEER_PROTOCOL &&
          typeof raw.messagingSocketPath === "string"
        )
          ready += 1;
        else oldOrUnknown += 1;
      } catch {
        // unreadable entry: keep going
      }
    }
  } catch {
    // no registry: live = 0
  }
  let last = "never rang yet";
  try {
    const parsed = JSON.parse(await read(env.lastWakePath)) as { at?: unknown; outcome?: unknown };
    if (typeof parsed.at === "number" && WAKE_OUTCOMES.includes(parsed.outcome as never)) {
      const min = Math.max(0, Math.round((env.now() - parsed.at) / 60_000));
      last = `last ring: ${String(parsed.outcome)} ${min} min ago`;
    }
  } catch {
    // no ring yet
  }
  const channel: DoctorCheck =
    live === 0
      ? {
          name: "Session doorbell",
          status: "warn",
          detail: `no open Claude Code session to check; ${last}`,
          fix: "Open a session and run `wa doctor` again.",
        }
      : oldOrUnknown > 0
        ? {
            name: "Session doorbell",
            status: "warn",
            detail: `${ready}/${live} open sessions have the messaging socket (Claude Code ${[...versions].join(", ")}; needs >= ${MIN_CLAUDE_MESSAGING_VERSION} and peer protocol ${SUPPORTED_PEER_PROTOCOL}); ${last}`,
            fix: "Update Claude Code; sessions without the socket only read the box at their next step.",
          }
        : {
            name: "Session doorbell",
            status: "ok",
            detail: `${ready} open sessions can be rung (Claude Code ${[...versions].join(", ")}); ${last}`,
          };
  const inbound = await inboundSetting(env, read);
  const where = inbound.file ? ` (${inbound.scope}: ${inbound.file})` : "";
  const accept: DoctorCheck =
    inbound.value === "accept"
      ? {
          name: "Sessions accept the doorbell",
          status: "ok",
          detail: `crossSessionInbound is "accept"${where}: idle sessions wake without an approval`,
        }
      : inbound.value === null
        ? {
            name: "Sessions accept the doorbell",
            status: "warn",
            detail:
              "crossSessionInbound is not set: sessions in bypass mode hold the doorbell for an approval (the VS Code extension cannot show it and drops it after 5 minutes); other sessions accept it",
            fix: 'Your decision: add "crossSessionInbound": "accept" to ~/.claude/settings.json (or pick it in /config, "Messages from your other sessions"). Effect: any local process of your user and any of your Claude Code sessions can start a turn in any of your sessions, bypass ones included.',
          }
        : {
            name: "Sessions accept the doorbell",
            status: "warn",
            detail: `crossSessionInbound is "${inbound.value}"${where}: the doorbell is ${inbound.value === "refuse" ? "dropped" : "held"} in every session`,
            fix: 'Set it to "accept" only if you want idle sessions to wake by themselves.',
          };
  return [channel, accept];
}
