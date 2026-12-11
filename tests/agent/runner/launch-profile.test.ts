import { describe, expect, it } from "vitest";
import {
  ASSISTANT_DENY_RULES,
  buildAssistantProfile,
  buildChildEnv,
  buildDelegatedProfile,
  buildMcpConfig,
  ENV_ALLOWLIST,
  PERMISSION_TOOL,
  permissionRulePath,
  profileGrantsBrowser,
  scrubEnv,
  validateArgv,
  withAccountConfigDir,
  withExtraAllowedTools,
} from "../../../src/agent/runner/launch-profile.js";

import {
  BROWSER_ALLOWED_TOOLS,
  BROWSER_DENIED_TOOLS,
  browserSystemPrompt,
} from "../../../src/core/browser-tools.js";

const HOME = "/home/owner";
const STATE = "/home/owner/.wa-agent";
const WORKSPACE = `${STATE}/assistant/workspace`;
const PARENT_ENV = {
  HOME,
  PATH: "/usr/bin:/bin",
  LANG: "en_US.UTF-8",
  ANTHROPIC_API_KEY: "sk-test-not-real",
  CLAUDE_CODE_OAUTH_TOKEN: "tok-not-real",
  CLAUDE_CONFIG_DIR: "/elsewhere",
  AWS_SECRET_ACCESS_KEY: "aws-not-real",
  GH_TOKEN: "gh-not-real",
  SOME_OTHER: "x",
};

function assistant(over: Partial<Parameters<typeof buildAssistantProfile>[0]> = {}) {
  return buildAssistantProfile({
    home: HOME,
    stateDir: STATE,
    workspaceDir: WORKSPACE,
    parentEnv: PARENT_ENV,
    model: "sonnet",
    effort: "medium",
    allowedTools: ["mcp__wa__wa_chats_list", "mcp__wa__wa_messages_read"],
    ...over,
  });
}

