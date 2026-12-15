import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  addEntry,
  buildReminder,
  ignoreCheck,
  isSendCall,
  MAX_INJECTION_CHARS,
  pickRules,
  REPEAT_WINDOW_MS,
  readEntries,
  retireEntry,
  runHook,
  sanitize,
} from "../../skills/wa-writing-style/scripts/style.mjs";

const SCRIPT = resolve("skills/wa-writing-style/scripts/style.mjs");
const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "wa-style-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sendText = (text: string, session = "s1") => ({
  hook_event_name: "PreToolUse",
  session_id: session,
  tool_name: "mcp__wa__wa_send_text",
  tool_input: { chat: "Alex", text },
});

describe("send detection", () => {
  it("Given WhatsApp send tools and commands then they are sends; other calls are not", () => {
    expect(isSendCall("mcp__wa__wa_send_text", {})).toBe(true);
    expect(isSendCall("mcp__wa-notify__wa_agent_notify", {})).toBe(true);
    expect(isSendCall("mcp__wa__wa_create_draft", {})).toBe(true);
    expect(isSendCall("Bash", { command: 'wa send text Alex "hi"' })).toBe(true);
    expect(isSendCall("Bash", { command: "cd x && wa notify --source t 'done'" })).toBe(true);
    expect(isSendCall("Bash", { command: "wa draft create text Alex hi" })).toBe(true);
    expect(isSendCall("mcp__wa__wa_list_chats", {})).toBe(false);
    expect(isSendCall("Bash", { command: "wa chats --json" })).toBe(false);
    expect(isSendCall("Bash", { command: 'echo "wa send is documented"' })).toBe(false);
    expect(isSendCall("Read", {})).toBe(false);
  });
});

describe("learning base", () => {
  it("Given a correction when added then it is stored with literal, rule and date, and the base ignores itself", () => {
    const dir = join(tmp(), "learned");
    const result = addEntry(
      dir,
      { literal: "too long, two lines", rule: "Keep updates to two lines.", triggers: ["Update"] },
      new Date("2026-01-02T10:00:00Z"),
    );
    expect(result.ok).toBe(true);
    const [entry] = readEntries(dir);
    expect(entry).toMatchObject({
      date: "2026-01-02",
      status: "active",
      literal: "too long, two lines",
      rule: "Keep updates to two lines.",
      triggers: ["update"],
    });
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("*\n");
  });

  it("Given secrets, phone numbers and e-mails when added then they are replaced before writing", () => {
    const text = "call +1 555 010 0199 or ana@example.com, key sk-abcdefghijklmnopqrstuv";
    const clean = sanitize(text, 400);
    expect(clean).toBe("call [omitted] or [omitted], key [omitted]");
  });

  it("Given the same rule twice when added then the second is a duplicate", () => {
    const dir = join(tmp(), "learned");
    addEntry(dir, { literal: "a", rule: "Be brief." });
    expect(addEntry(dir, { literal: "b", rule: "be brief." })).toMatchObject({
      ok: false,
      status: "duplicate",
    });
  });

  it("Given a missing literal or rule when added then it is invalid and nothing is written", () => {
    const dir = join(tmp(), "learned");
    expect(addEntry(dir, { literal: "", rule: "x" })).toMatchObject({ ok: false, status: "invalid" });
    expect(existsSync(dir)).toBe(false);
  });

  it("Given a retired rule when listing for the reminder then it is not used", () => {
    const dir = join(tmp(), "learned");
    const added = addEntry(dir, { literal: "x", rule: "No emojis." });
    if (!added.ok) throw new Error("setup");
    retireEntry(dir, added.entry.id);
    expect(pickRules(readEntries(dir), "anything")).toEqual([]);
  });

  it("Given a folder inside a git work tree that does not ignore it when adding then it refuses", () => {
    const repo = tmp();
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const dir = join(repo, "style");
    const result = addEntry(dir, { literal: "x", rule: "Be brief." });
    expect(result).toMatchObject({ ok: false, status: "base_not_ignored" });
    expect(existsSync(dir)).toBe(false);
    writeFileSync(join(repo, ".gitignore"), "style/\n");
    expect(ignoreCheck(dir).ok).toBe(true);
    expect(addEntry(dir, { literal: "x", rule: "Be brief." }).ok).toBe(true);
  });

  it("Given a folder outside any git work tree then it counts as ignored", () => {
    expect(ignoreCheck(join(tmp(), "learned")).ok).toBe(true);
  });
});

