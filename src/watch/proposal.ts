/**
 * Creating a watch through the conversation. The model only describes the owner's request as QUERIES ("Bruno",
 * "team group"); the DAEMON resolves the candidates (owner aliases, contacts, groups) and also writes the card of
 * numbered options, with masked numbers. Nothing is stored without the owner's answer to the card. The daemon
 * reads on its own only the structural answer (digits: "1, 2, 1", or "1" when every target has a single option);
 * an answer in words goes to the daemon's card interpreter (a model without tools), whose output the daemon
 * validates (`WatchService.answerCard`).
 */

import type { Alias, Contact, GroupInfo } from "../core/types.js";
import { WaError } from "../core/types.js";
import { t } from "../i18n/index.js";
import { maskPhone, ruleText, safe } from "./text.js";
import {
  type ActiveWindow,
  DEFAULT_CONTEXT,
  DEFAULT_TRIGGER_CONFIG,
  type GroupMode,
  type TriggerConfig,
  WATCH_DEFAULTS,
  WATCH_LIMITS,
  type WatchAction,
  type WatchContextSpec,
  type WatchJob,
  type WatchSpec,
  type WatchTargetKind,
  type WatchTrigger,
} from "./types.js";
import { validateTrigger } from "./validate.js";
import { parseScheduleText, parseWindow } from "./window.js";

export const PROPOSAL_TTL_MS = 30 * 60_000;
const MAX_CANDIDATES = 5;

export interface ProposeInput {
  name: string;
  targets: { query: string; label?: string; groupMode?: GroupMode; kind?: WatchTargetKind }[];
  action: WatchAction;
  /** Defaults to `inbound_quiet`. */
  trigger?: WatchTrigger;
  keywords?: string[];
  /** `unanswered`: minutes without a reply. */
  afterMin?: number;
  /** `schedule`: "mon-fri 18:00" or cron. */
  schedule?: string;
  mentionNames?: string[];
  debounceMin?: number;
  ownerGraceMin?: number;
  /** "mon-fri 08:00-20:00", "always". */
  window?: string;
  instructions?: string;
  contextSessions?: string[];
  contextPaths?: string[];
  contextMessages?: number;
}

export interface Candidate {
  chatJid: string;
  kind: WatchTargetKind;
  /** Name as WhatsApp shows it (third-party data, sanitized) and the masked number. */
  display: string;
}

export interface ProposalSpec {
  base: Omit<WatchSpec, "targets">;
  targets: { label: string; query: string; candidates: Candidate[]; groupMode?: GroupMode }[];
  /** Readable name of the context sessions (the id stays in `base.context.sessions`). */
  sessionNames: string[];
}

export interface ProposalPorts {
  listAliases(): Promise<Alias[]>;
  searchContacts(query: string): Promise<Contact[]>;
  listGroups(query: string): Promise<GroupInfo[]>;
  /** Claude Code session by name, part of the name or id; `null` when not exactly one match. */
  resolveSession(query: string): Promise<{ id: string; name: string } | null>;
  /** The path exists and is inside `assistant.sessions.roots`, outside the denied patterns. */
  pathAllowed(path: string): Promise<boolean>;
}

function norm(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036F]/g, "")
    .trim();
}

function contactName(c: Contact): string {
  return safe(c.alias ?? c.name ?? c.verifiedName ?? c.pushName ?? t("watch.proposal.noName"));
}

/**
 * Candidates for a query: the owner's exact alias first; then matching contacts and groups. The order comes from
 * the structured `kind` field the model fills in: `group` puts groups first, `person` puts people first, absent
 * keeps people and then groups. The query is never read by words nor trimmed.
 */
export async function resolveCandidates(
  query: string,
  ports: ProposalPorts,
  kind?: WatchTargetKind,
): Promise<Candidate[]> {
  const q = norm(query);
  const out: Candidate[] = [];
  const push = (c: Candidate) => {
    if (out.length < MAX_CANDIDATES && !out.some((o) => o.chatJid === c.chatJid)) out.push(c);
  };
  const digits = query.replace(/\D/g, "");
  if (/^\+?[\d\s()-]{10,}$/.test(query.trim()) && digits.length >= 10 && digits.length <= 15) {
    push({
      chatJid: `${digits}@s.whatsapp.net`,
      kind: "person",
      display: t("watch.proposal.displayNumber", { number: maskPhone(digits) }),
    });
  }
  for (const a of await ports.listAliases()) {
    if (norm(a.alias) === q) {
      const kind: WatchTargetKind = a.jid.endsWith("@g.us") ? "group" : "person";
      push({
        chatJid: a.jid,
        kind,
        display: t("watch.proposal.displayAlias", { alias: safe(a.alias), chat: maskPhone(a.jid) }),
      });
    }
  }
  const groups = async () => {
    for (const g of await ports.listGroups(q).catch(() => [])) {
      push({
        chatJid: g.jid,
        kind: "group",
        display: t("watch.proposal.displayGroup", { subject: safe(g.subject), count: g.participants.length }),
      });
    }
  };
  const contacts = async () => {
    for (const c of await ports.searchContacts(query).catch(() => [])) {
      if (c.jid.endsWith("@g.us")) continue;
      push({ chatJid: c.jid, kind: "person", display: `${contactName(c)} (${maskPhone(c.phone ?? c.jid)})` });
    }
  };
  if (kind === "group") {
    await groups();
    await contacts();
  } else {
    await contacts();
    await groups();
  }
  return out;
}

