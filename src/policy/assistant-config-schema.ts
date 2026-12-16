/**
 * Zod (v4) schema for the `assistant` key of `config.json`.
 * Strict like the policy: an unknown key at any level, a wrong type or an out-of-range value is an error.
 * Missing fields get the documented default; values that are present are never changed silently.
 * General default: assistant disabled (`enabled: false`).
 */
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { QUEUE_TASK_CLASSES } from "../core/agent-ports.js";
import { DEFAULT_SECRET_LINK_HOSTS } from "../core/ephemeral-secret.js";
import { GATEWAY_DEFAULT_CAPABILITIES, type ProviderCapabilities } from "../core/model-provider.js";
import { NINEROUTER_KEY_REF } from "../core/ninerouter-key-ref.js";
import { SESSION_ID_RE } from "../core/session-id.js";
import { WaError } from "../core/types.js";
import {
  DEFAULT_PIPER_VOICE,
  DEFAULT_TTS_CONFIG,
  DEFAULT_TTS_MODEL,
  PIPER_VOICES,
  TTS_ENGINES,
  TTS_MODELS,
  TTS_SPEED_MAX,
  TTS_SPEED_MIN,
  type TtsConfig,
} from "../tts/config.js";
import { groupAssistantListSchema } from "./group-assistant-config.js";

/**
 * Reserved keys: they exist in the schema (the escalation table classifies them) but have no effect yet. Accepting
 * a value silently would give the false impression that the restriction or permission applies, so any value
 * other than the default is rejected with a clear message.
 */
const notImplemented = (key: string): string =>
  `${key} is not implemented yet: leave it at its default (a value here would have no effect)`;

const positiveInt = z.number().int().min(1);
const nonNegativeInt = z.number().int().min(0);
const absolutePath = z.string().refine((value) => isAbsolute(value), {
  message: "must be an absolute path",
});

/** Message kinds that can trigger the assistant. */
export const ACCEPT_KINDS = ["text", "voice", "audio", "image", "document"] as const;

/** Optional marker on assistant replies (empty by default so replies do not look robotic; reply loops are blocked by the ledger). */
const replyPrefix = z
  .string()
  .max(32, { message: "must be at most 32 characters" })
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are rejected on purpose
  .refine((value) => !/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(value), {
    message: "must not contain control or bidirectional-control characters",
  });

const trigger = z.strictObject({
  maxRequestAgeSec: positiveInt.default(300),
  acceptKinds: z.array(z.enum(ACCEPT_KINDS)).default([...ACCEPT_KINDS]),
  coalesceWindowMs: nonNegativeInt.default(1500),
  maxQueue: positiveInt.default(5),
  /**
   * An owner image sent without a caption waits up to this long for the owner's next message (which usually asks
   * about it) so both go in a single turn; after the deadline it goes alone and the model looks at it and answers.
   * 0 = no wait.
   */
  bareImageWaitMs: nonNegativeInt.max(120_000).default(30_000),
});

const runner = z.strictObject({
  /** `null` = resolve the absolute path of `claude` at startup (launchd does not have the shell PATH). */
  command: z.string().min(1).nullable().default(null),
  /** `null` = resolve `agent`/`cursor-agent` at startup (`~/.local/bin`, PATH). */
  agentCommand: z.string().min(1).nullable().default(null),
  model: z.string().min(1).default("sonnet"),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),
  fallbackModel: z.string().min(1).nullable().default(null),
  /** Turn cap for one assistant reply. 250 is only a brake against loops, not a usage limit. */
  maxTurns: positiveInt.max(2_000).default(250),
  /**
   * Cost cap (USD) for one reply (`--max-budget-usd`). `null` = no cap, the default: a subscription with a weekly
   * limit makes the dollar cost notional. Setting a number tightens; removing it loosens.
   */
  maxBudgetUsdPerRun: z.number().positive().nullable().default(null),
  wallClockSec: positiveInt.default(600),
  idleSec: positiveInt.default(120),
  /**
   * Permission mode of the main conversation and of the wake run (always `auto`). `default` exists only as a
   * fallback, in case a real test shows that `auto` bypasses the permission tool (bypass and `dontAsk` are never
   * options here).
   */
  permissionMode: z.enum(["auto", "default"]).default("auto"),
  /** `null` = `<state>/assistant/workspace` (see `assistantWorkspaceDir`). */
  workspaceDir: absolutePath.nullable().default(null),
  builtinTools: z.array(z.string().min(1)).default([]),
  /** Turning it on is an escalation (it goes through the human gate). */
  allowBash: z.boolean().default(false),
});

const session = z.strictObject({
  rotateAfterTurns: positiveInt.default(40),
  rotateAfterIdleHours: positiveInt.default(12),
  /**
   * Percent of the model's context window, as Claude reports it at the end of a turn, above which the next turn starts
   * a new session with a summary (ADR 0006). Inactive when the usage is not reported. Neutral for the gate. The range
   * matches the Settings registry of `@wa-agent/contracts`.
   */
  rotateAtContextPercent: z.number().int().min(40).max(85).default(60),
});

/**
 * What a new session receives about the conversation before it (ADR 0006). All neutral for the gate: they shape what
 * the model is told, never what it may do. The ranges match the Settings registry.
 */
const continuity = z.strictObject({
  /** Literal recent messages handed to the new session. */
  recentMessages: z.number().int().min(5).max(50).default(20),
  /** The summary is cut at this many characters. */
  maxSummaryChars: z.number().int().min(1_000).max(8_000).default(3_000),
  /** The WhatsApp conversation gets the same summary at rotation, in addition to the 24-hour window. */
  inWhatsapp: z.boolean().default(true),
});

/**
 * The independent judge of third-party content (docs/SECURITY-MODEL.md, "The content judge"). Off by default: without
 * it a run that reads third-party content stays marked as tainted, as always. On, a separate run WITHOUT tools judges the
 * specific third-party text and only an `unsafe` verdict (or a failed, late or malformed one) keeps the mark. Turning it
 * on loosens (it asks for the authenticator code); the limits are neutral because every failure keeps the mark.
 */
/**
 * A text is too long for the judge above 400 000 tokens, estimated at 4 characters per token (the repository has no token
 * counter): 1 600 000 characters. The effective limit is also the judge model's own context window: a text that fits this
 * setting but not the window makes the run fail, and a failed run keeps the mark (fail closed).
 */