describe("buildAssistantProfile", () => {
  it("given the default assistant options, when building, then the argv is exactly the isolated launch (snapshot)", () => {
    expect(assistant().argv).toMatchInlineSnapshot(`
      [
        "--setting-sources",
        "",
        "--strict-mcp-config",
        "--disable-slash-commands",
        "--model",
        "sonnet",
        "--effort",
        "medium",
        "--tools",
        "",
        "--permission-mode",
        "auto",
        "--permission-prompt-tool",
        "mcp__wa-perm__wa_agent_permission",
        "--allowedTools",
        "mcp__wa__wa_chats_list,mcp__wa__wa_messages_read",
        "--disallowedTools",
        "mcp__wa-perm__wa_agent_permission",
      ]
    `);
  });

  it("given the assistant profile, when inspecting it, then isolation flags are present and no bypass exists", () => {
    const { argv, kind } = assistant();
    expect(kind).toBe("assistant");
    const i = argv.indexOf("--setting-sources");
    expect(argv[i + 1]).toBe("");
    expect(argv).toContain("--strict-mcp-config");
    expect(argv).toContain("--disable-slash-commands");
    const text = JSON.stringify(argv);
    expect(text).not.toContain("bypassPermissions");
    expect(text).not.toContain("acceptEdits");
    expect(text).not.toContain("--dangerously-skip-permissions");
    expect(text).not.toContain("--allow-dangerously-skip-permissions");
    expect(text).not.toContain("dontAsk");
    expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("auto");
    expect(validateArgv(argv, "assistant")).toBeNull();
  });

  it("given the assistant profile, when reading settings, then every deny rule from the design is present", () => {
    const deny = (assistant().settings.permissions as { deny: string[] }).deny;
    for (const rule of ASSISTANT_DENY_RULES) expect(deny).toContain(rule);
    for (const must of [
      "Bash(wa *)",
      "Read(~/.wa-agent/**)",
      "Edit(~/.claude/**)",
      "Edit(**/CLAUDE.md)",
      "Edit(**/.mcp.json)",
      "WebFetch",
      "WebSearch",
    ]) {
      expect(deny).toContain(must);
    }
  });

  it("given the sandbox settings, when reading them, then they are enforced, fail closed and confined (snapshot)", () => {
    expect(assistant().settings.sandbox).toMatchInlineSnapshot(`
      {
        "allowUnsandboxedCommands": false,
        "enabled": true,
        "failIfUnavailable": true,
        "filesystem": {
          "allowWrite": [
            "/home/owner/.wa-agent/assistant/workspace",
          ],
          "denyRead": [
            "/home/owner/.wa-agent",
            "/home/owner/.ssh",
            "/home/owner/.aws",
            "/home/owner/.config/gh",
            "/home/owner/Library/Keychains",
            "/home/owner/.claude",
            "/home/owner/.claude.json",
            "/home/owner/.gnupg",
            "/home/owner/.netrc",
            "/home/owner/.npmrc",
            "/home/owner/.docker",
            "/home/owner/.kube",
            "/home/owner/Library/Application Support/Google/Chrome",
            "/home/owner/Library/Application Support/BraveSoftware",
            "/home/owner/Library/Application Support/Firefox",
            "/home/owner/Library/Application Support/Microsoft Edge",
            "/home/owner/Library/Application Support/Arc",
            "/home/owner/Library/Safari",
            "/home/owner/Library/Cookies",
          ],
          "denyWrite": [
            "/home/owner/.wa-agent",
            "/home/owner/Library/LaunchAgents",
            "/home/owner/.claude",
          ],
        },
        "network": {
          "allowedDomains": [],
        },
      }
    `);
    expect(assistant().settings.disableAllHooks).toBe(true);
    // Daemon runs neither receive nor send messages between sessions.
    expect(assistant().settings.crossSessionInbound).toBe("refuse");
    const deny = (assistant().settings.permissions as { deny: string[] }).deny;
    expect(deny).toEqual(expect.arrayContaining(["SendMessage", "ListAgents"]));
  });

  it("given a state dir outside the default, when building, then it is denied with the double-slash rule form and in the sandbox", () => {
    const profile = assistant({ stateDir: "/data/wa" });
    const deny = (profile.settings.permissions as { deny: string[] }).deny;
    expect(permissionRulePath("/data/wa")).toBe("//data/wa");
    expect(deny).toContain("Read(//data/wa/**)");
    expect(deny).toContain("Edit(//data/wa/**)");
    const sandbox = profile.settings.sandbox as { filesystem: { denyRead: string[]; denyWrite: string[] } };
    expect(sandbox.filesystem.denyRead).toContain("/data/wa");
    expect(sandbox.filesystem.denyWrite).toContain("/data/wa");
  });

  it("given allowBash and builtin tools, when building, then --tools lists them without duplicates", () => {
    const argv = assistant({ allowBash: true, builtinTools: ["Read", "Bash"] }).argv;
    expect(argv[argv.indexOf("--tools") + 1]).toBe("Read,Bash");
  });

  it("given hidePermissionTool false, when building, then --disallowedTools is omitted", () => {
    expect(assistant({ hidePermissionTool: false }).argv).not.toContain("--disallowedTools");
  });

  it("given a fallback model and an appended prompt, when building, then they are passed", () => {
    const argv = assistant({ fallbackModel: "haiku", appendSystemPrompt: "be brief" }).argv;
    expect(argv).toEqual(
      expect.arrayContaining(["--fallback-model", "haiku", "--append-system-prompt", "be brief"]),
    );
  });
});

