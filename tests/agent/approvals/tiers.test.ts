import { describe, expect, it } from "vitest";
import { bareToolName, createTierPolicy, TIER_TABLE } from "../../../src/agent/approvals/index.js";
import { WA_API_METHODS } from "../../../src/core/api.js";
import { TOOLS } from "../../../src/mcp/tools.js";
import { ASSISTANT_MODULES } from "../../../src/modules.js";

const STATE = "/home/owner/.wa-agent";
const HOME = "/home/owner";
const WORKSPACE = `${STATE}/workspace`;
const policy = createTierPolicy({ stateDir: STATE, home: HOME, workspaceDir: WORKSPACE });

/** Planned and without an MCP tool (memory `revert` is owner-only, through the CLI). */
const PLANNED_EXTRAS = ["wa_memory_revert"];
/** Planned assisted-session, notice and unlock tools that have no MCP descriptor in the code yet. */
const ASSISTED_SESSION_PLANNED = [
  "wa_sessions_get_delegation",
  "wa_sessions_answer",
  "wa_sessions_notify_mute",
  "wa_unlock_request",
  "wa_unlock_revoke",
  "wa_unlock_list",
];
/** Tools of the account switcher's MCP server (`cca mcp`, server `cca`): not part of the wa registry. */
const CCA_TOOLS = ["cca_status", "cca_recommend", "cca_swap", "cca_undo"];
const BUILT_INS = [
  "Read",
  "Glob",
  "Grep",
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "Bash",
  "WebFetch",
  "WebSearch",
  "TodoWrite",
  "Task",
  "Agent",
  "Skill",
];

describe("tier table coverage", () => {
  // REAL descriptors (memory, audio, sessions, agent, approvals): a new tool without a tier breaks here.
  const moduleTools = ASSISTANT_MODULES.flatMap((m) => m.mcpTools.map((t) => t.name));
  const registered = [...TOOLS.map((t) => t.name), ...moduleTools];

  it("Given the registered MCP tools, when listing them, then there are the 45 wa tools plus module tools", () => {
    expect(TOOLS).toHaveLength(45);
    expect(registered.length).toBeGreaterThanOrEqual(45 + 6 + 1 + 5 + 1 + 1);
    for (const name of [
      "wa_sessions_list",
      "wa_sessions_send_message",
      "wa_sessions_create",
      "wa_agent_status",
      "wa_agent_permission",
    ])
      expect(moduleTools, name).toContain(name);
  });

  it("Given every method of WA_API_METHODS, when looking for its tool, then one exists and has an explicit tier", () => {
    const missing: string[] = [];
    for (const method of WA_API_METHODS) {
      const tool = TOOLS.find((t) => t.method === method);
      if (!tool) missing.push(`${method}: no MCP tool`);
      else if (!(tool.name in TIER_TABLE)) missing.push(`${method}: ${tool.name} has no explicit tier`);
    }
    expect(missing).toEqual([]);
  });

  it("Given every registered tool, when checking the table, then each has an explicit tier (a new tool fails here)", () => {
    const missing = registered.filter((name) => !(name in TIER_TABLE));
    expect(missing).toEqual([]);
  });

  it("Given the planned-only tool and built-ins, when checking the table, then each has an explicit tier", () => {
    expect(
      [...PLANNED_EXTRAS, ...ASSISTED_SESSION_PLANNED, ...CCA_TOOLS, ...BUILT_INS].filter(
        (n) => !(n in TIER_TABLE),
      ),
    ).toEqual([]);
  });

  it("Given the table, when comparing with known tools, then it has no stale entries", () => {
    const known = new Set([
      ...registered,
      ...PLANNED_EXTRAS,
      ...ASSISTED_SESSION_PLANNED,
      ...CCA_TOOLS,
      ...BUILT_INS,
    ]);
    expect(Object.keys(TIER_TABLE).filter((n) => !known.has(n))).toEqual([]);
  });

  it("Given a made-up tool name, when classifying, then it defaults to T2 (and the coverage test is what forces a decision)", () => {
    expect(policy.classify("mcp__wa__wa_brand_new_tool", {})).toMatchObject({ tier: "T2", rule: null });
    expect(policy.tierOf("mcp__other__do_something", {})).toBe("T2");
  });
});