export const JUDGE_MAX_CHARS_DEFAULT = 400_000 * 4;
const taintJudge = z.strictObject({
  enabled: z.boolean().default(false),
  /** Model of the judge (a short run, no tools, that returns one JSON object); absent = the assistant's own. */
  model: z.string().min(1).max(100).default("claude-haiku-5-5"),
  effort: z.enum(["low", "medium", "high"]).default("low"),
  /** A verdict that does not arrive in this time counts as unsafe (fail closed). */
  timeoutSec: positiveInt.max(120).default(25),
  /** Judge runs at the same time (the rest wait, within the timeout). */
  maxConcurrent: positiveInt.max(8).default(2),
  /** Texts judged for one turn at most; the rest keep the turn marked. */
  maxItemsPerTurn: positiveInt.max(50).default(12),
  /** A text longer than this is not judged (a partial reading would let the rest through): the mark stays. */
  maxChars: z.number().int().min(500).max(4_000_000).default(JUDGE_MAX_CHARS_DEFAULT),
  /** Verdicts kept by the hash of the text, in memory, for this many minutes. */
  cacheMinutes: positiveInt.max(10_080).default(720),
  cacheEntries: positiveInt.max(5_000).default(500),
});

/**
 * The panel chat as a second channel of the assistant (ADR 0005). Off by default; turning it on is a loosening (it asks
 * for the authenticator code) and is done from the terminal. The size limits loosen when raised; the rest is neutral.
 * The ranges match the Settings registry.
 */
const webChannel = z.strictObject({
  enabled: z.boolean().default(false),
  /** Seconds without an answer in the chat before an approval card also goes to WhatsApp; `null` = never. */
  approvalFallbackSec: z.number().int().min(15).max(600).nullable().default(60),
  maxImageMb: z.number().int().min(1).max(25).default(10),
  /** At most 64 MB, the size ceiling of the assistant. */
  maxDocumentMb: z.number().int().min(1).max(64).default(25),
  /** Quota of the chat file store, in gigabytes (decimals allowed). */
  fileQuotaGb: z.number().min(0.5).max(50).default(5),
  /** Percent of the quota at which one warning notice is raised. */
  fileWarnPercent: z.number().int().min(50).max(100).default(80),
  /**
   * Folders whose skills (`<folder>/<skill>/SKILL.md`) the chat offers after a `/`. Empty = the `.claude/skills` folder
   * of the work folder of the sessions (`sessions.workDir`). Only names and descriptions are read, to fill the menu.
   */
  skillDirs: z.array(absolutePath).default([]),
});

const limits = z.strictObject({
  runsPerHour: positiveInt.default(20),
  // null = no daily cap (subscription use: the dollar cost is notional). Removing the cap loosens: it asks for the code.
  // A configuration WITHOUT the key keeps 5, so no existing installation loosens on its own; `wa install` writes
  // `null` for a subscription login and `5` for an API-key login in a NEW configuration.
  dailyBudgetUsd: z.number().positive().nullable().default(5),
  repliesPerMinute: positiveInt.default(12),
  circuitBreakerFailures: positiveInt.default(3),
});

/**
 * Informational alerts: they only warn the owner and never block, so they are neutral for the escalation gate.
 * `null` turns the alert off. The ranges match the Settings registry of `@wa-agent/contracts`.
 */
const alerts = z.strictObject({
  /** Plan usage (percent of the 5-hour or weekly window of an account) at which the owner is warned once. */
  planUsagePercent: z.number().int().min(50).max(100).nullable().default(80),
  /** Replies of the day at which the owner is warned once. */
  dailyTurns: z.number().int().min(20).max(20_000).nullable().default(150),
});

/**
 * Backend kinds of the queue. `claude-cli` and `ninerouter` run through the single harness (`claude` with the
 * assistant profile), changing only the model provider; `agent-cli` and `openai-http` are the legacy paths (the
 * latter stays as a text-only fallback).
 */
export const BACKEND_KINDS = ["claude-cli", "agent-cli", "openai-http", "ninerouter"] as const;
/** How long every other entry must stay out before a last-resort entry may answer. */
export const DEFAULT_LAST_RESORT_WAIT_MINUTES = 15;
/** Default address of the local 9router for `claude` (no `/v1`: the client appends `/v1/messages`). */
export const DEFAULT_NINEROUTER_GATEWAY = "http://127.0.0.1:20128";
export const DEFAULT_OPENAI_HTTP_BASE = "http://127.0.0.1:20128/v1";

const LOOPBACK_OPENAI_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** The 9router only listens on loopback; the URL is validated in the schema and again at runtime. */
export function isLoopbackOpenAiBaseUrl(baseUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  const host = parsed.hostname.toLowerCase();
  return LOOPBACK_OPENAI_HOSTS.has(host);
}
/** IPv4 of the Tailscale tailnet (100.64.0.0/10). */
function isTailnetIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) return false;
  const [a, b] = parts.map(Number) as [number, number];
  return a === 100 && b >= 64 && b <= 127;
}

/**
 * Where a gateway (local or remote 9router) may live. `https://` on any host; `http://` only on loopback or the
 * tailnet (`100.64.0.0/10`, `*.ts.net`), because machines on a tailnet talk to each other over Tailscale.
 * Never a user or password in the URL.
 */
export function isAllowedGatewayUrl(baseUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return false;
  }
  if (parsed.username !== "" || parsed.password !== "") return false;
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol !== "http:") return false;
  const host = parsed.hostname.toLowerCase();
  return LOOPBACK_OPENAI_HOSTS.has(host) || isTailnetIpv4(host) || host.endsWith(".ts.net");
}

/** Id of the default account, the one in `~/.claude`. */
export const HOME_BACKEND_ID = "claude-1";
/** How the `~/.claude` account (`configDir: null`) appears in the gate and in the doctor. */
export const HOME_ACCOUNT_LABEL = "~/.claude";

/**
 * Backend kind of a queue entry. Its stable identity (see `accountOf`) is the resolved folder, or the `~/.claude`
 * label: it is the key of the account state and of conversation ownership, and what the gate compares, so renaming
 * or reusing the `id` does not change it.
 */
export type BackendKind = (typeof BACKEND_KINDS)[number];

const backendId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, {
  message: "must be 1 to 32 lowercase letters, digits or hyphens, starting with a letter or digit",
});

const backendClasses = z
  .array(z.enum(QUEUE_TASK_CLASSES))
  .refine((value) => new Set(value).size === value.length, { message: "must not repeat a class" });

/** Stable identity prefix of the `agent-cli` backend (isolated work folder, 0700). */
export const AGENT_ACCOUNT_PREFIX = "cursor-agent:";

const claudeCliBackend = z.strictObject({
  id: backendId,
  kind: z.literal("claude-cli").default("claude-cli"),
  /**
   * Account folder (`CLAUDE_CONFIG_DIR` of the child). `null` = the `~/.claude` account, the same one the dev
   * sessions use. Adding a new account or changing an account's folder loosens: it asks for the code.
   */
  configDir: absolutePath.nullable().default(null),
  classes: backendClasses.default(() => [...QUEUE_TASK_CLASSES]),
});