describe("buildDelegatedProfile", () => {
  const base = {
    home: HOME,
    stateDir: STATE,
    parentEnv: PARENT_ENV,
    model: "sonnet",
    sessionCwd: "/work/repo",
  };

  it("given readonly mode, when building, then dontAsk with only Read, Glob and Grep (snapshot)", () => {
    const profile = buildDelegatedProfile({ ...base, mode: "readonly" });
    expect(profile.kind).toBe("delegated");
    expect(profile.argv).toMatchInlineSnapshot(`
      [
        "--setting-sources",
        "",
        "--strict-mcp-config",
        "--disable-slash-commands",
        "--model",
        "sonnet",
        "--tools",
        "Read,Glob,Grep",
        "--permission-mode",
        "dontAsk",
        "--allowedTools",
        "Read(//work/repo/**),Glob(//work/repo/**),Grep(//work/repo/**)",
      ]
    `);
    expect(validateArgv(profile.argv, "delegated")).toBeNull();
    expect(validateArgv(profile.argv, "assistant")).toMatch(/dontAsk/);
  });

  it("given auto mode, when building, then WebFetch and WebSearch are pre-allowed and not denied (deny wins over allow)", () => {
    const profile = buildDelegatedProfile({ ...base, mode: "auto" });
    const deny = (profile.settings.permissions as { deny: string[] }).deny;
    expect(deny).not.toContain("WebFetch");
    expect(deny).not.toContain("WebSearch");
    expect(profile.argv.join(" ")).toContain("WebSearch,WebFetch");
  });
  it("given an auto session without bypass, when building, then the owner's dotfiles, keys, config and git hooks are denied to edits and to the sandbox", () => {
    const profile = buildDelegatedProfile({ ...base, mode: "auto" });
    const deny = (profile.settings.permissions as { deny: string[] }).deny;
    for (const rule of [
      "Edit(~/.ssh/**)",
      "Edit(~/.zshrc)",
      "Edit(~/.zprofile)",
      "Edit(~/.bashrc)",
      "Edit(~/.config/**)",
      "Edit(**/.git/hooks/**)",
      "Edit(~/Library/LaunchAgents/**)",
    ])
      expect(deny).toContain(rule);
    const denyWrite = (profile.settings.sandbox as { filesystem: { denyWrite: string[] } }).filesystem
      .denyWrite;
    for (const path of [
      `${HOME}/.ssh`,
      `${HOME}/.zshrc`,
      `${HOME}/.zprofile`,
      `${HOME}/.bashrc`,
      `${HOME}/.config`,
      "/work/repo/.git/hooks",
      `${HOME}/Library/LaunchAgents`,
    ])
      expect(denyWrite).toContain(path);
  });
  it("given an auto session under bypass, when building, then only the daemon's own protections remain (no dotfile rules)", () => {
    const profile = buildDelegatedProfile({ ...base, mode: "auto", launchMode: "bypass" });
    const deny = (profile.settings.permissions as { deny: string[] }).deny;
    expect(deny).not.toContain("Edit(~/.zshrc)");
    expect(deny).not.toContain("Edit(**/.git/hooks/**)");
    for (const rule of [
      "Edit(~/.wa-agent/**)",
      "Edit(~/Library/LaunchAgents/**)",
      "Edit(**/.mcp.json)",
      "Edit(**/CLAUDE.md)",
    ])
      expect(deny).toContain(rule);
    const denyWrite = (profile.settings.sandbox as { filesystem: { denyWrite: string[] } }).filesystem
      .denyWrite;
    expect(denyWrite).not.toContain(`${HOME}/.zshrc`);
    expect(denyWrite).toContain(`${HOME}/.wa-agent`);
  });
  it("given an auto session with launchMode bypass, when building, then the argv has the bypass flag, the web tools and the full tool list", () => {
    const profile = buildDelegatedProfile({ ...base, mode: "auto", launchMode: "bypass" });
    const argv = profile.argv;
    expect(profile.launchMode).toBe("bypass");
    expect(argv).toContain("--dangerously-skip-permissions");
    expect(argv).not.toContain("--permission-mode");
    expect(argv).not.toContain("--permission-prompt-tool");
    const tools = argv[argv.indexOf("--tools") + 1] ?? "";
    for (const tool of ["Edit", "Write", "Bash", "WebFetch", "WebSearch"])
      expect(tools.split(",")).toContain(tool);
    expect(argv[argv.indexOf("--allowedTools") + 1]).toContain("WebSearch,WebFetch");
    const deny = (profile.settings.permissions as { deny: string[] }).deny;
    expect(deny).not.toContain("WebFetch");
    expect(deny).not.toContain("WebSearch");
  });
  it("given readonly or approve-each mode, when building, then the web tools stay denied", () => {
    for (const mode of ["readonly", "approve-each"] as const) {
      const deny = (buildDelegatedProfile({ ...base, mode }).settings.permissions as { deny: string[] }).deny;
      expect(deny).toContain("WebFetch");
      expect(deny).toContain("WebSearch");
    }
  });
  it("given the assistant's own profile, when building, then the web tools stay denied", () => {
    const deny = (assistant().settings.permissions as { deny: string[] }).deny;
    expect(deny).toContain("WebFetch");
  });

  it("given approve-each mode, when building, then the permission tool is used and the sandbox writes only the session cwd", () => {
    const profile = buildDelegatedProfile({ ...base, mode: "approve-each" });
    expect(profile.argv).toEqual(expect.arrayContaining(["--permission-prompt-tool", PERMISSION_TOOL]));
    expect(profile.argv[profile.argv.indexOf("--permission-mode") + 1]).toBe("auto");
    expect(profile.argv).not.toContain("--dangerously-skip-permissions");
    expect(profile.launchMode).toBe("auto");
    const sandbox = profile.settings.sandbox as { filesystem: { allowWrite: string[] } };
    expect(sandbox.filesystem.allowWrite).toEqual(["/work/repo"]);
    expect(validateArgv(profile.argv, "delegated")).toBeNull();
  });

  it("given launchMode bypass in write mode, when building, then only the bypass flag is added and the tool scope stays", () => {
    const profile = buildDelegatedProfile({ ...base, mode: "approve-each", launchMode: "bypass" });
    expect(profile.launchMode).toBe("bypass");
    expect(profile.argv).toContain("--dangerously-skip-permissions");
    expect(profile.argv).toContain("--tools");
    expect(profile.argv).not.toContain("--permission-mode");
    expect(profile.argv).not.toContain("--permission-prompt-tool");
    expect(JSON.stringify(profile.argv)).not.toContain("--allow-dangerously-skip-permissions");
    expect(JSON.stringify(profile.argv)).not.toContain("bypassPermissions");
    expect(validateArgv(profile.argv, "delegated")).toBeNull();
    // The assistant conversation and the wake-up run refuse any bypass.
    expect(validateArgv(profile.argv, "assistant")).toMatch(/forbidden/);
  });

  it("given launchMode bypass in readonly mode, when building, then readonly keeps its read-only tools and no bypass flag", () => {
    const profile = buildDelegatedProfile({ ...base, mode: "readonly", launchMode: "bypass" });
    expect(profile.argv).not.toContain("--dangerously-skip-permissions");
    expect(profile.launchMode).toBe("auto");
  });
});