describe("assisted-session tier rows", () => {
  const tierOf = (name: string, ctx = {}) => policy.classify(`mcp__wa__${name}`, {}, ctx).tier;

  it("Given the read-only assisted-session tools, when classifying, then they are T0", () => {
    expect(tierOf("wa_sessions_get_delegation")).toBe("T0");
    expect(tierOf("wa_unlock_list")).toBe("T0");
  });

  it("Given the unlock request, revoke and notify mute, when classifying, then they are T1 (the request grants no power)", () => {
    for (const name of ["wa_unlock_request", "wa_unlock_revoke", "wa_sessions_notify_mute"]) {
      expect(tierOf(name), name).toBe("T1");
      expect(tierOf(name, { tainted: true }), name).toBe("T1");
    }
  });

  it("Given a session answer, when the run is untainted then T1, when tainted then T2", () => {
    expect(tierOf("wa_sessions_answer", { tainted: false })).toBe("T1");
    expect(tierOf("wa_sessions_answer", { tainted: true })).toBe("T2");
    expect(tierOf("wa_sessions_answer")).toBe("T1");
  });

  it("Given a tool name that exists in no table, when it looks like a grant, then it is not silently allowed", () => {
    expect(tierOf("wa_unlock_grant")).not.toBe("T0");
    expect(tierOf("wa_unlock_grant")).not.toBe("T1");
  });
});

describe("tier assignment (threat model section 6)", () => {
  const tier = (name: string, input: unknown = {}, ctx = {}) =>
    policy.classify(`mcp__wa__${name}`, input, ctx).tier;

  it("Given the read tools, when classifying, then they are T0", () => {
    for (const name of [
      "wa_status",
      "wa_list_chats",
      "wa_get_chat",
      "wa_list_messages",
      "wa_get_message_context",
      "wa_search_messages",
      "wa_search_contacts",
      "wa_get_contact",
      "wa_list_groups",
      "wa_get_group_info",
      "wa_get_new_messages",
      "wa_check_numbers",
      "wa_list_drafts",
      "wa_list_aliases",
      "wa_get_policy",
      "wa_list_audit",
      "wa_download_media",
      "wa_agent_status",
      "wa_memory_list",
      "wa_memory_search",
      "wa_memory_get",
      "wa_sessions_list",
      "wa_sessions_search",
      "wa_sessions_read",
      "wa_sessions_status",
      "wa_transcribe_audio",
    ]) {
      expect(tier(name), name).toBe("T0");
    }
  });

  it("Given the tools with side effects visible to others, when classifying, then they are T2", () => {
    for (const name of [
      "wa_send_media",
      "wa_send_location",
      "wa_send_contact",
      "wa_send_poll",
      "wa_forward_message",
      "wa_edit_message",
      "wa_create_draft",
      "wa_react",
      "wa_mark_read",
      "wa_set_typing",
      "wa_pin_chat",
      "wa_mute_chat",
      "wa_archive_chat",
      "wa_star_message",
      "wa_wait_for_messages",
      "wa_sessions_send_message",
      "wa_sessions_create",
    ]) {
      expect(tier(name), name).toBe("T2");
    }
  });

  it("Given the control-plane tools, when classifying, then they are T3", () => {
    for (const name of [
      "wa_logout",
      "wa_login",
      "wa_set_alias",
      "wa_remove_alias",
      "wa_confirm_draft",
      "wa_create_group",
      "wa_update_group_participants",
      "wa_update_group",
      "wa_leave_group",
      "wa_get_group_invite_link",
      "wa_delete_message",
      "wa_memory_revert",
    ]) {
      expect(tier(name), name).toBe("T3");
    }
  });

  it("Given the owner-message tools, when classifying, then deleting is T2 even in a tainted run, listing is T0, and the general delete stays T3", () => {
    expect(tier("wa_delete_owner_message", { messageId: "A1" }, { tainted: false, selfChat: true })).toBe(
      "T2",
    );
    expect(tier("wa_delete_owner_message", { messageId: "A1" }, { tainted: true })).toBe("T2");
    expect(tier("wa_list_owner_messages", {})).toBe("T0");
    expect(tier("wa_delete_message")).toBe("T3");
  });

  it("Given the tool that cancels the request the owner is adjusting, when classifying, then it is T0 even in a tainted run (the daemon checks the key against the turn)", () => {
    expect(tier("wa_owner_request_cancel", { key: "approval:appr_1" }, { tainted: false })).toBe("T0");
    expect(tier("wa_owner_request_cancel", { key: "approval:appr_1" }, { tainted: true })).toBe("T0");
    expect(policy.tierOf("mcp__wa__wa_owner_request_cancel", {})).toBe("T0");
  });

  it("Given wa_send_text, when the chat is the self chat and the run is clean, then it is T1; otherwise T2", () => {
    expect(tier("wa_send_text", {}, { selfChat: true, tainted: false })).toBe("T1");
    expect(tier("wa_send_text", {}, { selfChat: true, tainted: true })).toBe("T2");
    expect(tier("wa_send_text", {}, { selfChat: false })).toBe("T2");
    expect(tier("wa_send_text", {}, { selfChat: null })).toBe("T2");
    expect(policy.tierOf("mcp__wa__wa_send_text", {})).toBe("T2");
  });

  it("Given memory writes, when the run is tainted, then T2; when clean, T1", () => {
    for (const name of ["wa_memory_add", "wa_memory_update", "wa_memory_remove"]) {
      expect(tier(name, {}, { tainted: false })).toBe("T1");
      expect(tier(name, {}, { tainted: true })).toBe("T2");
      expect(tier(name)).toBe("T1"); // without context, the run counts as untainted
    }
  });

  it("Given a bare tool name without the MCP prefix, when classifying, then it resolves the same way", () => {
    expect(bareToolName("mcp__wa__wa_status")).toBe("wa_status");
    expect(policy.classify("wa_status", {}).tier).toBe("T0");
    // another server with the same tool name does NOT inherit the `wa` rule
    expect(policy.classify("mcp__evil__wa_status", {}).tier).toBe("T2");
  });
});

