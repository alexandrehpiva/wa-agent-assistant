/**
 * Zod (v4) schema of the policy in `config.json` (`policy` key). Strict: an unknown key, wrong type or
 * out-of-range value is an error; nothing is silently coerced.
 */
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { isJid, looksLikePhone } from "../core/jid.js";
import type { PolicyConfig } from "../core/types.js";
import { WaError } from "../core/types.js";
import { POLICY_MODES } from "./mode-order.js";

const recipientEntry = z.string().superRefine((value, ctx) => {
  const entry = value.trim();
  if (entry === "*") {
    ctx.addIssue({
      code: "custom",
      message: 'wildcard "*" is not supported; list each phone number or JID explicitly',
    });
  } else if (!isJid(entry) && !looksLikePhone(entry)) {
    ctx.addIssue({
      code: "custom",
      message: `"${value}" is neither a JID (e.g. 5511999999999@s.whatsapp.net, 123@g.us) nor a phone number with at least 8 digits`,
    });
  }
});

/** Values accepted in `policy.humanGate` (`touchid` is reserved and not accepted yet). */
export const HUMAN_GATE_MODES = ["dialog", "off"] as const;

/** Values accepted in `policy.groupSendConfirmation`. */
export const GROUP_SEND_CONFIRMATION_MODES = ["always", "off"] as const;

const nonNegativeInt = z.number().int().min(0);
const positiveInt = z.number().int().min(1);

const rateLimits = z
  .strictObject({
    perMinute: positiveInt,
    perHour: positiveInt,
    perDay: positiveInt,
    perChatPerMinute: positiveInt,
    interactionsPerMinute: positiveInt,
    jitterMinMs: nonNegativeInt,
    jitterMaxMs: nonNegativeInt,
  })
  .refine((r) => r.jitterMinMs <= r.jitterMaxMs, {
    path: ["jitterMaxMs"],
    message: "jitterMaxMs must be greater than or equal to jitterMinMs",
  });

export const policyConfigSchema = z.strictObject({
  mode: z.enum(POLICY_MODES),
  dryRun: z.boolean(),
  allowedRecipients: z.array(recipientEntry),
  allowGroups: z.boolean(),
  rateLimits,
  mediaRoots: z.array(
    z.string().refine((root) => isAbsolute(root), {
      message:
        "each media root must be an absolute path (a relative one would depend on the daemon's working directory)",
    }),
  ),
  maxMediaBytes: positiveInt,
  agentMayConfirmDrafts: z.boolean(),
  humanGate: z.enum(HUMAN_GATE_MODES),
  humanGateMacDialog: z.boolean().default(false),
  /** Every group send waits for the owner's yes over WhatsApp. `off` loosens it (human gate). */
  groupSendConfirmation: z.enum(GROUP_SEND_CONFIRMATION_MODES).default("always"),
  /** Groups that skip the confirmation card (each must also be on the allowlist). Adding one loosens the human gate. */
  groupsWithoutConfirmation: z
    .array(z.string().regex(/^\d{6,30}(-\d+)?@g\.us$/, "each entry must be a group JID ending in @g.us"))
    .default([]),
});

/**
 * Safe defaults: read-only, empty allowlist, conservative limits. `humanGate` is `dialog` on macOS and `off`
 * on other systems (`platform` exists so both cases can be tested).
 */
export function defaultPolicyConfig(
  stateDir: string,
  platform: NodeJS.Platform = process.platform,
): PolicyConfig {
  return {
    mode: "readonly",
    dryRun: false,
    allowedRecipients: [],
    allowGroups: false,
    rateLimits: {
      perMinute: 6,
      perHour: 60,
      perDay: 300,
      perChatPerMinute: 3,
      interactionsPerMinute: 30,
      jitterMinMs: 800,
      jitterMaxMs: 3500,
    },
    mediaRoots: [join(stateDir, "outbox")],
    maxMediaBytes: 64 * 1024 * 1024,
    agentMayConfirmDrafts: false,
    humanGate: platform === "darwin" ? "dialog" : "off",
    humanGateMacDialog: false,
    groupSendConfirmation: "always",
    groupsWithoutConfirmation: [],
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface ParsePolicyOptions {
  /** When given, missing fields get the defaults from `defaultPolicyConfig(stateDir)`. */
  stateDir?: string;
}

/**
 * Validates the policy. Without `stateDir`, every field is required. With `stateDir`, missing fields
 * (including inside `rateLimits`) use the default; present values are never altered.
 * Throws `WaError("INVALID_INPUT")` listing each problem with its path (`policy.<field>`).
 */
export function parsePolicyConfig(raw: unknown, options: ParsePolicyOptions = {}): PolicyConfig {
  let candidate = raw;
  if (options.stateDir !== undefined && isPlainObject(raw)) {
    const defaults = defaultPolicyConfig(options.stateDir);
    candidate = {
      ...defaults,
      ...raw,
      rateLimits: isPlainObject(raw.rateLimits)
        ? { ...defaults.rateLimits, ...raw.rateLimits }
        : (raw.rateLimits ?? defaults.rateLimits),
    };
  }
  const result = policyConfigSchema.safeParse(candidate);
  if (result.success) return result.data;
  const problems = result.error.issues.map((issue) => {
    const path = ["policy", ...issue.path.map(String)].join(".");
    return `${path}: ${issue.message}`;
  });
  throw new WaError("INVALID_INPUT", `Invalid policy config in config.json:\n- ${problems.join("\n- ")}`, {
    problems,
  });
}