describe("assistant permission mode", () => {
  it("given permissionMode default, when building, then no permission-mode flag is added", () => {
    expect(assistant({ permissionMode: "default" }).argv).not.toContain("--permission-mode");
  });

  it("given any other mode (bypass, acceptEdits, dontAsk), when building, then the builder refuses", () => {
    for (const mode of ["bypass", "bypassPermissions", "acceptEdits", "dontAsk"]) {
      expect(() => assistant({ permissionMode: mode as never })).toThrow(/never runs in bypass/);
    }
  });

  it("given an ephemeral wake or revival run, when building, then sessions are not persisted", () => {
    expect(assistant({ ephemeral: true }).argv).toContain("--no-session-persistence");
    expect(assistant().argv).not.toContain("--no-session-persistence");
  });

  it("given every deny rule, when reading them, then file writes are denied with Edit rules and no Write rule remains", () => {
    expect(ASSISTANT_DENY_RULES.filter((rule) => rule.startsWith("Write("))).toEqual([]);
  });
});

describe("sensitive paths", () => {
  const SENSITIVE = [
    "~/.gnupg/**",
    "~/.netrc",
    "~/.npmrc",
    "~/.docker/**",
    "~/.kube/**",
    "~/.config/**",
    "~/Library/Application Support/**",
    "~/.claude.json",
    "~/.zsh_history",
    "~/.bash_history",
    "**/.env",
    "**/.env.*",
  ];
  const denyOf = (p: { settings: Record<string, unknown> }) =>
    (p.settings.permissions as { deny: string[] }).deny;

  it("given the assistant and the delegated profiles, when reading the deny list, then every sensitive path is denied to Read", () => {
    const profiles = [
      assistant(),
      buildDelegatedProfile({
        home: HOME,
        stateDir: STATE,
        parentEnv: PARENT_ENV,
        model: "sonnet",
        sessionCwd: "/work/repo",
        mode: "readonly",
      }),
    ];
    for (const profile of profiles) {
      for (const glob of SENSITIVE) expect(denyOf(profile)).toContain(`Read(${glob})`);
    }
  });

  it("given the sandbox, when reading denyRead, then Claude config, keys, cloud tools and browser data are covered", () => {
    const sandbox = assistant().settings.sandbox as { filesystem: { denyRead: string[] } };
    for (const dir of [".claude", ".claude.json", ".gnupg", ".netrc", ".docker", ".kube"]) {
      expect(sandbox.filesystem.denyRead).toContain(`${HOME}/${dir}`);
    }
    expect(sandbox.filesystem.denyRead).toContain(`${HOME}/Library/Application Support/Google/Chrome`);
    expect(sandbox.filesystem.denyRead).toContain(`${HOME}/Library/Safari`);
  });

  it("given a delegated profile in either mode, when reading allowedTools, then reads are scoped to the session cwd", () => {
    for (const mode of ["readonly", "approve-each"] as const) {
      const profile = buildDelegatedProfile({
        home: HOME,
        stateDir: STATE,
        parentEnv: PARENT_ENV,
        model: "sonnet",
        sessionCwd: "/work/repo",
        mode,
      });
      const allowed = profile.argv[profile.argv.indexOf("--allowedTools") + 1];
      expect(allowed).toBe("Read(//work/repo/**),Glob(//work/repo/**),Grep(//work/repo/**)");
      expect(allowed).not.toMatch(/(^|,)(Read|Glob|Grep)(,|$)/);
    }
  });
});