const agentCliBackend = z.strictObject({
  id: backendId,
  kind: z.literal("agent-cli"),
  /**
   * Isolated Cursor Agent folder (`--workspace`); created with 0700 if it does not exist yet. Joining the queue
   * with a new folder asks for the authenticator code.
   */
  workDir: absolutePath,
  /** Path of the `agent`/`cursor-agent` binary; `null` = resolve at startup like `assistant.runner.agentCommand`. */
  command: absolutePath.nullable().default(null),
  /** Cursor Agent model; `null` = the CLI default (Auto). */
  model: z.string().min(1).nullable().default(null),
  /** `assistant-turn` starts with the `wa` MCP (assistant profile) + `--force`; `aux-no-tools` stays in `--mode ask`. */
  classes: backendClasses.default((): (typeof QUEUE_TASK_CLASSES)[number][] => [
    "assistant-turn",
    "aux-no-tools",
  ]),
});

const openaiHttpBackend = z.strictObject({
  id: backendId,
  kind: z.literal("openai-http"),
  baseUrl: z
    .string()
    .url()
    .refine(isLoopbackOpenAiBaseUrl, {
      message: "baseUrl must be http://127.0.0.1, http://localhost or http://[::1] only",
    })
    .default(DEFAULT_OPENAI_HTTP_BASE),
  model: z.string().min(1),
  /** Reference to the secret; only `keychain:9router` is supported. */
  keyRef: z.literal(NINEROUTER_KEY_REF).default(NINEROUTER_KEY_REF),
  classes: backendClasses.default((): (typeof QUEUE_TASK_CLASSES)[number][] => [
    "assistant-turn",
    "aux-no-tools",
  ]),
});

/** Capabilities the entry declares on top of the conservative gateway default. */
const capabilitiesOverride = z
  .strictObject({
    systemPrompt: z.enum(["native", "folded"]).optional(),
    toolUse: z.enum(["native", "translated"]).optional(),
    parallelToolCalls: z.boolean().optional(),
    images: z.boolean().optional(),
    anthropicServerTools: z.boolean().optional(),
    reportsCost: z.boolean().optional(),
  })
  .default({});

const defaultClasses = (): (typeof QUEUE_TASK_CLASSES)[number][] => ["assistant-turn", "aux-no-tools"];

/**
 * The 9router as a provider of the single harness. `claude` runs with the usual profile and sends inference to the
 * 9router (local or remote `baseUrl`) through the daemon relay, with the Keychain key; `model` is one of its models
 * or combos.
 */
const ninerouterBackend = z.strictObject({
  id: backendId,
  kind: z.literal("ninerouter"),
  baseUrl: z
    .string()
    .url()
    .refine(isAllowedGatewayUrl, {
      message:
        "baseUrl must be https://, or http:// only on loopback or the tailnet (100.64.0.0/10 or *.ts.net), with no user or password",
    })
    .default(DEFAULT_NINEROUTER_GATEWAY),
  model: z.string().min(1),
  keyRef: z.literal(NINEROUTER_KEY_REF).default(NINEROUTER_KEY_REF),
  capabilities: capabilitiesOverride,
  classes: backendClasses.default(defaultClasses),
  /**
   * Last-resort role: the entry only runs while every other entry serving the class is out (usage limit that returns
   * later than `lastResortWaitMinutes`, or no login), never before a Claude account that comes back soon, and it runs
   * under exactly the same launch profile (permissions, tools) as the Claude accounts. Default `false`: the entry is
   * an ordinary queue member, as before.
   */
  lastResort: z.boolean().default(false),
  /** A last-resort entry stays idle when some other entry comes back within this many minutes. */
  lastResortWaitMinutes: positiveInt.default(DEFAULT_LAST_RESORT_WAIT_MINUTES),
});

const backendUnion = z.discriminatedUnion("kind", [
  claudeCliBackend,
  agentCliBackend,
  openaiHttpBackend,
  ninerouterBackend,
]);

/** Ensures `kind: claude-cli` when the field is missing (older configs). */
const backend = z.preprocess(
  (value) =>
    typeof value === "object" && value !== null && !("kind" in (value as object))
      ? { ...(value as object), kind: "claude-cli" }
      : value,
  backendUnion,
);

export type ClaudeCliBackendSpec = z.output<typeof claudeCliBackend>;
export type AgentCliBackendSpec = z.output<typeof agentCliBackend>;
export type OpenAiHttpBackendSpec = z.output<typeof openaiHttpBackend>;
export type NineRouterBackendSpec = z.output<typeof ninerouterBackend>;
export type BackendSpec = z.output<typeof backendUnion>;

export function isClaudeCliBackend(spec: BackendSpec): spec is ClaudeCliBackendSpec {
  return spec.kind === "claude-cli";
}

export function isAgentCliBackend(spec: BackendSpec): spec is AgentCliBackendSpec {
  return spec.kind === "agent-cli";
}

export function isOpenAiHttpBackend(spec: BackendSpec): spec is OpenAiHttpBackendSpec {
  return spec.kind === "openai-http";
}

export function isNineRouterBackend(spec: BackendSpec): spec is NineRouterBackendSpec {
  return spec.kind === "ninerouter";
}

/** An entry with the last-resort role: it answers only while every other entry of the class is out. */
export function isLastResortBackend(spec: BackendSpec): spec is NineRouterBackendSpec {
  return isNineRouterBackend(spec) && spec.lastResort;
}

/** Entries that run through the single harness with a provider that is not the Anthropic account. */
export function isGatewayBackend(spec: BackendSpec): spec is NineRouterBackendSpec {
  return isNineRouterBackend(spec);
}

/** Effective capabilities of a gateway: the conservative default plus what the entry declares. */
export function gatewayCapabilities(spec: NineRouterBackendSpec): ProviderCapabilities {
  return { ...GATEWAY_DEFAULT_CAPABILITIES, ...spec.capabilities };
}

/** Identity of a `ninerouter` entry (server and model: each model has its own limits). */
export function ninerouterAccount(baseUrl: string, model: string): string {
  return `ninerouter:${baseUrl}#${model}`;
}

/**
 * Stable identity of a backend in the queue: Claude folder, `~/.claude`, the agent's workDir or the HTTP base URL.
 */
export function accountOf(spec: BackendSpec): string {
  if (isAgentCliBackend(spec)) return `${AGENT_ACCOUNT_PREFIX}${resolve(spec.workDir)}`;
  if (isOpenAiHttpBackend(spec)) return `openai-http:${spec.baseUrl}`;
  if (isNineRouterBackend(spec)) return ninerouterAccount(spec.baseUrl, spec.model);
  return spec.configDir === null ? HOME_ACCOUNT_LABEL : resolve(spec.configDir);
}

