#!/usr/bin/env node
/**
 * wa-writing-style: the learning base and the Claude Code hook of the "how to write on WhatsApp" skill.
 *
 * SINGLE file, native node modules only, so the installer can copy it as it is. Commands:
 *   status                       where the learned base is, whether it is git-ignored, how many rules it holds
 *   init                         create the base (learned/entries, learned/.gitignore)
 *   add --json -                 record a correction ({ literal, rule, triggers? } on stdin)
 *   list [--all]                 print the rules (active ones, or all with --all)
 *   retire <id>                  stop using a rule (kept in the base, marked retired)
 *   remind [--text "<message>"]  print the reminder the hook would inject
 *   hook                         Claude Code hook: reads the event JSON on stdin, prints the hook JSON (or nothing)
 *
 * The learned base lives in `learned/` next to this skill (git-ignored), or in `$WA_STYLE_HOME` when set. It holds the
 * owner's own words, so it never goes to a repository: `add` refuses to write unless the folder is ignored by git (or
 * not inside a git work tree at all). The hook fails open: any error prints nothing and exits 0.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const HOOK_MARKER = "wa-writing-style-hook";
export const ENV_HOME = "WA_STYLE_HOME";
/** The same session is not reminded again for this long (a chat with several sends in a row is not nagged). */
export const REPEAT_WINDOW_MS = 10 * 60_000;
/** Cap on the text the hook adds to the model's context. */
export const MAX_INJECTION_CHARS = 3_600;
/** Cap on the learned rules inside it, and on how many. */
export const MAX_LEARNED_CHARS = 1_200;
export const MAX_LEARNED_RULES = 8;
const MAX_LITERAL_CHARS = 400;
const MAX_RULE_CHARS = 200;
const MAX_TRIGGERS = 8;
const MAX_STDIN_BYTES = 262_144;

const SKILL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Used only when `assets/default-rules.md` is missing, so the reminder never comes out empty. */
const BUILTIN_DEFAULTS = [
  "Short: one message, as few lines as the point allows.",
  "Informal and natural, in the language the owner uses with this person.",
  "Lead with the answer or the ask. One question per message, put last.",
  "Plain text, no long lists or headings. Do not narrate your process.",
  "Never include secrets, codes or personal data the recipient does not have.",
];

/** Where the learned base is: `$WA_STYLE_HOME`, else `learned/` beside the skill. */
export function learnedDir(env = process.env) {
  const custom = env[ENV_HOME];
  return custom?.trim() ? resolve(custom.trim()) : join(SKILL_DIR, "learned");
}

// ---------------------------------------------------------------------------------------------------------------------
// git-ignore guard

function git(args, cwd) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 5_000 });
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim(), failed: r.error !== undefined };
}

function nearestExisting(path) {
  let p = path;
  while (!existsSync(p)) {
    const up = dirname(p);
    if (up === p) return p;
    p = up;
  }
  return p;
}

/** `ok` when the base is ignored by git, or lives outside any git work tree. */
export function ignoreCheck(dir) {
  const base = nearestExisting(dir);
  const top = git(["rev-parse", "--show-toplevel"], base);
  if (top.failed || top.code !== 0) return { ok: true, repo: null };
  const probe = join(dir, "entries", "probe.json");
  const ignored = git(["check-ignore", "-q", "--no-index", probe], base).code === 0;
  return { ok: ignored, repo: top.out };
}

// ---------------------------------------------------------------------------------------------------------------------
// sanitising what gets stored

const SECRET_PATTERNS = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b[A-Fa-f0-9]{40,}\b/g,
  /\b[A-Za-z0-9+/_-]{48,}={0,2}/g,
  /\bBearer\s+[A-Za-z0-9._-]{16,}/gi,
];
const PHONE = /\+?\d[\d\s().-]{7,}\d/g;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