describe("buildMcpConfig", () => {
  const wa = { command: "/bin/wa-mcp", args: ["--profile", "assistant"], env: { WA_AGENT_RUN_TOKEN: "t" } };
  const permission = { command: "/bin/wa-mcp", args: ["--profile", "perm"], env: {} };

  it("given an assistant run, when building, then exactly the wa and wa-perm servers exist", () => {
    expect(Object.keys(buildMcpConfig("assistant", { wa, permission }).mcpServers)).toEqual([
      "wa",
      "wa-perm",
    ]);
  });

  it("given the account switcher, when building, then only the assistant gets the cca server, after the others", () => {
    const cca = { command: "/bin/cca", args: ["mcp"], env: {} };
    expect(Object.keys(buildMcpConfig("assistant", { wa, permission, cca }).mcpServers)).toEqual([
      "wa",
      "cca",
      "wa-perm",
    ]);
    expect(buildMcpConfig("delegated", { cca }).mcpServers).toEqual({});
    expect(buildMcpConfig("group", { wa, cca }).mcpServers).toEqual({});
  });

  it("given a delegated run, when building, then the wa server is never included", () => {
    expect(Object.keys(buildMcpConfig("delegated", { wa, permission }).mcpServers)).toEqual(["wa-perm"]);
    expect(buildMcpConfig("delegated", { wa }).mcpServers).toEqual({});
  });
});

