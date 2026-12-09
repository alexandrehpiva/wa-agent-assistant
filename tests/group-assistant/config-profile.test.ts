import { describe, expect, it } from "vitest";
import {
  buildGroupProfile,
  buildMcpConfig,
  GROUP_BUILTIN_TOOLS,
  GROUP_EXTRA_DENY_RULES,
  validateArgv,
} from "../../src/agent/runner/launch-profile.js";
import {
  compareGroups,
  groupAssistantListSchema,
  groupGrants,
  senderAllowed,
} from "../../src/policy/group-assistant-config.js";
import { GROUP, groupConfig, MEMBER, OWNER, STRANGER } from "./helpers.js";

const HOME = "/home/owner";
const STATE = `${HOME}/.wa-agent`;

function profile() {
  return buildGroupProfile({
    home: HOME,
    stateDir: STATE,
    parentEnv: { HOME, PATH: "/usr/bin" },
    model: "sonnet",
    effort: "medium",
  });
}

describe("perfil restrito do grupo", () => {
  it("given the group profile, when built, then only web tools are offered and nothing asks permission", () => {
    const { argv } = profile();
    expect(argv[argv.indexOf("--tools") + 1]).toBe(GROUP_BUILTIN_TOOLS.join(","));
    expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("dontAsk");
    expect(argv).toContain("--no-session-persistence");
    expect(argv).not.toContain("--permission-prompt-tool");
    expect(validateArgv(argv, "group")).toBeNull();
  });

  it("given the group profile, when read, then Bash, Edit, Write, Skill, Agent and the wa servers are denied", () => {
    const deny = JSON.stringify(profile().settings);
    for (const tool of [
      "Bash",
      "Edit",
      "Write",
      "Skill",
      "Agent",
      "mcp__wa",
      "mcp__wa-perm",
      "mcp__wa-notify",
    ])
      expect(GROUP_EXTRA_DENY_RULES).toContain(tool);
    expect(deny).toContain("mcp__wa");
  });

  it("given the group kind, when the MCP config is built, then it has no server at all", () => {
    const spec = { command: "node", args: [], env: {} };
    expect(buildMcpConfig("group", { wa: spec, permission: spec, notify: spec }).mcpServers).toEqual({});
  });

  it("given an argv with a shell tool for the group, when validated, then it is refused", () => {
    const argv = [...profile().argv];
    argv[argv.indexOf("--tools") + 1] = "WebSearch,Bash";
    expect(validateArgv(argv, "group")).toMatch(/web tools/);
  });

  it("given the group argv with a permission tool, when validated, then it is refused", () => {
    expect(validateArgv([...profile().argv, "--permission-prompt-tool", "mcp__x"], "group")).toMatch(
      /no permission tool/,
    );
  });
});

describe("group configuration", () => {
  it("given a minimal group, when parsed, then defaults apply", () => {
    const [group] = groupAssistantListSchema.parse([{ jid: GROUP, name: "G" }]);
    expect(group?.maxRepliesPerHour).toBe(12);
    expect(group?.enabled).toBe(true);
    expect(group?.schedules).toEqual([]);
  });

  it.each([
    [{ jid: "5511@s.whatsapp.net", name: "G" }],
    [{ jid: GROUP, name: "G", contextFiles: ["relative.md"] }],
    [{ jid: GROUP, name: "G", contextFiles: ["/a/../etc/passwd"] }],
    [{ jid: GROUP, name: "G", schedules: ["with space"] }],
    [{ jid: GROUP, name: "G", extra: 1 }],
  ])("given an invalid group %#, when parsed, then it is refused", (input) => {
    expect(groupAssistantListSchema.safeParse([input]).success).toBe(false);
  });

  it("given the sender list, when matching, then the owner list and phone formats compare by digits", () => {
    const g = groupConfig({ allowedSenders: ["+55 11 90000-0002"] });
    expect(senderAllowed(g, MEMBER)).toBe(true);
    expect(senderAllowed(g, STRANGER)).toBe(false);
    expect(senderAllowed(g, null)).toBe(false);
    void OWNER;
  });

  it("given a new group, when compared, then it is looser and the grants list what opens", () => {
    const after = [groupConfig()];
    expect(compareGroups([], after)).toBe("looser");
    expect(groupGrants([], after)[0]?.opened).toBe(true);
  });

  it("given one more sender, when compared, then it is looser; one fewer, tighter; same, same", () => {
    const base = [groupConfig({ allowedSenders: [OWNER] })];
    expect(compareGroups(base, [groupConfig({ allowedSenders: [OWNER, MEMBER] })])).toBe("looser");
    expect(compareGroups([groupConfig({ allowedSenders: [OWNER, MEMBER] })], base)).toBe("tighter");
    expect(compareGroups(base, base)).toBe("same");
  });

  it("given a disabled group turned on, when compared, then it is looser; turned off, tighter", () => {
    const off = [groupConfig({ enabled: false })];
    const on = [groupConfig()];
    expect(compareGroups(off, on)).toBe("looser");
    expect(compareGroups(on, off)).toBe("tighter");
  });

  it("given a higher hourly cap, when compared, then it is looser", () => {
    expect(
      compareGroups([groupConfig({ maxRepliesPerHour: 5 })], [groupConfig({ maxRepliesPerHour: 9 })]),
    ).toBe("looser");
  });

  it("given the browser turned on or a skill added, when compared, then it is looser and the grants say so; the reverse is tighter", () => {
    const base = [groupConfig()];
    const withBrowser = [groupConfig({ browser: true })];
    const withSkill = [groupConfig({ browser: true, skills: ["playwright-cli"] })];
    expect(compareGroups(base, withBrowser)).toBe("looser");
    expect(compareGroups(withBrowser, withSkill)).toBe("looser");
    expect(compareGroups(withSkill, withBrowser)).toBe("tighter");
    expect(compareGroups(withBrowser, base)).toBe("tighter");
    expect(groupGrants(base, withBrowser)[0]?.browser).toBe(true);
    expect(groupGrants(withBrowser, withSkill)[0]?.skills).toEqual(["playwright-cli"]);
  });

  it("given a skill entry that is neither a name nor an absolute path, when parsed, then the config is refused", () => {
    const entry = (skills: string[]) => ({ jid: GROUP, name: "g", allowedSenders: [OWNER], skills });
    expect(groupAssistantListSchema.safeParse([entry(["../x"])]).success).toBe(false);
    expect(groupAssistantListSchema.safeParse([entry(["playwright-cli"])]).success).toBe(true);
  });

  it("given a higher hourly photo cap, when compared, then it is looser; a lower one, tighter", () => {
    expect(
      compareGroups([groupConfig({ maxPhotosPerHour: 5 })], [groupConfig({ maxPhotosPerHour: 9 })]),
    ).toBe("looser");
    expect(
      compareGroups([groupConfig({ maxPhotosPerHour: 9 })], [groupConfig({ maxPhotosPerHour: 5 })]),
    ).toBe("tighter");
  });
});