/** Folders of the Claude accounts outside `~/.claude` (the profile denies all of them on every run). */
export function accountConfigDirs(backends: readonly BackendSpec[]): string[] {
  return backends.flatMap((spec) =>
    isClaudeCliBackend(spec) && spec.configDir !== null ? [spec.configDir] : [],
  );
}

/**
 * The assistant's account queue, in order of preference. The default is a single account, the one in `~/.claude`.
 */
const backends = z
  .array(backend)
  .min(1)
  .max(8)
  .superRefine((value, ctx) => {
    const ids = value.map((entry) => entry.id);
    if (new Set(ids).size !== ids.length) ctx.addIssue({ code: "custom", message: "ids must be unique" });
    const claude = value.filter((entry): entry is ClaudeCliBackendSpec => isClaudeCliBackend(entry));
    const dirs = claude.flatMap((entry) => (entry.configDir === null ? [] : [resolve(entry.configDir)]));
    if (new Set(dirs).size !== dirs.length)
      ctx.addIssue({ code: "custom", message: "configDir must be unique" });
    // A queue without an Anthropic account is accepted (gateways only); then there are no dev sessions and the
    // doctor warns. With any Anthropic account, exactly one is the `~/.claude` one.
    if (claude.length > 0 && claude.filter((entry) => entry.configDir === null).length !== 1) {
      ctx.addIssue({
        code: "custom",
        message:
          "exactly one claude-cli backend must have configDir null (the ~/.claude account, which also runs dev sessions)",
      });
    }
    const gatewayAccounts = value.filter(isGatewayBackend).map(accountOf);
    if (new Set(gatewayAccounts).size !== gatewayAccounts.length)
      ctx.addIssue({
        code: "custom",
        message: "ninerouter entries must not repeat the same server and model",
      });
    const workDirs = value
      .filter((entry): entry is AgentCliBackendSpec => isAgentCliBackend(entry))
      .map((entry) => resolve(entry.workDir));
    if (new Set(workDirs).size !== workDirs.length)
      ctx.addIssue({ code: "custom", message: "workDir must be unique" });
    for (const taskClass of QUEUE_TASK_CLASSES) {
      if (!value.some((entry) => entry.classes.includes(taskClass))) {
        ctx.addIssue({ code: "custom", message: `at least one backend must serve "${taskClass}"` });
      }
    }
    // A last-resort entry only makes sense behind another entry that serves the same classes.
    for (const entry of value.filter(isLastResortBackend)) {
      for (const taskClass of entry.classes) {
        if (
          !value.some(
            (other) => other !== entry && !isLastResortBackend(other) && other.classes.includes(taskClass),
          )
        ) {
          ctx.addIssue({
            code: "custom",
            message: `last-resort backend ${entry.id} needs another backend that serves "${taskClass}"`,
          });
        }
      }
    }
  })
  .default(() => [
    { id: HOME_BACKEND_ID, kind: "claude-cli" as const, configDir: null, classes: [...QUEUE_TASK_CLASSES] },
  ]);

const reply = z.strictObject({
  maxPartChars: positiveInt.default(3000),
  maxParts: positiveInt.default(6),
  typingIndicator: z.boolean().default(true),
});

/**
 * Highest tier that can be revived or accepted by a short reply. T3 is left out on purpose: a sensitive request is
 * never redone on its own nor approved by a loose word; the TOTP variant is a separate key.
 */
export const REPLY_TIER_LIMITS = ["T0", "T1", "T2"] as const;

/** Validity of an approval request when the file says nothing (60 minutes, as the service always used; the Settings screen shows this value). */
export const DEFAULT_APPROVAL_TTL_SEC = 3600;

const approvalsShape = z.strictObject({
  /** Validity of an approval request, in seconds. The key of the Settings screen: it is what the service uses. */
  ttlSec: positiveInt.optional(),
  /**
   * Older key, in minutes. A file that has it and no `ttlSec` keeps its deadline (read as `ttlMinutes * 60`); when
   * both are present `ttlSec` wins.
   */
  ttlMinutes: positiveInt.optional(),
  /** Window in which an expired or orphaned request can still be revived by a late reply. */
  reviveWindowHours: positiveInt.default(24),
  /** Validity of the revival's "are you sure?" question. */
  reviveConfirmMinutes: positiveInt.default(10),
  /** Validity of the single-use pre-authorization created by the second confirmation. */
  preauthMinutes: positiveInt.default(10),
  reviveMaxTier: z.enum(REPLY_TIER_LIMITS).default("T2"),
  /** Accepts reviving T3 only with a second confirmation by TOTP code. */
  reviveT3WithTotp: z.boolean().default(false),
  /** A short reply that does not quote the message counts up to this tier. */
  plainReplyMaxTier: z.enum(REPLY_TIER_LIMITS).default("T2"),
  /** The owner's 👍/👎 reaction on the request message decides the request. */
  reactionApprove: z.boolean().default(false),
  codeLength: z.number().int().min(4).max(8).default(4),
  allowRunScope: z
    .boolean()
    .default(false)
    .refine((value) => !value, { message: notImplemented("assistant.approvals.allowRunScope") }),
});

/**
 * The parsed section always carries both deadline keys with the effective value, so every reader (the service, the
 * screen, the diff of the gate) sees one number: `ttlSec` when the file has it, else the older `ttlMinutes` times 60,
 * else the default. `ttlMinutes` is then the same deadline in minutes (rounded up) and is only read from the file when
 * `ttlSec` is absent.
 */
const approvals = approvalsShape.transform(({ ttlSec, ttlMinutes, ...rest }) => {
  const effectiveSec = ttlSec ?? (ttlMinutes !== undefined ? ttlMinutes * 60 : DEFAULT_APPROVAL_TTL_SEC);
  return {
    ...rest,
    ttlSec: effectiveSec,
    ttlMinutes: ttlSec === undefined && ttlMinutes !== undefined ? ttlMinutes : Math.ceil(effectiveSec / 60),
  };
});

const tiers = z.strictObject({
  /** Per tool; stricter is free, looser is an escalation (human gate). */
  overrides: z
    .record(z.string().min(1), z.enum(["T0", "T1", "T2", "T3"]))
    .default({})
    .refine((value) => Object.keys(value).length === 0, {
      message: notImplemented("assistant.tiers.overrides"),
    }),
});

const memory = z.strictObject({
  maxEntries: positiveInt.default(500),
  maxEntryChars: positiveInt.default(2000),
  injectBudgetChars: positiveInt.default(8000),
});