describe("child environment", () => {
  it("given a parent env with secrets, when building, then only the allowlist survives and the billing key is dropped", () => {
    const env = buildChildEnv(PARENT_ENV, { WA_AGENT_RUN_TOKEN: "run-token" });
    expect(Object.keys(env).sort()).toEqual(["HOME", "LANG", "PATH", "WA_AGENT_RUN_TOKEN"]);
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(ENV_ALLOWLIST).not.toContain("ANTHROPIC_API_KEY");
  });

  it("given extra env with forbidden keys, when building, then they are dropped", () => {
    const env = buildChildEnv(
      {},
      {
        ANTHROPIC_API_KEY: "x",
        CLAUDE_CODE_USE_BEDROCK: "1",
        AWS_PROFILE: "p",
        CURSOR_API_KEY: "secret",
        OK: "1",
      },
      HOME,
    );
    expect(env).toEqual({ HOME, OK: "1" });
  });

  it("given an already built env, when scrubbing, then forbidden keys are removed", () => {
    expect(
      scrubEnv({
        ANTHROPIC_API_KEY: "x",
        CLAUDE_CONFIG_DIR: "/y",
        CURSOR_AUTH_TOKEN: "t",
        PATH: "/bin",
      }),
    ).toEqual({
      PATH: "/bin",
    });
  });
  it("(d) given CLAUDE_CONFIG_DIR already in the env, when the ~/.claude account is chosen, then it is removed and nothing is injected", () => {
    expect(withAccountConfigDir({ CLAUDE_CONFIG_DIR: "/from/extra-env", PATH: "/bin" }, null)).toEqual({
      PATH: "/bin",
    });
  });

  it("(d) given CLAUDE_CONFIG_DIR already in the env, when another account is chosen, then only the account's folder is injected, after the scrub", () => {
    expect(
      withAccountConfigDir(
        { CLAUDE_CONFIG_DIR: "/from/extra-env", ANTHROPIC_API_KEY: "x", PATH: "/bin" },
        "/acc/2",
      ),
    ).toEqual({ PATH: "/bin", CLAUDE_CONFIG_DIR: "/acc/2" });
  });
});

describe("validateArgv", () => {
  const ok = assistant().argv;

  it.each([["--dangerously-skip-permissions"], ["--allow-dangerously-skip-permissions"], ["--bare"]])(
    "given %s in an assistant argv, when validating, then it is refused",
    (flag) => {
      expect(validateArgv([...ok, flag], "assistant")).toMatch(/forbidden/);
    },
  );

  it.each([["--allow-dangerously-skip-permissions"], ["--bare"], ["acceptEdits"]])(
    "given %s in a delegated argv, when validating, then it is refused too",
    (flag) => {
      expect(validateArgv([...ok, flag], "delegated")).toMatch(/forbidden/);
    },
  );

  it("given bypassPermissions as the permission mode, when validating, then it is refused", () => {
    expect(validateArgv([...ok, "--permission-mode", "bypassPermissions"], "delegated")).toMatch(/forbidden/);
  });

  it("given an argv without --setting-sources empty, when validating, then it is refused", () => {
    expect(
      validateArgv(
        ok.filter((a) => a !== "--strict-mcp-config"),
        "assistant",
      ),
    ).toMatch(/strict-mcp/);
    expect(
      validateArgv(
        ["--setting-sources", "project", "--strict-mcp-config", "--disable-slash-commands"],
        "assistant",
      ),
    ).toMatch(/setting-sources/);
  });
});

describe("withExtraAllowedTools", () => {
  it("given a readonly allowlist, when adding the notify tool, then it is appended once without touching the rest", () => {
    const base = ["--model", "sonnet", "--allowedTools", "Read(//a/**),Grep(//a/**)", "--tools", "Read"];
    const out = withExtraAllowedTools(base, ["mcp__wa-notify__wa_agent_notify", "Read(//a/**)"]);
    expect(out[out.indexOf("--allowedTools") + 1]).toBe(
      "Read(//a/**),Grep(//a/**),mcp__wa-notify__wa_agent_notify",
    );
    expect(base[3]).toBe("Read(//a/**),Grep(//a/**)");
  });

  it("given a bypass argv without an allowlist, when adding tools, then the argv is unchanged", () => {
    const base = ["--dangerously-skip-permissions", "--tools", "Read"];
    expect(withExtraAllowedTools(base, ["x"])).toEqual(base);
    expect(withExtraAllowedTools(base, undefined)).toEqual(base);
  });
});