/** Secrets, phone numbers and e-mail addresses become `[omitted]`; control characters are dropped. */
export function sanitize(text, max) {
  let s = String(text ?? "")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  for (const re of SECRET_PATTERNS) s = s.replace(re, "[omitted]");
  s = s.replace(EMAIL, "[omitted]").replace(PHONE, "[omitted]");
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const STOP = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "when",
  "from",
  "your",
  "you",
  "not",
  "but",
  "are",
  "uma",
  "para",
  "com",
  "que",
  "por",
  "nao",
  "não",
  "como",
]);

export function tokens(text) {
  return new Set(
    String(text ?? "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 4 && !STOP.has(w)),
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// the learned base

const entriesDir = (dir) => join(dir, "entries");

function writeAtomic(path, content) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, path);
}

export function initBase(dir) {
  mkdirSync(entriesDir(dir), { recursive: true, mode: 0o700 });
  const ignoreFile = join(dir, ".gitignore");
  // The base ignores itself: even if the folder ends up inside a repository, nothing in it can be staged.
  if (!existsSync(ignoreFile)) writeFileSync(ignoreFile, "*\n", { mode: 0o600 });
}

export function readEntries(dir) {
  const folder = entriesDir(dir);
  if (!existsSync(folder)) return [];
  const out = [];
  for (const name of readdirSync(folder)) {
    if (!name.endsWith(".json")) continue;
    try {
      const e = JSON.parse(readFileSync(join(folder, name), "utf8"));
      if (e && typeof e.id === "string" && typeof e.rule === "string") out.push(e);
    } catch {
      // a damaged entry is skipped, never fatal
    }
  }
  return out.sort((a, b) => String(a.date).localeCompare(String(b.date)));
}

export function addEntry(dir, input, now = new Date()) {
  const literal = sanitize(input.literal, MAX_LITERAL_CHARS);
  const rule = sanitize(input.rule, MAX_RULE_CHARS);
  if (!literal || !rule)
    return { ok: false, status: "invalid", detail: "literal and rule are both required" };
  const guard = ignoreCheck(dir);
  if (!guard.ok) {
    return {
      ok: false,
      status: "base_not_ignored",
      detail: `${dir} is inside the git work tree ${guard.repo} and is not ignored; add it to .gitignore or set ${ENV_HOME}`,
    };
  }
  initBase(dir);
  const normalized = rule.toLowerCase();
  const existing = readEntries(dir).find((e) => e.status === "active" && e.rule.toLowerCase() === normalized);
  if (existing) return { ok: false, status: "duplicate", id: existing.id };
  const triggers = (Array.isArray(input.triggers) ? input.triggers : [])
    .map((t) => sanitize(t, 40).toLowerCase())
    .filter(Boolean)
    .slice(0, MAX_TRIGGERS);
  const date = now.toISOString().slice(0, 10);
  const hash = createHash("sha1").update(`${literal}\n${rule}`).digest("hex").slice(0, 6);
  const entry = {
    id: `ws-${date.replaceAll("-", "")}-${hash}`,
    date,
    status: "active",
    literal,
    rule,
    triggers,
  };
  writeAtomic(join(entriesDir(dir), `${entry.id}.json`), `${JSON.stringify(entry, null, 2)}\n`);
  return { ok: true, status: "added", entry };
}

export function retireEntry(dir, id) {
  const path = join(entriesDir(dir), `${String(id).replace(/[^A-Za-z0-9-]/g, "")}.json`);
  if (!existsSync(path)) return { ok: false, status: "not_found", id };
  const entry = JSON.parse(readFileSync(path, "utf8"));
  entry.status = "retired";
  writeAtomic(path, `${JSON.stringify(entry, null, 2)}\n`);
  return { ok: true, status: "retired", id: entry.id };
}

// ---------------------------------------------------------------------------------------------------------------------
// reminder text

function defaultRules(dir) {
  for (const file of [join(dir, "defaults.md"), join(SKILL_DIR, "assets", "default-rules.md")]) {
    try {
      const lines = readFileSync(file, "utf8")
        .split("\n")
        .filter((l) => l.startsWith("- "))
        .map((l) => l.slice(2).trim());
      if (lines.length > 0) return lines;
    } catch {
      // try the next source
    }
  }
  return BUILTIN_DEFAULTS;
}

/** Active rules, the ones that match the message first (by trigger or rule words), then the most recent. */
export function pickRules(entries, messageText) {
  const message = tokens(messageText);
  const scored = entries
    .filter((e) => e.status === "active")
    .map((e, index) => {
      const words = [...tokens(`${(e.triggers ?? []).join(" ")} ${e.rule}`)];
      const hits = words.filter((w) => message.has(w)).length;
      return { e, score: hits * 10 + (e.triggers?.length ? 0 : 1), index };
    })
    .sort((a, b) => b.score - a.score || b.index - a.index);
  const picked = [];
  let used = 0;
  for (const { e } of scored) {
    const line = `- ${e.rule}`;
    if (picked.length >= MAX_LEARNED_RULES || used + line.length > MAX_LEARNED_CHARS) continue;
    picked.push(line);
    used += line.length + 1;
  }
  return picked;
}

export function buildReminder({ dir, text = "", scriptPath }) {
  const learned = pickRules(readEntries(dir), text);
  const lines = [
    "[wa-writing-style] You are about to write to someone on WhatsApp. Apply these rules to the text you send. Do not mention them.",
    "BEFORE you write, read the latest messages of this conversation (wa_list_messages, or `wa messages <chat>`): what the owner already said, what was already promised, what was already answered. Do not repeat it and do not contradict it (if the owner just said he will check something, do not promise it again). Mirror the length and manner of the owner's own recent messages.",
    "Starting rules:",
    ...defaultRules(dir).map((r) => `- ${r}`),
  ];
  if (learned.length > 0) {
    lines.push("Learned from the owner's corrections (these win over the starting rules):", ...learned);
  }
  lines.push(
    `If the owner corrects how you write, record it afterwards: node "${scriptPath}" add --json - (stdin: {"literal": "<their words>", "rule": "<one line>", "triggers": ["<keyword>"]}). These rules are about style only; facts about the owner belong in memory, standing conduct rules in the directives.`,
  );
  const out = lines.join("\n");
  return out.length > MAX_INJECTION_CHARS ? `${out.slice(0, MAX_INJECTION_CHARS - 1)}…` : out;
}

// ---------------------------------------------------------------------------------------------------------------------
// hook

const SEND_TOOLS =
  /^mcp__.+__(wa_send_text|wa_send_media|wa_send_poll|wa_edit_message|wa_create_draft|wa_agent_notify)$/;
/** `wa send ...`, `wa reply ...`, `wa edit ...`, `wa notify ...`, `wa draft create ...` at the start of a command or after a separator. */
const SEND_COMMAND = /(?:^|[;&|(]\s*|\n\s*)(?:[\w./-]*\/)?wa\s+(?:send|reply|edit|notify|draft\s+create)\b/;

/** The message text the call is about to send, as far as it can be read from the tool input. */
function messageText(toolName, toolInput) {
  if (toolName === "Bash") return typeof toolInput?.command === "string" ? toolInput.command : "";
  const parts = [toolInput?.text, toolInput?.caption, toolInput?.question, toolInput?.message];
  const nested = toolInput?.payload ?? toolInput?.draft;
  if (nested && typeof nested === "object") parts.push(nested.text, nested.caption, nested.question);
  return parts.filter((p) => typeof p === "string").join("\n");
}

export function isSendCall(toolName, toolInput) {
  if (typeof toolName !== "string") return false;
  if (toolName === "Bash") return SEND_COMMAND.test(String(toolInput?.command ?? ""));
  return SEND_TOOLS.test(toolName);
}

function seenRecently(dir, sessionId, now) {
  if (!sessionId || !/^[A-Za-z0-9_-]{1,100}$/.test(sessionId)) return false;
  const file = join(dir, ".state", "reminded.json");
  let state = {};
  try {
    state = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    state = {};
  }
  if (typeof state[sessionId] === "number" && now - state[sessionId] < REPEAT_WINDOW_MS) return true;
  state[sessionId] = now;
  for (const [k, v] of Object.entries(state)) if (now - v > 24 * 3_600_000) delete state[k];
  try {
    if (ignoreCheck(dir).ok) {
      mkdirSync(join(dir, ".state"), { recursive: true, mode: 0o700 });
      writeAtomic(file, JSON.stringify(state));
    }
  } catch {
    // no state: the reminder simply repeats
  }
  return false;
}

/** Returns the hook output object, or `null` to print nothing. Pure of stdout; reads and writes only the base. */
export function runHook(
  input,
  { dir = learnedDir(), now = Date.now(), scriptPath = fileURLToPath(import.meta.url) } = {},
) {
  if (input?.hook_event_name !== "PreToolUse") return null;
  if (!isSendCall(input.tool_name, input.tool_input)) return null;
  // The base has to be a folder we may read; a hook must never block or fail a send.
  if (existsSync(dir) && !statSync(dir).isDirectory()) return null;
  if (seenRecently(dir, input.session_id, now)) return null;
  const text = buildReminder({ dir, text: messageText(input.tool_name, input.tool_input), scriptPath });
  return { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: text } };
}

// ---------------------------------------------------------------------------------------------------------------------
// CLI

function readStdin() {
  try {
    return readFileSync(0, { encoding: "utf8" }).slice(0, MAX_STDIN_BYTES);
  } catch {
    return "";
  }
}

function flag(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

export function main(argv, env = process.env) {
  const [command, ...rest] = argv;
  const dir = learnedDir(env);
  const scriptPath = fileURLToPath(import.meta.url);
  switch (command) {
    case "hook": {
      try {
        const input = JSON.parse(readStdin() || "{}");
        const out = runHook(input, { dir, scriptPath });
        if (out) process.stdout.write(JSON.stringify(out));
      } catch {
        // fail open: no injection, no noise
      }
      return 0;
    }
    case "status": {
      const guard = ignoreCheck(dir);
      const entries = readEntries(dir);
      print({
        status: guard.ok ? "ready" : "base_not_ignored",
        learnedDir: dir,
        exists: existsSync(dir),
        gitIgnored: guard.ok,
        activeRules: entries.filter((e) => e.status === "active").length,
        retiredRules: entries.filter((e) => e.status === "retired").length,
      });
      return guard.ok ? 0 : 1;
    }
    case "init": {
      const guard = ignoreCheck(dir);
      if (!guard.ok) {
        print({ ok: false, status: "base_not_ignored", learnedDir: dir });
        return 1;
      }
      initBase(dir);
      print({ ok: true, status: "ready", learnedDir: dir });
      return 0;
    }
    case "add": {
      let input;
      try {
        input = JSON.parse(readStdin());
      } catch {
        print({ ok: false, status: "invalid", detail: "stdin must be JSON: { literal, rule, triggers? }" });
        return 1;
      }
      const result = addEntry(dir, input);
      print(result);
      return result.ok ? 0 : 1;
    }
    case "list": {
      const all = rest.includes("--all");
      print(readEntries(dir).filter((e) => all || e.status === "active"));
      return 0;
    }
    case "retire": {
      const result = retireEntry(dir, rest[0] ?? "");
      print(result);
      return result.ok ? 0 : 1;
    }
    case "remind": {
      process.stdout.write(`${buildReminder({ dir, text: flag(rest, "--text") ?? "", scriptPath })}\n`);
      return 0;
    }
    default:
      process.stderr.write("usage: style.mjs status|init|add|list|retire|remind|hook\n");
      return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