describe("rule selection and reminder", () => {
  it("Given rules with triggers when the message matches one then that rule comes first", () => {
    const dir = join(tmp(), "learned");
    addEntry(
      dir,
      { literal: "a", rule: "Always end with a question.", triggers: [] },
      new Date("2026-01-01"),
    );
    addEntry(dir, { literal: "b", rule: "Name the invoice number up front.", triggers: ["invoice"] });
    const picked = pickRules(readEntries(dir), "please resend the invoice today");
    expect(picked[0]).toBe("- Name the invoice number up front.");
    expect(picked).toHaveLength(2);
  });

  it("Given many long rules then the learned part stays within its cap", () => {
    const dir = join(tmp(), "learned");
    for (let i = 0; i < 30; i++)
      addEntry(dir, { literal: `l${i}`, rule: `Rule number ${i} ${"word ".repeat(30)}` });
    const reminder = buildReminder({ dir, scriptPath: SCRIPT });
    expect(reminder.length).toBeLessThanOrEqual(MAX_INJECTION_CHARS);
    expect(reminder).toContain("add --json -");
    expect(reminder.match(/\n- Rule number/g)?.length ?? 0).toBeLessThanOrEqual(8);
  });

  it("Given no learned rules then the reminder carries the starting rules and the way to record a correction", () => {
    const reminder = buildReminder({ dir: join(tmp(), "learned"), scriptPath: SCRIPT });
    expect(reminder).toContain("[wa-writing-style]");
    expect(reminder).toContain("One question per message");
    expect(reminder).toContain("latest messages of this conversation");
    expect(reminder).toContain("do not contradict it");
    expect(reminder).toContain("No preamble");
    expect(reminder).toContain("add --json -");
    expect(reminder).not.toContain("Learned from the owner's corrections");
  });

  it("Given learned/defaults.md when building the reminder then it replaces the starting rules", () => {
    const dir = join(tmp(), "learned");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "defaults.md"), "- Only my own starting rule.\n");
    const reminder = buildReminder({ dir, scriptPath: SCRIPT });
    expect(reminder).toContain("Only my own starting rule.");
    expect(reminder).not.toContain("One question per message");
  });
});

describe("hook", () => {
  it("Given a PreToolUse send when run then it injects additionalContext with the learned rule", () => {
    const dir = join(tmp(), "learned");
    addEntry(dir, { literal: "too formal", rule: "Never open with a greeting line." });
    const out = runHook(sendText("Hello, how are you?"), { dir, now: 1_000, scriptPath: SCRIPT });
    expect(out?.hookSpecificOutput.hookEventName).toBe("PreToolUse");
    expect(out?.hookSpecificOutput.additionalContext).toContain("Never open with a greeting line.");
  });

  it("Given the same session sending again inside the window then it stays quiet, and speaks again after it", () => {
    const dir = join(tmp(), "learned");
    expect(runHook(sendText("a"), { dir, now: 1_000, scriptPath: SCRIPT })).not.toBeNull();
    expect(runHook(sendText("b"), { dir, now: 2_000, scriptPath: SCRIPT })).toBeNull();
    expect(runHook(sendText("c", "other"), { dir, now: 2_000, scriptPath: SCRIPT })).not.toBeNull();
    expect(
      runHook(sendText("d"), { dir, now: 1_000 + REPEAT_WINDOW_MS + 1, scriptPath: SCRIPT }),
    ).not.toBeNull();
  });

  it("Given other events or tools then nothing is injected", () => {
    const dir = join(tmp(), "learned");
    expect(
      runHook({ hook_event_name: "PostToolUse", tool_name: "mcp__wa__wa_send_text" }, { dir }),
    ).toBeNull();
    expect(runHook({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: {} }, { dir })).toBeNull();
    expect(runHook(null, { dir })).toBeNull();
  });

  it("Given the real script run as a hook with fictional data then it prints the hook JSON, and nothing on garbage", () => {
    const home = join(tmp(), "learned");
    const env = { ...process.env, WA_STYLE_HOME: home };
    spawnSync("node", [SCRIPT, "add", "--json", "-"], {
      env,
      input: JSON.stringify({
        literal: "stop with the lists",
        rule: "No bullet lists in chat.",
        triggers: ["list"],
      }),
    });
    const event = JSON.stringify(sendText("here is the list of items"));
    const run = spawnSync("node", [SCRIPT, "hook"], { env, input: event, encoding: "utf8" });
    expect(run.status).toBe(0);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.hookSpecificOutput.additionalContext).toContain("No bullet lists in chat.");
    const garbage = spawnSync("node", [SCRIPT, "hook"], { env, input: "not json", encoding: "utf8" });
    expect(garbage.status).toBe(0);
    expect(garbage.stdout).toBe("");
    const status = spawnSync("node", [SCRIPT, "status"], { env, encoding: "utf8" });
    expect(JSON.parse(status.stdout)).toMatchObject({ status: "ready", activeRules: 1, gitIgnored: true });
  });
});
