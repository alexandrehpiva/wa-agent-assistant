/**
 * Single note validity: the daemon publishes `hook-policy.json` from `assistant.inbox.messageTtlHours`; the hook reads
 * that file on every call (no reinstall), with the old `--ttl-ms` only as a fallback and a 72 h cap.
 */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clampTtlHours,
  HOOK_POLICY_FILE,
  HOUR_MS,
  MESSAGE_TTL_DEFAULT_HOURS,
  MESSAGE_TTL_MAX_HOURS,
  writeHookPolicy,
} from "../../src/inbox/envelope.js";
import {
  HOOK_DEFAULT_TTL_MS,
  HOOK_MAX_TTL_MS,
  parseHookArgs,
  readHookPolicyTtl,
} from "../../src/inbox/hook-cli.js";
import { assistantConfigSchema, defaultAssistantConfig } from "../../src/policy/assistant-config-schema.js";

let dir: string;
const NOW = 1_800_000_000_000;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "inbox-ttl-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("one message validity for the hook and the daemon", () => {
  it("given the defaults, when read, then the config, the envelope constants and the hook agree on 24 h with a 72 h ceiling", () => {
    expect(defaultAssistantConfig().inbox.messageTtlHours).toBe(24);
    expect(MESSAGE_TTL_DEFAULT_HOURS * HOUR_MS).toBe(HOOK_DEFAULT_TTL_MS);
    expect(MESSAGE_TTL_MAX_HOURS * HOUR_MS).toBe(HOOK_MAX_TTL_MS);
  });

  it("given a config above the 72 h ceiling, when parsed, then the schema refuses it", () => {
    expect(assistantConfigSchema.safeParse({ inbox: { messageTtlHours: 73 } }).success).toBe(false);
    expect(assistantConfigSchema.safeParse({ inbox: { messageTtlHours: 72 } }).success).toBe(true);
  });

  it("given a value above the ceiling or invalid, when clamped, then it stays within 1 h and 72 h", () => {
    expect(clampTtlHours(500)).toBe(72);
    expect(clampTtlHours(0)).toBe(24);
    expect(clampTtlHours(Number.NaN)).toBe(24);
    expect(clampTtlHours(5)).toBe(5);
  });

  it("given the daemon published the policy, when the hook parses its args, then the policy wins over an old --ttl-ms", () => {
    writeHookPolicy(dir, 36);
    expect(statSync(join(dir, HOOK_POLICY_FILE)).mode & 0o777).toBe(0o600);
    const args = ["--spool", dir, "--key", "k", "--ttl-ms", "1800000"];
    expect(parseHookArgs(args, NOW)?.ttlMs).toBe(36 * HOUR_MS);
  });

  it("given an old install line with --ttl-ms and no policy file, when parsed, then the line value is the fallback", () => {
    const args = ["--spool", dir, "--key", "k", "--ttl-ms", "1800000"];
    expect(parseHookArgs(args, NOW)?.ttlMs).toBe(1_800_000);
  });

  it("given a current install line without --ttl-ms and no policy file, when parsed, then the new 24 h default applies", () => {
    expect(parseHookArgs(["--spool", dir, "--key", "k"], NOW)?.ttlMs).toBe(24 * HOUR_MS);
  });

  it("given a huge --ttl-ms or a policy above the ceiling, when parsed, then the hook caps it at 72 h", () => {
    expect(parseHookArgs(["--spool", dir, "--key", "k", "--ttl-ms", String(999 * HOUR_MS)], NOW)?.ttlMs).toBe(
      72 * HOUR_MS,
    );
    writeFileSync(join(dir, HOOK_POLICY_FILE), JSON.stringify({ v: 1, ttlMs: 999 * HOUR_MS }), {
      mode: 0o600,
    });
    expect(readHookPolicyTtl(dir)).toBe(72 * HOUR_MS);
  });

  it("given a group-writable, linked, malformed or unknown-version policy, when read, then it is ignored", () => {
    const file = join(dir, HOOK_POLICY_FILE);
    writeFileSync(file, JSON.stringify({ v: 1, ttlMs: HOUR_MS }), { mode: 0o600 });
    chmodSync(file, 0o620);
    expect(readHookPolicyTtl(dir)).toBeNull();
    rmSync(file);
    const real = join(dir, "real.json");
    writeFileSync(real, JSON.stringify({ v: 1, ttlMs: HOUR_MS }), { mode: 0o600 });
    symlinkSync(real, file);
    expect(readHookPolicyTtl(dir)).toBeNull();
    rmSync(file);
    writeFileSync(file, "not json", { mode: 0o600 });
    expect(readHookPolicyTtl(dir)).toBeNull();
    writeFileSync(file, JSON.stringify({ v: 2, ttlMs: HOUR_MS }), { mode: 0o600 });
    expect(readHookPolicyTtl(dir)).toBeNull();
    writeFileSync(file, JSON.stringify({ v: 1, ttlMs: -5 }), { mode: 0o600 });
    expect(readHookPolicyTtl(dir)).toBeNull();
  });

  it("given the policy is rewritten with a new value, when read again, then the hook sees the new value at once", () => {
    mkdirSync(dir, { recursive: true });
    writeHookPolicy(dir, 24);
    expect(readHookPolicyTtl(dir)).toBe(24 * HOUR_MS);
    writeHookPolicy(dir, 2);
    expect(readHookPolicyTtl(dir)).toBe(2 * HOUR_MS);
    expect(JSON.parse(readFileSync(join(dir, HOOK_POLICY_FILE), "utf8"))).toEqual({
      v: 1,
      ttlMs: 2 * HOUR_MS,
    });
  });
});