function minutes(value: number | undefined, fallbackSec: number): number {
  return value === undefined ? fallbackSec : Math.round(value * 60);
}

/** Trigger configuration from the request (only what was given). */
export function triggerFromInput(input: {
  keywords?: string[];
  afterMin?: number;
  schedule?: string;
  mentionNames?: string[];
}): Partial<TriggerConfig> {
  return {
    ...(input.keywords ? { keywords: input.keywords } : {}),
    ...(input.afterMin !== undefined ? { afterSec: Math.round(input.afterMin * 60) } : {}),
    ...(input.schedule ? { cron: parseScheduleText(input.schedule) } : {}),
    ...(input.mentionNames ? { mentionNames: input.mentionNames } : {}),
  };
}

/** The rule of a not-yet-stored watch, in the same words as the list. */
export function ruleOf(base: ProposalSpec["base"]): string {
  const job = {
    ...base,
    trigger: base.trigger ?? "inbound_quiet",
    triggerConfig: { ...DEFAULT_TRIGGER_CONFIG, ...base.triggerConfig },
  } as WatchJob;
  return ruleText(job);
}

function actionText(action: WatchAction): string {
  switch (action) {
    case "suggest_reply":
      return t("watch.proposal.action.suggestReply");
    case "notify":
      return t("watch.proposal.action.notify");
    case "summarize":
      return t("watch.proposal.action.summarize");
  }
}

function groupNote(mode: GroupMode | undefined, cooldownSec: number): string {
  return mode === "all"
    ? t("watch.proposal.groupEveryNote", { minutes: Math.round(cooldownSec / 60) })
    : t("watch.proposal.groupMentionNote");
}

/** Builds the proposal: candidates, sessions and paths checked. Fails clearly when something was not found. */
export async function buildProposal(input: ProposeInput, ports: ProposalPorts): Promise<ProposalSpec> {
  if (input.targets.length === 0) throw new WaError("INVALID_INPUT", "say who to watch");
  if (input.targets.length > WATCH_LIMITS.maxTargets)
    throw new WaError("INVALID_INPUT", `at most ${WATCH_LIMITS.maxTargets} chats per watch`);
  const targets: ProposalSpec["targets"] = [];
  for (const target of input.targets) {
    const candidates = await resolveCandidates(target.query, ports, target.kind);
    targets.push({
      label: (target.label ?? target.query).trim().slice(0, WATCH_LIMITS.maxLabelChars),
      query: target.query,
      candidates,
      ...(target.groupMode ? { groupMode: target.groupMode } : {}),
    });
  }
  const sessions: string[] = [];
  const sessionNames: string[] = [];
  for (const s of input.contextSessions ?? []) {
    const found = await ports.resolveSession(s);
    if (!found)
      throw new WaError("NOT_FOUND", `no single Claude Code session matches "${s}"`, {
        reason: "session_not_found",
      });
    sessions.push(found.id.toLowerCase());
    sessionNames.push(found.name);
  }
  for (const p of input.contextPaths ?? []) {
    if (!(await ports.pathAllowed(p))) {
      throw new WaError(
        "POLICY_DENIED",
        `the path "${p}" is not inside assistant.sessions.roots or does not exist`,
        {
          reason: "path_not_allowed",
        },
      );
    }
  }
  const activeWindow: ActiveWindow | null = input.window ? parseWindow(input.window) : null;
  const trigger = input.trigger ?? "inbound_quiet";
  const triggerConfig = validateTrigger(trigger, input.action, triggerFromInput(input));
  const context: WatchContextSpec = {
    ...DEFAULT_CONTEXT,
    sessions,
    paths: input.contextPaths ?? [],
    ...(input.contextMessages ? { messages: input.contextMessages } : {}),
  };
  return {
    base: {
      name: input.name.trim(),
      trigger,
      triggerConfig,
      action: input.action,
      debounceSec: minutes(input.debounceMin, WATCH_DEFAULTS.debounceSec),
      ownerGraceSec: minutes(input.ownerGraceMin, WATCH_DEFAULTS.ownerGraceSec),
      activeWindow,
      instructions: (input.instructions ?? "").trim(),
      context,
      maxPerHour: WATCH_DEFAULTS.maxPerHour,
      maxPerDay: WATCH_DEFAULTS.maxPerDay,
    },
    targets,
    sessionNames,
  };
}

