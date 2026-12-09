/**
 * Configuration escalation at startup. If the `config.json` on disk became LOOSER than the approved snapshot,
 * the daemon NEVER waits for approval to start: it comes up immediately with the approved (stricter) values
 * and only afterwards asks the owner, asynchronously, for the authenticator app code. If the code is accepted
 * the change takes effect live and the snapshot is updated; if denied, expired or unavailable, the strict
 * values stay and the owner is told once. A denial within the last 24 hours is not asked again on the next
 * start (same change, same fingerprint). A deviation that loosens nothing never gets here.
 */
import { createHash } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type ConfigChange,
  type ConfigHumanGate,
  type DiffOptions,
  describeGateRequest,
  diffConfigs,
  type EffectiveConfig,
} from "../agent/human-gate/index.js";
import { WaError } from "../core/types.js";

export const DENIAL_MEMORY_MS = 24 * 3_600_000;

export function denialMemoryPath(stateDir: string): string {
  return join(stateDir, "gate-denied.json");
}

/** Fingerprint of the change (paths and values), to recognize "the same escalation" without storing text. */
export function fingerprintOf(changes: readonly ConfigChange[]): string {
  const canonical = [...changes]
    .map((c) => `${c.path}\u0000${c.before}\u0000${c.after}`)
    .sort()
    .join("\u0001");
  return createHash("sha256").update(canonical).digest("hex");
}

interface DenialMemory {
  fingerprint: string;
  at: number;
}

async function readDenial(path: string): Promise<DenialMemory | null> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<DenialMemory>;
    return typeof parsed.fingerprint === "string" && typeof parsed.at === "number"
      ? { fingerprint: parsed.fingerprint, at: parsed.at }
      : null;
  } catch {
    return null;
  }
}

async function writeDenial(path: string, memory: DenialMemory): Promise<void> {
  const temp = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(memory)}\n`, { mode: 0o600 });
    await rename(temp, path);
  } catch {
    await rm(temp, { force: true });
  }
}

export type BootEscalationResult = "applied" | "denied" | "recently_denied" | "stale" | "not_ready" | "noop";

export interface BootEscalationDeps {
  gate: ConfigHumanGate;
  /** What the daemon started with (approved and strict). */
  baseline: EffectiveConfig;
  /** What the disk asked for (looser). */
  proposed: EffectiveConfig;
  stateDir: string;
  diffOptions?: DiffOptions;
  now: () => number;
  /** Are WhatsApp and the code channel ready to ask? Waits up to `readyTimeoutMs`. */
  ready: () => Promise<boolean>;
  readyTimeoutMs?: number;
  readyPollMs?: number;
  /** Rereads the disk: the change only applies if the file still asks for exactly what was approved. */
  reloadDisk: () => Promise<EffectiveConfig>;
  /** Applies live and writes the snapshot (serialized by the caller). */
  apply: (next: EffectiveConfig) => Promise<void>;
  /** Talks to the owner (once per escalation). */
  tell: (text: string) => void;
  log: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };
  sleep?: (ms: number) => Promise<void>;
}

const sameConfig = (a: EffectiveConfig, b: EffectiveConfig): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

export async function raiseBootEscalation(deps: BootEscalationDeps): Promise<BootEscalationResult> {
  const diff = diffConfigs(deps.baseline, deps.proposed, deps.diffOptions);
  if (!diff.requiresGate) return "noop";
  const fingerprint = fingerprintOf(diff.looser);
  const memoryPath = denialMemoryPath(deps.stateDir);
  const previous = await readDenial(memoryPath);
  if (previous && previous.fingerprint === fingerprint && deps.now() - previous.at < DENIAL_MEMORY_MS) {
    deps.log.info({}, "config.json escalation was denied in the last 24 hours; not asking again");
    return "recently_denied";
  }
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = deps.now() + (deps.readyTimeoutMs ?? 180_000);
  while (!(await deps.ready())) {
    if (deps.now() >= deadline) {
      deps.log.warn(
        {},
        "config.json escalation not confirmed: no way to ask the owner yet; keeping the approved values",
      );
      return "not_ready";
    }
    await sleep(deps.readyPollMs ?? 500);
  }
  const words = describeGateRequest("admin.reload.escalation", diff.looser, { hideAccountPaths: true });
  try {
    await deps.gate.requireForConfigChange(
      "admin.reload.escalation",
      deps.baseline,
      deps.proposed,
      "unknown",
    );
  } catch (error) {
    if (!(error instanceof WaError && error.code === "POLICY_DENIED")) throw error;
    const reason = String(error.details?.reason ?? "");
    // No channel or no assistant: this is not a refusal by the owner, so it is not stored as a denial.
    if (!reason.endsWith("unavailable") && error.details?.reason !== "gate_no_channel") {
      await writeDenial(memoryPath, { fingerprint, at: deps.now() });
    }
    deps.log.warn(
      { reason: reason || "denied" },
      "config.json escalation was not confirmed; keeping the approved values",
    );
    deps.tell(
      `I could not get confirmation for the configuration change (${words}), so I am keeping the safer settings. If you still want to apply it, ask me again.`,
    );
    return "denied";
  }
  const current = await deps.reloadDisk();
  if (!sameConfig(current, deps.proposed)) {
    deps.log.warn({}, "config.json changed again while waiting for the code; keeping the approved values");
    deps.tell(
      "The configuration file changed again while I was waiting for the code, so I applied nothing and am keeping the safer settings.",
    );
    return "stale";
  }
  await deps.apply(deps.proposed);
  deps.log.info({}, "config.json escalation confirmed by the owner and applied live");
  return "applied";
}