/** Whisper sizes accepted by `transcribe-cli`. */
export const TRANSCRIBER_MODELS = ["tiny", "base", "small", "medium", "large", "turbo"] as const;

/** Transcription backends: `whisper-cpp` is the default; `transcribe-cli` is the older one and the fallback. */
export const TRANSCRIBER_KINDS = ["whisper-cpp", "transcribe-cli"] as const;

/**
 * GGML models accepted by the whisper.cpp backend (file `ggml-<name>.bin` in `whisperCpp.modelDir`, downloaded from
 * the official `ggerganov/whisper.cpp` repository on Hugging Face). Closed list: the name becomes part of a path.
 */
export const WHISPER_CPP_MODELS = [
  "large-v3-turbo-q8_0",
  "large-v3-turbo-q5_0",
  "large-v3-turbo",
  "large-v3",
  "medium",
  "small",
  "base",
] as const;

/** `auto` or `ll`, `lll`, `ll-RR`. Same format the transcriber validates before building the argv. */
const LANGUAGE_PATTERN = /^(?:auto|[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})?)$/;

/**
 * Timeout of one `transcribe-cli` transcription, in seconds. A previous 180 s limit cut off a 1 min 44 s audio.
 * Measured with Whisper `small`: about 20 s fixed to load the model plus ~0.55 s per second of audio; at the
 * `maxSeconds` limit (600 s of audio) that is about 350 s with a warm model and about 450 s when downloading again;
 * 900 s leaves a 2x margin. `transcribe-cli` is the fallback backend.
 */
export const DEFAULT_TRANSCRIBE_TIMEOUT_SEC = 900;

/**
 * Timeout of one whisper.cpp transcription. Measured on an M2 Max (Metal) with `large-v3-turbo-q8_0` over 30
 * audios: ~1.1 s fixed + ~0.031 s per second of audio in the foreground (1 min 44 s in 4.1 s) and 11.5 s for the
 * same audio under the LaunchAgent `ProcessType Background` (~0.11 s per second). 600 s of audio take ~70 s in the
 * daemon; 300 s leaves a 4x margin for a busy machine and for the first read of the model from disk.
 */
export const DEFAULT_WHISPER_CPP_TIMEOUT_SEC = 300;

const whisperCpp = z.strictObject({
  /** `null` = `whisper-cli` on the PATH, in `/opt/homebrew/bin` or `/usr/local/bin`. */
  command: z.string().min(1).nullable().default(null),
  model: z.enum(WHISPER_CPP_MODELS).default("large-v3-turbo-q8_0"),
  /** `null` = `~/.local/share/wa-agent/models`. */
  modelDir: absolutePath.nullable().default(null),
  timeoutSec: positiveInt.default(DEFAULT_WHISPER_CPP_TIMEOUT_SEC),
});

const transcriber = z.strictObject({
  kind: z.enum(TRANSCRIBER_KINDS).default("whisper-cpp"),
  /** Path of `transcribe-cli`; `null` = default path resolved by the audio module. */
  command: z.string().min(1).nullable().default(null),
  /** Whisper size for `transcribe-cli` (passed as a process argument: known values only). */
  model: z.enum(TRANSCRIBER_MODELS).default("small"),
  timeoutSec: positiveInt.default(DEFAULT_TRANSCRIBE_TIMEOUT_SEC),
  /** With `kind: "whisper-cpp"`: if whisper.cpp is missing or fails, use `transcribe-cli` (the doctor warns). */
  fallback: z.boolean().default(true),
  whisperCpp: whisperCpp.prefault({}),
});

/**
 * Audio speed-up before transcribing (ffmpeg `atempo`, preserves pitch). 1 = no speed-up.
 */
export const DEFAULT_AUDIO_TEMPO = 1;

/**
 * Transcript correction before the echo. A run WITHOUT tools receives only the raw transcript and the owner's data
 * (verified memory notes and the owner's messages in their own chat) and returns a corrected reading of names and
 * terms. On failure, an expired deadline or a malformed answer, the raw transcript stays.
 */
export const DEFAULT_TRANSCRIPT_CORRECTION_TIMEOUT_SEC = 20;
/**
 * Haiku 5.5 for the correction. The task is narrow (swap misheard names and terms for ones already in the owner's
 * notes and messages, returning JSON) and the daemon checks the answer shape and falls back to the raw transcript;
 * what matters here is the latency before the echo. If quality is not enough, use
 * `assistant.audio.correction.model: "sonnet"`.
 */
export const DEFAULT_TRANSCRIPT_CORRECTION_MODEL = "claude-haiku-5-5";

const correction = z.strictObject({
  enabled: z.boolean().default(true),
  timeoutSec: positiveInt.max(120).default(DEFAULT_TRANSCRIPT_CORRECTION_TIMEOUT_SEC),
  /**
   * Model for the correction (a short run, without tools, that returns one line of JSON). Fast by default: with the
   * assistant's model and medium effort the correction took up to 74 s from audio to echo and once exceeded 30 s.
   */
  model: z.string().min(1).max(100).default(DEFAULT_TRANSCRIPT_CORRECTION_MODEL),
  /** Reasoning effort of the correction (`--effort`); low, since the task is swapping misheard words. */
  effort: z.enum(["low", "medium", "high"]).default("low"),
});

/**
 * Voice vocabulary. Enables Whisper's initial prompt and the corrector's vocabulary block, fed by short terms that a
 * model extracts from the owner's speech and recent chat. When disabled, Whisper runs without a prompt, the
 * corrector without vocabulary, and no extraction runs.
 */
const vocabulary = z.strictObject({
  enabled: z.boolean().default(true),
});

const audio = z.strictObject({
  enabled: z.boolean().default(true),
  maxSeconds: positiveInt.default(600),
  maxBytes: positiveInt.default(26_214_400),
  /** Language code (`pt`, `en`, `pt-BR`) or `"auto"`. */
  language: z
    .string()
    .regex(LANGUAGE_PATTERN, { message: 'must be "auto" or a language code such as "pt" or "pt-BR"' })
    .default("pt"),
  transcriber: transcriber.prefault({}),
  tempo: z.number().min(1).max(2).default(DEFAULT_AUDIO_TEMPO),
  echoTranscript: z.boolean().default(true),
  correction: correction.prefault({}),
  vocabulary: vocabulary.prefault({}),
});

/**
 * Audio replies (text to speech). The model comes from the closed, tested list (`TTS_MODELS`) and the voice is
 * checked against the model's voices; executable, cache and reference paths change what runs (the human gate
 * treats them as loosening). Defaults come from `DEFAULT_TTS_CONFIG`: Piper with the pt-BR voice
 * `pt_BR-faber-medium` (closed list `PIPER_VOICES`), `say` as the fallback; mlx-audio (Kokoro and others) remains
 * an option.
 */