describe("buildMcpConfig with notify", () => {
  it("given a notify spec on a delegated run, when building, then wa-notify is the only server and wa is still absent", () => {
    const notify = { command: "/bin/wa-mcp", args: ["--notify"], env: { WA_NOTIFY_TOKEN: "t" } };
    const wa = { command: "/bin/wa-mcp", args: [], env: {} };
    expect(Object.keys(buildMcpConfig("delegated", { wa, notify }).mcpServers)).toEqual(["wa-notify"]);
  });
});

describe("session browser in the delegated profile", () => {
  const base = {
    home: HOME,
    stateDir: STATE,
    parentEnv: PARENT_ENV,
    model: "sonnet",
    sessionCwd: "/work/repo",
  };
  const allowedOf = (argv: readonly string[]): string[] =>
    (argv[argv.indexOf("--allowedTools") + 1] ?? "").split(",");
  const denyOf = (profile: { settings: Record<string, unknown> }): string[] =>
    (profile.settings.permissions as { deny: string[] }).deny;
  const BROWSER_SERVER_SPEC = {
    command: "/opt/homebrew/bin/npx",
    args: ["-y", "@playwright/mcp@0.0.85"],
    env: { HOME },
  };

  it("given an auto session with the browser, when building, then the listed tools are allowed, the rest of the package is denied and the conduct prompt is appended", () => {
    const profile = buildDelegatedProfile({ ...base, mode: "auto", browser: true });
    const allowed = allowedOf(profile.argv);
    for (const tool of BROWSER_ALLOWED_TOOLS) expect(allowed).toContain(tool);
    for (const tool of BROWSER_DENIED_TOOLS) {
      expect(allowed).not.toContain(tool);
      expect(denyOf(profile)).toContain(tool);
    }
    for (const tool of BROWSER_ALLOWED_TOOLS) expect(denyOf(profile)).not.toContain(tool);
    expect(profile.argv[profile.argv.indexOf("--append-system-prompt") + 1]).toBe(browserSystemPrompt());
    expect(validateArgv(profile.argv, "delegated")).toBeNull();
    expect(profileGrantsBrowser(profile)).toBe(true);
  });

  it("given the exact tool names the owner listed, when building, then they are allowed and the four dangerous ones are not", () => {
    const allowed = allowedOf(buildDelegatedProfile({ ...base, mode: "auto", browser: true }).argv);
    for (const name of [
      "navigate",
      "snapshot",
      "take_screenshot",
      "click",
      "type",
      "tabs",
      "close",
      "wait_for",
      "navigate_back",
    ])
      expect(allowed).toContain(`mcp__playwright__browser_${name}`);
    for (const name of ["evaluate", "run_code_unsafe", "file_upload", "fill_form"]) {
      expect(allowed).not.toContain(`mcp__playwright__browser_${name}`);
      expect(denyOf(buildDelegatedProfile({ ...base, mode: "auto", browser: true }))).toContain(
        `mcp__playwright__browser_${name}`,
      );
    }
  });

  it("given an auto session under bypass with the browser, when building, then the denies and the allowed tools still apply (deny wins over bypass)", () => {
    const profile = buildDelegatedProfile({ ...base, mode: "auto", launchMode: "bypass", browser: true });
    expect(profile.argv).toContain("--dangerously-skip-permissions");
    for (const tool of BROWSER_DENIED_TOOLS) expect(denyOf(profile)).toContain(tool);
    for (const tool of BROWSER_ALLOWED_TOOLS) expect(allowedOf(profile.argv)).toContain(tool);
    expect(profileGrantsBrowser(profile)).toBe(true);
  });

  it("given an auto session without the browser flag, when building, then no browser tool, deny or prompt appears and nothing else changed", () => {
    const profile = buildDelegatedProfile({ ...base, mode: "auto" });
    expect(profile.argv.join(" ")).not.toContain("playwright");
    expect(profile.argv).not.toContain("--append-system-prompt");
    expect(JSON.stringify(profile.settings)).not.toContain("playwright");
    expect(profileGrantsBrowser(profile)).toBe(false);
  });

  it("given readonly or approve-each with the flag set, when building, then the browser is ignored completely", () => {
    for (const mode of ["readonly", "approve-each"] as const) {
      for (const launchMode of ["auto", "bypass"] as const) {
        if (mode === "readonly" && launchMode === "bypass") continue;
        const profile = buildDelegatedProfile({ ...base, mode, launchMode, browser: true });
        expect(profile.argv.join(" ")).not.toContain("playwright");
        expect(profile.argv).not.toContain("--append-system-prompt");
        expect(JSON.stringify(profile.settings)).not.toContain("playwright");
        expect(profileGrantsBrowser(profile)).toBe(false);
      }
    }
  });

  it("given the assistant's own profile, when building, then it never has the browser (not even under a tampered option)", () => {
    const profile = assistant({ allowedTools: ["mcp__wa__wa_chats_list"] });
    expect(profile.argv.join(" ")).not.toContain("playwright");
    expect(profileGrantsBrowser(profile)).toBe(false);
    // An assistant profile with the tools in the allowlist still does not count as granted for the browser.
    expect(
      profileGrantsBrowser({ kind: "assistant", argv: ["--allowedTools", BROWSER_ALLOWED_TOOLS.join(",")] }),
    ).toBe(false);
  });

  it("given the mcp-config builder, when asked for the browser, then only a delegated kind gets the playwright server", () => {
    expect(Object.keys(buildMcpConfig("delegated", { browser: BROWSER_SERVER_SPEC }).mcpServers)).toEqual([
      "playwright",
    ]);
    expect(buildMcpConfig("assistant", { browser: BROWSER_SERVER_SPEC }).mcpServers).toEqual({});
    expect(buildMcpConfig("delegated", {}).mcpServers).toEqual({});
  });
});