export const LETTERS = "ABCDEFGHIJ";
/** Giving up is done through the conversation (the card interpreter reads it); there is no magic word. */
export function giveUpText(): string {
  return t("watch.proposal.giveUp");
}

/** Card written by the daemon. Only owner labels, sanitized names and masked numbers. */
export function proposalCard(p: ProposalSpec): string {
  const b = p.base;
  const lines = [t("watch.proposal.cardTitle", { name: safe(b.name) }), t("watch.proposal.whoToWatch")];
  const cooldown = b.triggerConfig?.groupCooldownSec ?? DEFAULT_TRIGGER_CONFIG.groupCooldownSec;
  const keyword = b.trigger === "keyword" || b.trigger === "schedule";
  p.targets.forEach((target, i) => {
    const options =
      target.candidates.length === 0
        ? t("watch.proposal.nobodyFound", { query: safe(target.query) })
        : target.candidates
            .map(
              (c, j) =>
                `${j + 1}) ${c.display}${c.kind === "group" && !keyword ? groupNote(target.groupMode, cooldown) : ""}`,
            )
            .join("  ");
    lines.push(`${LETTERS[i]}) ${safe(target.label)}: ${options}`);
  });
  lines.push(
    t("watch.proposal.ruleLine", {
      rule: ruleOf(b),
      action: actionText(b.action),
      once: b.trigger === "schedule" ? "" : t("watch.proposal.oncePerBurst"),
    }),
  );
  const sources = [
    ...p.sessionNames.map((n) => t("watch.proposal.sessionSource", { name: safe(n) })),
    ...b.context.paths.map((path) => `"${safe(path.split("/").slice(-2).join("/"))}"`),
  ];
  lines.push(
    t("watch.proposal.contextLine", {
      messages: b.context.messages,
      sources: sources.length ? t("watch.proposal.sourcesSuffix", { sources: sources.join(", ") }) : "",
    }),
  );
  if (b.instructions)
    lines.push(t("watch.proposal.instructionsLine", { instructions: safe(b.instructions) }));
  if (p.targets.some((target) => target.candidates.length === 0)) {
    lines.push(t("watch.proposal.cannotActivate"));
  } else if (p.targets.every((target) => target.candidates.length === 1)) {
    lines.push(t("watch.proposal.replyOne", { giveUp: giveUpText() }));
  } else {
    const example = p.targets.map(() => "1").join(", ");
    lines.push(t("watch.proposal.replyNumbers", { example, giveUp: giveUpText() }));
  }
  return lines.join("\n");
}

export type ProposalAnswer =
  | { kind: "confirm"; picks: number[] }
  | { kind: "cancel" }
  | { kind: "invalid"; reason: string }
  | { kind: "none" };

/** Only digits and punctuation (space, comma, semicolon, period): the structural answer to the card. */
const DIGITS_ONLY = /^[\d\s,;.]+$/;

/**
 * Reads the owner's answer to the card by structure only: digits, one per target, in order; or "1" when every
 * target has a single option. `none` = not a structural answer (goes on to the model, which understands words).
 */
export function parseProposalAnswer(text: string, p: Pick<ProposalSpec, "targets">): ProposalAnswer {
  const t = text.trim();
  if (p.targets.some((x) => x.candidates.length === 0)) return { kind: "none" };
  if (!DIGITS_ONLY.test(t) || !/\d/.test(t)) return { kind: "none" };
  const picks = (t.match(/\d+/g) ?? []).map(Number);
  if (picks.length === 1 && picks[0] === 1 && p.targets.every((x) => x.candidates.length === 1))
    return { kind: "confirm", picks: p.targets.map(() => 1) };
  return checkPicks(picks, p);
}

/** Validates the picks (one per target, 1..n). Also used by the interpreted answer (`answerCard`). */
export function checkPicks(picks: readonly number[], p: Pick<ProposalSpec, "targets">): ProposalAnswer {
  if (picks.length !== p.targets.length) {
    return {
      kind: "invalid",
      reason: t("watch.proposal.expectedPicks", { expected: p.targets.length, got: picks.length }),
    };
  }
  for (const [i, pick] of picks.entries()) {
    const max = p.targets[i]?.candidates.length ?? 0;
    if (!Number.isInteger(pick) || pick < 1 || pick > max)
      return {
        kind: "invalid",
        reason: t("watch.proposal.optionMissing", { pick, letter: LETTERS[i] ?? "" }),
      };
  }
  return { kind: "confirm", picks: [...picks] };
}

export function specFromAnswer(
  p: Pick<ProposalSpec, "base" | "targets">,
  picks: readonly number[],
): WatchSpec {
  return {
    ...p.base,
    targets: p.targets.map((t, i) => {
      const c = t.candidates[(picks[i] as number) - 1] as Candidate;
      return {
        chatJid: c.chatJid,
        label: t.label,
        kind: c.kind,
        ...(c.kind === "group" && t.groupMode ? { groupMode: t.groupMode } : {}),
      };
    }),
  };
}