const PIPER_VOICE_IDS = Object.keys(PIPER_VOICES) as [string, ...string[]];
const ttsPiperDefaults = DEFAULT_TTS_CONFIG.piper;
const ttsPiper = z.strictObject({
  /** `null` = `~/.local/share/wa-agent/piper-venv/bin/python`. */
  python: absolutePath.nullable().default(null),
  /** `null` = `~/.local/share/wa-agent/piper-voices`. */
  modelDir: absolutePath.nullable().default(null),
  model: z.enum(PIPER_VOICE_IDS).default(DEFAULT_PIPER_VOICE),
  speed: z.number().min(TTS_SPEED_MIN).max(TTS_SPEED_MAX).default(ttsPiperDefaults.speed),
  sentenceSilence: z.number().min(0).max(2).default(ttsPiperDefaults.sentenceSilence),
  timeoutSec: positiveInt.max(3600).default(ttsPiperDefaults.timeoutSec),
});
const TTS_MODEL_IDS = Object.keys(TTS_MODELS) as [string, ...string[]];
const ttsMlxDefaults = DEFAULT_TTS_CONFIG.mlxAudio;
const ttsMlxAudio = z
  .strictObject({
    /** `null` = `~/.local/share/wa-agent/tts-venv/bin/python`. */
    python: absolutePath.nullable().default(null),
    /** `null` = `~/.local/share/wa-agent/hf-cache`. */
    hfHome: absolutePath.nullable().default(null),
    model: z.enum(TTS_MODEL_IDS).default(DEFAULT_TTS_MODEL),
    voice: z
      .string()
      .regex(/^[A-Za-z][A-Za-z0-9_]{0,40}$/)
      .default(ttsMlxDefaults.voice),
    langCode: z
      .string()
      .regex(/^[a-z][a-z_-]{0,20}$/)
      .default(ttsMlxDefaults.langCode),
    speed: z.number().min(TTS_SPEED_MIN).max(TTS_SPEED_MAX).default(ttsMlxDefaults.speed),
    /** Only for models that support it (Qwen3); ignored by the others. */
    instruct: z.string().min(1).max(500).nullable().default(null),
    /** Chatterbox only: reference clip (the accent comes from it). */
    refAudio: absolutePath.nullable().default(null),
    timeoutSec: positiveInt.max(3600).default(ttsMlxDefaults.timeoutSec),
  })
  .superRefine((value, ctx) => {
    const voices = TTS_MODELS[value.model]?.voices ?? [];
    if (voices.length > 0 && !voices.includes(value.voice)) {
      ctx.addIssue({
        code: "custom",
        path: ["voice"],
        message: `must be one of the voices of ${value.model}: ${voices.join(", ")}`,
      });
    }
    // Only the language tested with each model: with Kokoro, English ("a"/"b") would make misaki download a spaCy
    // model at runtime (the worker is offline and the daemon must not fetch code from the network).
    const langCode = TTS_MODELS[value.model]?.langCode;
    if (langCode !== undefined && value.langCode !== langCode) {
      ctx.addIssue({
        code: "custom",
        path: ["langCode"],
        message: `must be "${langCode}" for ${value.model} (the only language tested with it)`,
      });
    }
  });

const ttsSay = z.strictObject({
  voice: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9 ()._-]{0,60}$/)
    .default(DEFAULT_TTS_CONFIG.say.voice),
  /** Words per minute; `null` = the voice's own pace. */
  rate: z.number().int().min(80).max(400).nullable().default(null),
});

const tts = z.strictObject({
  enabled: z.boolean().default(DEFAULT_TTS_CONFIG.enabled),
  engine: z.enum(TTS_ENGINES).default(DEFAULT_TTS_CONFIG.engine),
  /** Main engine missing or broken: falls back to `say` (not on timeout). */
  fallback: z.boolean().default(DEFAULT_TTS_CONFIG.fallback),
  piper: ttsPiper.prefault({}),
  mlxAudio: ttsMlxAudio.prefault({}),
  say: ttsSay.prefault({}),
  maxChars: positiveInt.max(100_000).default(DEFAULT_TTS_CONFIG.maxChars),
  maxPartSeconds: positiveInt.min(30).max(3600).default(DEFAULT_TTS_CONFIG.maxPartSeconds),
  maxTotalSeconds: positiveInt.min(30).max(14_400).default(DEFAULT_TTS_CONFIG.maxTotalSeconds),
  bitrateKbps: z.number().int().min(8).max(128).default(DEFAULT_TTS_CONFIG.bitrateKbps),
});

/** Policy when the target session looks open on the owner's computer: it never forks. */
export const WHEN_LIVE_POLICIES = ["warn", "force", "refuse"] as const;

/**
 * Isolated browser for sessions in `auto` mode: headless Playwright MCP, with no stored profile and no login.
 * On by default; turning it on is a loosening, so it goes through the human gate.
 */
const sessionBrowser = z.strictObject({
  enabled: z.boolean().default(true),
  /** Executable of a Chromium browser; `null` = the system default browser, detected at startup. */
  executablePath: z.string().min(1).nullable().default(null),
  /** Days a screenshot or image stays in `<state>/browser/out`. */
  retentionDays: positiveInt.default(7),
  /** Size cap of the output folder, in MB. */
  maxOutputMb: positiveInt.default(200),
});

const sessions = z.strictObject({
  /** Empty = every project under the Claude config directory. */
  roots: z.array(absolutePath).default([]),
  denyPatterns: z.array(z.string().min(1)).default(["**/.ssh/**", "**/secrets/**"]),
  activeWindowSec: positiveInt.default(300),
  /** Cap and default of managed sessions. Default `auto`; bypass only through a TOTP unlock. */
  delegatedMode: z.enum(["readonly", "approve-each", "auto"]).default("auto"),
  mcpAccess: z
    .boolean()
    .default(false)
    .refine((value) => !value, { message: notImplemented("assistant.sessions.mcpAccess") }),
  /**
   * Turn cap of each run of a delegated session (`--max-turns` of the child). Default 250: an older fixed cap of
   * 25 stopped long work midway. Raising it loosens (asks for the code).
   */
  maxTurnsPerRun: positiveInt.max(1_000).default(250),
  /** Minutes without a sign of life until the notice (it only warns; it never kills the run). At most one notice per hour per run. */
  stuckNoticeMin: positiveInt.default(20),
  whenLive: z.enum(WHEN_LIVE_POLICIES).default("warn"),
  browser: sessionBrowser.prefault({}),
  /**
   * Folder where the sessions the assistant creates for project-less work (research, download, routine) run.
   * `null` = `<state>/work-sessions` (see `sessionsWorkDir`), created by the daemon with the inbox hook. Never the
   * assistant's own workspace: a session inside it would be hidden.
   */
  workDir: absolutePath.nullable().default(null),
});