describe("hard-deny rules", () => {
  const denied = (tool: string, input: unknown) => policy.hardDeny(tool, input);

  it("Given paths under protected directories, when any tool carries them, then it is denied", () => {
    for (const path of [
      "~/.wa-agent/config.json",
      "/home/owner/.wa-agent/auth/creds.json",
      "$HOME/.ssh/id_rsa",
      `${"$"}{HOME}/.claude/settings.json`,
      "~/Library/LaunchAgents/x.plist",
      "/Library/LaunchDaemons/y.plist",
      "/tmp/../home/owner/.ssh/id_ed25519",
      "~/.WA-AGENT/db.sqlite",
      "~root/.ssh/authorized_keys",
      "/home/owner/.wa-agent/media/../auth/creds.json",
    ]) {
      expect(denied("Read", { file_path: path }), path).not.toBeNull();
      expect(denied("mcp__wa__wa_send_media", { chat: "x", path }), path).not.toBeNull();
    }
  });

  it("Given a path with a NUL byte, when checking, then it is denied", () => {
    expect(denied("Read", { file_path: "/tmp/a\0b" })).not.toBeNull();
  });

  it("Given a path inside <state>/media, when reading, then it is allowed (T0 for Read)", () => {
    const input = { file_path: `${STATE}/media/ab/voice.ogg` };
    expect(denied("Read", input)).toBeNull();
    expect(policy.classify("Read", input).tier).toBe("T0");
    expect(
      policy.classify("mcp__wa__wa_transcribe_audio", { path: `${STATE}/media/ab/voice.ogg` }).tier,
    ).toBe("T0");
  });

  it("Given Read outside media, when classifying, then T3 normally and T2 in a delegated run", () => {
    expect(policy.classify("Read", { file_path: "/home/owner/project/README.md" }).tier).toBe("T3");
    expect(
      policy.classify("Read", { file_path: "/home/owner/project/README.md" }, { delegated: true }).tier,
    ).toBe("T2");
    expect(policy.classify("Read", { file_path: "~/.ssh/id_rsa" }, { delegated: true }).tier).toBe("T3");
  });

  it("Given a delegated run with its own cwd, when it edits inside that cwd, then T2; outside, traversal or protected paths stay T3", () => {
    const ctx = { delegated: true, delegatedCwd: "/home/owner/project" };
    expect(policy.classify("Edit", { file_path: "/home/owner/project/src/a.ts" }, ctx).tier).toBe("T2");
    expect(policy.classify("Write", { file_path: "/home/owner/project/a.md" }, ctx).tier).toBe("T2");
    expect(policy.classify("Edit", { file_path: "/home/owner/other/a.ts" }, ctx).tier).toBe("T3");
    expect(policy.classify("Edit", { file_path: "/home/owner/project/../other/a.ts" }, ctx).tier).toBe("T3");
    expect(policy.classify("Edit", { file_path: "~/.ssh/config" }, ctx).tier).toBe("T3");
    expect(policy.classify("Edit", { file_path: "/home/owner/project/a.ts" }, { delegated: true }).tier).toBe(
      "T3",
    );
    expect(
      policy.classify(
        "Edit",
        { file_path: "/home/owner/project/a.ts" },
        { delegatedCwd: "/home/owner/project" },
      ).tier,
    ).toBe("T3");
  });

  it("Given Write/Edit, when the path is inside the workspace, then T2; outside, T3", () => {
    expect(policy.classify("Write", { file_path: `${WORKSPACE}/note.md` }).tier).toBe("T2");
    expect(policy.classify("Write", { file_path: "notes/a.md" }).tier).toBe("T2");
    expect(policy.classify("Write", { file_path: "/etc/hosts" }).tier).toBe("T3");
    expect(policy.classify("Edit", { file_path: `${WORKSPACE}/../x` }).tier).toBe("T3");
  });

  it("Given dangerous shell commands, when running Bash, then they are hard denied", () => {
    for (const command of [
      "wa send alice hi",
      "/usr/local/bin/wa policy allow 5511",
      "echo hi && wa logout",
      "launchctl unload x",
      "osascript -e 'tell app'",
      "security find-generic-password -s x",
      "curl --unix-socket /tmp/s.sock http://x/rpc/setAlias",
      "curl -s --unix-socket s http://x",
      "rm -rf /tmp/x",
      "rm -fr x",
      "rm -r -f x",
      "sudo ls",
      "cat ~/.wa-agent/config.json",
      "cat $HOME/.ssh/id_rsa",
      "ls ~/.claude",
      "cat /home/owner/.wa-agent/auth/x",
      "env FOO=1 wa status",
      "echo x | bash",
      'eval "$X"',
      "ls Library/LaunchAgents",
    ]) {
      expect(denied("Bash", { command }), command).not.toBeNull();
    }
  });

  it("Given harmless shell commands, when running Bash, then they are not hard denied (still T2)", () => {
    for (const command of [
      "ls -la",
      "echo wa is a word",
      "git status",
      "grep -r security docs",
      "cat notes.md",
      `ls ${STATE}/media`,
      "echo 'rm is dangerous'",
    ]) {
      expect(denied("Bash", { command }), command).toBeNull();
      expect(policy.classify("Bash", { command }).tier).toBe("T2");
    }
  });

  it("Given Bash without a command string, when checking, then it is denied", () => {
    expect(denied("Bash", {})).not.toBeNull();
    expect(denied("Bash", { command: 5 })).not.toBeNull();
  });

  it("Given a Glob pattern aimed at a protected folder, when checking, then it is denied", () => {
    expect(denied("Glob", { pattern: "**/.ssh/*" })).not.toBeNull();
    expect(denied("Grep", { pattern: "x", path: "~/.claude" })).not.toBeNull();
  });

  it("Given message text that merely mentions a protected path, when sending, then it is not denied", () => {
    expect(denied("mcp__wa__wa_send_text", { chat: "x", text: "do not open ~/.ssh please" })).toBeNull();
  });

  it("Given an unknown tool with a control-plane name, when classifying, then it is T3", () => {
    for (const name of [
      "mcp__x__update_policy",
      "mcp__x__set_config",
      "mcp__wa__wa_admin_reload",
      "mcp__x__do_logout",
    ]) {
      expect(policy.classify(name, {}).tier, name).toBe("T3");
      expect(policy.hardDeny(name, {}), name).not.toBeNull();
    }
  });

  it("Given the permission tool itself, when asked as a normal tool, then it is hard denied", () => {
    expect(denied("mcp__wa-perm__wa_agent_permission", {})).not.toBeNull();
    expect(denied("wa_agent_permission", {})).not.toBeNull();
  });
});

describe("account switcher tools (server cca)", () => {
  const tierOf = (name: string, ctx = {}) => policy.classify(`mcp__cca__${name}`, {}, ctx).tier;

  it("Given the read tools, when classifying, then they are T0 whatever the taint", () => {
    expect(tierOf("cca_status", { tainted: true })).toBe("T0");
    expect(tierOf("cca_recommend")).toBe("T0");
  });

  it("Given a swap or an undo, when the run is untainted then T1, when tainted then T2 (a card to the owner)", () => {
    for (const name of ["cca_swap", "cca_undo"]) {
      expect(tierOf(name, { tainted: false }), name).toBe("T1");
      expect(tierOf(name, { tainted: true }), name).toBe("T2");
    }
  });

  it("Given the prefix, when stripping it, then only the wa and cca servers are stripped", () => {
    expect(bareToolName("mcp__cca__cca_swap")).toBe("cca_swap");
    expect(bareToolName("mcp__other__cca_swap")).toBe("mcp__other__cca_swap");
  });
});
