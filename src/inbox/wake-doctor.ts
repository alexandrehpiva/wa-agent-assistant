/**
 * Lines of `wa doctor` about the inbox doorbell. It only READS: the Claude Code session registry, the user and managed
 * settings (the `crossSessionInbound` key) and the last ring recorded by the daemon. It never sends a message to a
 * session (not even a test one) and never writes to the owner's settings.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { DoctorCheck } from "../cli/doctor.js";
import { t } from "../i18n/index.js";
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
        name: t("inboxUnlock.wakeDoctor.doorbellName"),
        status: "ok",
        detail: t("inboxUnlock.wakeDoctor.doorbellOff"),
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
  let last = t("inboxUnlock.wakeDoctor.neverRang");
  try {
    const parsed = JSON.parse(await read(env.lastWakePath)) as { at?: unknown; outcome?: unknown };
    if (typeof parsed.at === "number" && WAKE_OUTCOMES.includes(parsed.outcome as never)) {
      const min = Math.max(0, Math.round((env.now() - parsed.at) / 60_000));
      last = t("inboxUnlock.wakeDoctor.lastRing", { outcome: String(parsed.outcome), minutes: min });
    }
  } catch {
    // no ring yet
  }
  const channel: DoctorCheck =
    live === 0
      ? {
          name: t("inboxUnlock.wakeDoctor.doorbellName"),
          status: "warn",
          detail: t("inboxUnlock.wakeDoctor.noSession", { last }),
          fix: t("inboxUnlock.wakeDoctor.openSessionFix"),
        }
      : oldOrUnknown > 0
        ? {
            name: t("inboxUnlock.wakeDoctor.doorbellName"),
            status: "warn",
            detail: t("inboxUnlock.wakeDoctor.someWithoutSocket", {
              ready,
              live,
              versions: [...versions].join(", "),
              minVersion: MIN_CLAUDE_MESSAGING_VERSION,
              protocol: SUPPORTED_PEER_PROTOCOL,
              last,
            }),
            fix: t("inboxUnlock.wakeDoctor.updateClaudeFix"),
          }
        : {
            name: t("inboxUnlock.wakeDoctor.doorbellName"),
            status: "ok",
            detail: t("inboxUnlock.wakeDoctor.canBeRung", {
              ready,
              versions: [...versions].join(", "),
              last,
            }),
          };
  const inbound = await inboundSetting(env, read);
  const where = inbound.file
    ? ` ${t("inboxUnlock.wakeDoctor.where", { scope: inbound.scope ?? "", file: inbound.file })}`
    : "";
  const accept: DoctorCheck =
    inbound.value === "accept"
      ? {
          name: t("inboxUnlock.wakeDoctor.acceptName"),
          status: "ok",
          detail: t("inboxUnlock.wakeDoctor.acceptOk", { where }),
        }
      : inbound.value === null
        ? {
            name: t("inboxUnlock.wakeDoctor.acceptName"),
            status: "warn",
            detail: t("inboxUnlock.wakeDoctor.acceptNotSet"),
            fix: t("inboxUnlock.wakeDoctor.acceptNotSetFix"),
          }
        : {
            name: t("inboxUnlock.wakeDoctor.acceptName"),
            status: "warn",
            detail:
              inbound.value === "refuse"
                ? t("inboxUnlock.wakeDoctor.droppedEverywhere", { value: inbound.value, where })
                : t("inboxUnlock.wakeDoctor.heldEverywhere", { value: inbound.value, where }),
            fix: t("inboxUnlock.wakeDoctor.acceptOnlyFix"),
          };
  return [channel, accept];
}