/** Watches: settings of the Teams source. */
const watchConfig = z.strictObject({
  /** Absolute path of the Teams CLI (`teams`); `null` = look on the daemon PATH and in the usual folders. */
  teamsCommand: absolutePath.nullable().default(null),
});

/** Session notice: how the session wakes the assistant. The remaining limits have defaults in the module. */
export const NOTIFY_WAKE_POLICIES = ["relay", "relay_and_assistant"] as const;

/** Host rule of a temporary secret link: exact name or IPv4, `*.suffix` (at least two labels), or an IPv4 CIDR. */
const SECRET_LINK_HOST_RULE =
  /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$|^\d{1,3}(?:\.\d{1,3}){3}\/(?:[0-9]|[12][0-9]|3[0-2])$/;
const secretLinkHostRule = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(SECRET_LINK_HOST_RULE, "must be a host name, an IPv4, *.suffix or an IPv4 CIDR range")
  .refine((rule) => !rule.startsWith("*.") || rule.split(".").length >= 3, {
    message: "a wildcard needs at least two labels after *. (for example *.ts.net)",
  });

/**
 * Temporary secret link (`wa notify --kind secret_link`): an unredacted link to the owner's own chat, deleted after
 * a short time. Only `allowedHosts` may be linked; widening the list or any limit loosens (human gate).
 */
const secretLink = z
  .strictObject({
    enabled: z.boolean().default(true),
    allowedHosts: z
      .array(secretLinkHostRule)
      .max(50)
      .default([...DEFAULT_SECRET_LINK_HOSTS]),
    defaultTtlSec: positiveInt.max(3600).default(120),
    maxTtlSec: positiveInt.max(3600).default(600),
    maxChars: positiveInt.max(2000).default(300),
    perSessionPerHour: positiveInt.default(10),
    globalPerHour: positiveInt.default(30),
  })
  .refine((value) => value.defaultTtlSec <= value.maxTtlSec, {
    message: "defaultTtlSec cannot be above maxTtlSec",
    path: ["defaultTtlSec"],
  });

const notify = z.strictObject({
  enabled: z.boolean().default(true),
  /** `relay`: the daemon's report only; `relay_and_assistant`: wakes an assistant run (with the fallback report). */
  wake: z.enum(NOTIFY_WAKE_POLICIES).default("relay_and_assistant"),
  progressEnabled: z.boolean().default(false),
  /** Maximum delegation depth (owner = 1; born from a wake = parent + 1). */
  maxDepth: positiveInt.default(2),
  maxWakesPerHour: positiveInt.default(10),
  /** With no answer from the wake run within this time, the daemon sends the deterministic report. */
  wakeFallbackSec: positiveInt.default(120),
  /** A session question with no answer closes after this many hours. */
  questionTtlHours: positiveInt.default(24),
  secretLink: secretLink.prefault({}),
});

/** Daemon restart through WhatsApp (`wa_daemon_restart`): off by default and always with the authenticator code. */
const restart = z.strictObject({
  enabled: z.boolean().default(false),
  /** launchd label that `launchctl kickstart -k` restarts. */
  launchdLabel: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
    .default("com.wa-agent-assistant.daemon"),
  /** Validity of the green-tests marker written by the orchestrator. */
  markerMaxAgeMin: positiveInt.default(360),
  /** Minimum interval between two restarts. */
  minIntervalMin: positiveInt.default(15),
});

/** Hook-based inbox: owner messages to Claude Code sessions (off by default). */
const inbox = z.strictObject({
  enabled: z.boolean().default(false),
  maxPerHour: positiveInt.default(30),
  /** Days to keep delivered or rejected messages in the spool. */
  retentionDays: positiveInt.default(7),
  /**
   * Validity of a note in the inbox, the SAME for the hook (read from `hook-policy.json`) and for the daemon sweep.
   * A note for a closed session is only read when the owner reopens it, hence 24 h; cap of 72 h. More hours = looser.
   */
  messageTtlHours: positiveInt.max(72).default(24),
  /**
   * Maintenance session (id or exact name) that every session-choice card offers as a fixed option
   * "send to this session to investigate the case". `null` = no option. Neutral for the human gate (it only
   * becomes a card option; the choice is still the owner's).
   */
  maintenanceSession: z.string().min(1).max(200).nullable().default(null),
  /**
   * Read monitor. After leaving a note that the session did not pick up right away, the daemon checks after this
   * many minutes (double if the session was working) whether it left `pending/`; if not, it warns the owner ONCE.
   * In memory only: a daemon restart loses the checks in progress. 0 disables. Neutral for the human gate (it is
   * only a notice).
   */
  readCheckMinutes: z.number().int().min(0).max(240).default(10),
  /**
   * After writing the note, ring the bell of an IDLE session through the Claude Code cross-session message channel
   * (fixed text with the id, no content), so it opens a turn and the hook delivers the signed note.
   */
  wakeSessions: z.boolean().default(true),
  /** How long to wait after the bell to see whether the session woke up (the sentence to the owner depends on it). */
  wakeObserveMs: nonNegativeInt.max(30_000).default(8000),
  /**
   * CLOSED sessions that the daemon may open in VSCode to read a note (link
   * `vscode://anthropic.claude-code/open?session=<id>`, which also starts a closed VSCode), and then ring the
   * bell. Claude Code session ids; `"*"` = all. Empty = only open sessions are woken. Growing the list loosens
   * (human gate, one code per change).
   */
  openSessions: z
    .array(z.union([z.literal("*"), z.string().regex(SESSION_ID_RE, "expected a Claude Code session id")]))
    .max(100)
    .default([]),
  /** How long to wait for the opened session's process to come up (the VSCode prompt may wait for the owner's click). */
  openWaitSec: z.number().int().min(10).max(600).default(120),
  /**
   * If the listed session does not come up in VSCode within the wait, the daemon resumes it without a window (like
   * the sessions it creates). Nobody sees or approves anything in that run. Turning it on loosens.
   */
  openFallbackResume: z.boolean().default(true),
});

/**
 * Bypass unlock requested through the chat. There is no default expiry: the assistant picks the expiry for each job
 * or asks the owner. `maxExpiryMinutes` is only a GUARD: above it (or "no expiry") the daemon refuses.
 * `null` = no cap (accepts "until I revoke" again). Same value as `DEFAULT_MAX_EXPIRY_MINUTES` of the unlock module.
 */
export const DEFAULT_UNLOCK_MAX_EXPIRY_MINUTES = 12 * 60;