describe("account folders of the queue", () => {
  const ACCOUNTS = ["/Users/me/accounts/account 2", "/Volumes/data/claude-3"];
  const delegated = (mode: "readonly" | "approve-each" | "auto", launchMode: "auto" | "bypass" = "auto") =>
    buildDelegatedProfile({
      home: HOME,
      stateDir: STATE,
      parentEnv: PARENT_ENV,
      model: "sonnet",
      sessionCwd: "/work/repo",
      mode,
      launchMode,
      accountDirs: ACCOUNTS,
    });

  it("Given two extra account folders, when building any profile (assistant, delegated in every mode, bypass included), then each folder is denied to read and write in the rules and in the sandbox", () => {
    const profiles = [
      assistant({ accountDirs: ACCOUNTS }),
      delegated("readonly"),
      delegated("approve-each"),
      delegated("approve-each", "bypass"),
      delegated("auto"),
      delegated("auto", "bypass"),
    ];
    for (const profile of profiles) {
      const deny = (profile.settings.permissions as { deny: string[] }).deny;
      const sandbox = profile.settings.sandbox as { filesystem: { denyRead: string[]; denyWrite: string[] } };
      for (const dir of ACCOUNTS) {
        expect(deny).toEqual(expect.arrayContaining([`Read(/${dir}/**)`, `Edit(/${dir}/**)`]));
        expect(sandbox.filesystem.denyRead).toContain(dir);
        expect(sandbox.filesystem.denyWrite).toContain(dir);
      }
    }
  });

  it("Given no extra account folder, when building, then the rules and the sandbox are the same as before", () => {
    expect(assistant({ accountDirs: [] }).settings).toEqual(assistant().settings);
  });
});