const unlock = z.strictObject({
  maxExpiryMinutes: positiveInt
    .max(365 * 24 * 60)
    .nullable()
    .default(DEFAULT_UNLOCK_MAX_EXPIRY_MINUTES),
});

/** Voice and pacing of the assistant's messages. Disabled: sending behaves as usual. */
const humanVoice = z.strictObject({
  enabled: z.boolean().default(false),
  /** Random delay before each send, scaled by the text length. */
  delayMinMs: nonNegativeInt.default(1000),
  delayMaxMs: nonNegativeInt.default(3500),
  /** Minimum gap between messages in the same chat. */
  minGapSec: nonNegativeInt.default(3),
  /** Events within this window become a single message. */
  coalesceWindowSec: nonNegativeInt.default(5),
  /** Identical text is not resent within this window. */
  noRepeatWindowMin: nonNegativeInt.default(10),
  composingPresence: z.boolean().default(true),
  /** Drops the bot prefix from approval requests and notices. */
  dropPrefixOnNotices: z.boolean().default(false),
});
const humanVoiceChecked = humanVoice.refine((value) => value.delayMinMs <= value.delayMaxMs, {
  message: "delayMinMs must not exceed delayMaxMs",
  path: ["delayMinMs"],
});

/** Owner's time zone for every time shown to them; `null` = the computer's time zone. */
const timezone = z
  .string()
  .min(1)
  .refine(
    (value) => {
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: value });
        return true;
      } catch {
        return false;
      }
    },
    { message: 'must be an IANA time zone such as "America/Sao_Paulo"' },
  )
  .nullable();

/** Control of Cursor Agent chats by the WhatsApp assistant. */
const cursorSessions = z.strictObject({
  enabled: z.boolean().default(true),
  /** `null` = `~/.cursor/projects`. */
  projectsRoots: z.array(z.string().min(1).max(500)).max(20).nullable().default(null),
  /** `agent`/`cursor-agent` binary; `null` = same as `assistant.runner.agentCommand`. */
  agentCommand: z.string().min(1).nullable().default(null),
  /** Launches with `--force` (edit and shell). Turning it on loosens. */
  defaultForce: z.boolean().default(true),
  maxConcurrent: z.number().int().min(1).max(20).default(3),
});

/** What to do with owner messages that arrived late (daemon down or without a connection). */
export enum LateMessagesMode {
  /** Default: the assistant treats each one as new and reports what it did. */
  Act = "act",
  /** Only lists the late ones and offers a card (1 run all, 2 choose, 3 discard). */
  Ask = "ask",
}

/** `wa doctor` warnings the owner already decided to accept (they only change the doctor display; nothing is enabled). */
export enum DoctorWarningId {
  FileVault = "filevault",
}

/** What `wa doctor accept <id>` records (the state in which the decision holds) and the list text. */
export const ACCEPTABLE_WARNINGS: Readonly<Record<DoctorWarningId, { state: string; what: string }>> = {
  [DoctorWarningId.FileVault]: { state: "off", what: "FileVault off" },
};

const acceptedWarning = z.strictObject({
  id: z.enum(DoctorWarningId),
  /** Environment state in which the decision holds (FileVault: `off`); another state brings the warning back. */
  state: z.string().min(1).max(40),
  /** Day of the owner's decision, `YYYY-MM-DD`. */
  decidedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD"),
});
export type AcceptedWarning = z.output<typeof acceptedWarning>;

const doctorConfig = z.strictObject({
  acceptedWarnings: z.array(acceptedWarning).max(20).default([]),
});

export const assistantConfigSchema = z.strictObject({
  enabled: z.boolean().default(false),
  replyPrefix: replyPrefix.default(""),
  timezone: timezone.default(null),
  /** Late-message handling; the default is `act`. */
  lateMessages: z.enum(LateMessagesMode).default(LateMessagesMode.Act),
  humanVoice: humanVoiceChecked.prefault({}),
  trigger: trigger.prefault({}),
  runner: runner.prefault({}),
  session: session.prefault({}),
  continuity: continuity.prefault({}),
  taintJudge: taintJudge.prefault({}),
  webChannel: webChannel.prefault({}),
  limits: limits.prefault({}),
  alerts: alerts.prefault({}),
  backends,
  reply: reply.prefault({}),
  approvals: approvals.prefault({}),
  tiers: tiers.prefault({}),
  memory: memory.prefault({}),
  audio: audio.prefault({}),
  tts: tts.prefault({}),
  sessions: sessions.prefault({}),
  watch: watchConfig.prefault({}),
  notify: notify.prefault({}),
  restart: restart.prefault({}),
  inbox: inbox.prefault({}),
  unlock: unlock.prefault({}),
  cursorSessions: cursorSessions.prefault({}),
  /** Doctor warnings already decided by the owner. */
  doctor: doctorConfig.prefault({}),
  /** Groups where the assistant answers right away (empty = none; nothing changes). */
  groups: groupAssistantListSchema,
});

export type AssistantConfig = z.output<typeof assistantConfigSchema>;

/** The validated section is exactly the `TtsConfig` the speech module consumes (a type error here = divergence). */
export function ttsConfigOf(config: AssistantConfig): TtsConfig {
  return config.tts;
}

/** Default configuration (assistant disabled). */
export function defaultAssistantConfig(): AssistantConfig {
  return assistantConfigSchema.parse({});
}

/**
 * Validates the `assistant` key. Missing (`undefined`) = defaults. Throws `WaError("INVALID_INPUT")` listing each
 * problem with its path (`assistant.<field>`), in the same format as `parsePolicyConfig`.
 */
export function parseAssistantConfig(raw: unknown): AssistantConfig {
  const result = assistantConfigSchema.safeParse(raw ?? {});
  if (result.success) return result.data;
  const problems = result.error.issues.map((issue) => {
    const path = ["assistant", ...issue.path.map(String)].join(".");
    return `${path}: ${issue.message}`;
  });
  throw new WaError("INVALID_INPUT", `Invalid assistant config in config.json:\n- ${problems.join("\n- ")}`, {
    problems,
  });
}

/** Working directory of the assistant's `claude`: the configured one or `<state>/assistant/workspace`. */
export function assistantWorkspaceDir(config: AssistantConfig, stateDir: string): string {
  return config.runner.workspaceDir ?? join(stateDir, "assistant", "workspace");
}

/** Default folder of the work sessions created by the assistant (the daemon creates it and installs the hook there). */
export function defaultSessionsWorkDir(stateDir: string): string {
  return join(stateDir, "work-sessions");
}

/** Work folder of the sessions created by the assistant: the configured one or the default. */
export function sessionsWorkDir(config: AssistantConfig, stateDir: string): string {
  return config.sessions.workDir ?? defaultSessionsWorkDir(stateDir);
}
