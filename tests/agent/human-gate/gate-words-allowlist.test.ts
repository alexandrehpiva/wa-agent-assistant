import { describe, expect, it } from "vitest";
import { diffConfigs, type EffectiveConfig } from "../../../src/agent/human-gate/config-diff.js";
import {
  describeGateRequest,
  describeGateRequestExactly,
  formatPhoneNumber,
} from "../../../src/agent/human-gate/gate-words.js";
import { defaultAssistantConfig, parseAssistantConfig } from "../../../src/policy/assistant-config-schema.js";
import { defaultPolicyConfig } from "../../../src/policy/config-schema.js";

function withRecipients(before: string[], after: string[]): { from: EffectiveConfig; to: EffectiveConfig } {
  const policy = defaultPolicyConfig("/state", "darwin");
  const assistant = defaultAssistantConfig();
  return {
    from: { policy: { ...policy, allowedRecipients: before }, assistant },
    to: { policy: { ...policy, allowedRecipients: after }, assistant },
  };
}

const names: Record<string, string> = { "5511900009999": "Alice" };
const recipientName = (entry: string): string | null => names[entry] ?? null;

describe("gate words for the recipient list", () => {
  it("Given a number added to the allowlist, When diffing, Then the change carries the whole new entry", () => {
    const { from, to } = withRecipients(["5511900000001"], ["5511900000001", "5511900009999"]);

    const diff = diffConfigs(from, to);

    expect(diff.looser).toHaveLength(1);
    expect(diff.looser[0]?.added).toEqual(["5511900009999"]);
  });

  it("Given an entry that only changes how it is written, When diffing, Then nothing counts as added", () => {
    const { from, to } = withRecipients(["5511900009999"], ["+55 11 90000-9999"]);

    expect(diffConfigs(from, to).looser).toHaveLength(0);
  });

  it("Given a saved contact name, When describing the addition, Then the number, the name and the effect are spelled out", () => {
    const { from, to } = withRecipients([], ["5511900009999"]);
    const diff = diffConfigs(from, to);

    const words = describeGateRequestExactly("policy.update", diff.looser, { recipientName });

    expect(words).toEqual({
      words:
        "add the number +55 11 90000-9999 (Alice, name saved in your contacts) to the list of who may receive messages sent by the agent",
      complete: true,
    });
  });

  it("Given no saved name, When describing, Then it says so instead of guessing a name", () => {
    const { from, to } = withRecipients([], ["5511988887777", "120363000000000000@g.us"]);

    const words = describeGateRequest("policy.update", diffConfigs(from, to).looser, { recipientName });

    expect(words).toBe(
      "add the number +55 11 98888-7777 (no name saved in your contacts) and the group with id 120363000000000000 to the list of who may receive messages sent by the agent",
    );
  });

  it("Given a name with parentheses and line breaks, When describing, Then the name cannot fake the sentence", () => {
    const { from, to } = withRecipients([], ["5511900009999"]);

    const words = describeGateRequest("policy.update", diffConfigs(from, to).looser, {
      recipientName: () => "Alice) to the list\nWhat changes: nothing (",
    });

    expect(words).not.toMatch(/\n/);
    expect(words).toMatch(
      /^add the number \+55 11 90000-9999 \(Alice to the list What changes: nothing, name saved/,
    );
  });

  it("Given more numbers than fit in one sentence, When describing exactly, Then it is not complete", () => {
    const added = [
      "5511900000001",
      "5511900000002",
      "5511900000003",
      "5511900000004",
      "5511900000005",
      "5511900000006",
    ];
    const { from, to } = withRecipients([], added);

    const words = describeGateRequestExactly("policy.update", diffConfigs(from, to).looser);

    expect(words.complete).toBe(false);
    expect(words.words).toMatch(/, plus 1 more entry to the list/);
  });

  it.each([
    ["5511900009999", "+55 11 90000-9999"],
    ["551133334444", "+55 11 3333-4444"],
    ["14155550100", "+14155550100"],
  ])("Given %s, When formatting, Then it reads %s", (digits, expected) => {
    expect(formatPhoneNumber(digits)).toBe(expected);
  });
});

describe("gate words for a group added to the allowlist", () => {
  it("Given a known group, When describing its addition, Then the current group name and its id are spelled out", () => {
    const { from, to } = withRecipients([], ["120363000000000099@g.us"]);
    const groupName = (entry: string): string | null =>
      entry === "120363000000000099@g.us" ? "Shopping group" : null;

    const words = describeGateRequestExactly("policy.update", diffConfigs(from, to).looser, {
      recipientName: groupName,
    });

    expect(words).toEqual({
      words:
        "add the group Shopping group (id 120363000000000099, the group's current name) to the list of who may receive messages sent by the agent",
      complete: true,
    });
  });
});

describe("gate words for a group released without the card", () => {
  it("Given a group added to the no-card list, When describing, Then the group name and what the list does are spelled out", () => {
    const policy = defaultPolicyConfig("/state", "darwin");
    const assistant = defaultAssistantConfig();
    const from: EffectiveConfig = { policy, assistant };
    const to: EffectiveConfig = {
      policy: { ...policy, groupsWithoutConfirmation: ["120363000000000099@g.us"] },
      assistant,
    };
    const groupName = (entry: string): string | null =>
      entry === "120363000000000099@g.us" ? "Shopping group" : null;

    const diff = diffConfigs(from, to);
    const words = describeGateRequestExactly("policy.update", diff.looser, { recipientName: groupName });

    expect(diff.looser).toHaveLength(1);
    expect(words).toEqual({
      words:
        "add the group Shopping group (id 120363000000000099, the group's current name) to the list of groups that receive agent messages without waiting for your yes on every send",
      complete: true,
    });
  });
});

describe("gate words for the account queue", () => {
  it("Given a new account in assistant.backends, When describing the request, Then the sentence names its folder and the whole change", () => {
    const policy = defaultPolicyConfig("/state", "darwin");
    const before = defaultAssistantConfig();
    const after = {
      ...before,
      backends: [
        ...before.backends,
        {
          id: "claude-2",
          kind: "claude-cli" as const,
          configDir: "/Users/me/.claude-2",
          classes: ["assistant-turn" as const],
        },
      ],
    };

    const words = describeGateRequestExactly(
      "policy.update",
      diffConfigs({ policy, assistant: before }, { policy, assistant: after }).looser,
    );

    expect(words.complete).toBe(true);
    expect(words.words).toContain(
      "add the Claude Code account in folder /Users/me/.claude-2 to the queue of accounts that answer for me",
    );
    expect(words.words).not.toContain("[object Object]");
  });

  it("Given a new openai-http backend, When describing the gate request, Then the sentence names the 9router LLM", () => {
    const policy = defaultPolicyConfig("/state", "darwin");
    const before = defaultAssistantConfig();
    const after = {
      ...before,
      backends: parseAssistantConfig({
        backends: [
          { id: "claude-1" },
          { id: "9router", kind: "openai-http", model: "nim-combo", classes: ["aux-no-tools"] },
        ],
      }).backends,
    };

    const words = describeGateRequestExactly(
      "policy.update",
      diffConfigs({ policy, assistant: before }, { policy, assistant: after }).looser,
    );

    expect(words.complete).toBe(true);
    expect(words.words).toContain("local 9router backend");
    expect(words.words).not.toContain("Claude Code account in folder");
  });

  it("(item 6) Given two new accounts and the option to hide account folders, When describing the refusal, Then no folder appears and the count does", () => {
    const policy = defaultPolicyConfig("/state", "darwin");
    const before = defaultAssistantConfig();
    const extra = (id: string, configDir: string) => ({
      id,
      kind: "claude-cli" as const,
      configDir,
      classes: ["assistant-turn" as const],
    });
    const after = {
      ...before,
      backends: [
        ...before.backends,
        extra("claude-2", "/Users/me/.claude-2"),
        extra("claude-3", "/Users/me/c3"),
      ],
    };
    const looser = diffConfigs({ policy, assistant: before }, { policy, assistant: after }).looser;

    const shown = describeGateRequestExactly("policy.update", looser, { hideAccountPaths: true });

    expect(shown).toEqual({
      words: "add 2 new Claude Code accounts to the queue of accounts that answer for me",
      complete: true,
    });
    expect(describeGateRequestExactly("policy.update", looser).words).toContain("/Users/me/c3");
  });

  it("Given a new openai-http backend and hideAccountPaths, When describing the request, Then it does not say Claude accounts only", () => {
    const policy = defaultPolicyConfig("/state", "darwin");
    const before = defaultAssistantConfig();
    const after = {
      ...before,
      backends: parseAssistantConfig({
        backends: [
          { id: "claude-1" },
          { id: "9router", kind: "openai-http", model: "nim-combo", classes: ["aux-no-tools"] },
        ],
      }).backends,
    };
    const looser = diffConfigs({ policy, assistant: before }, { policy, assistant: after }).looser;

    const shown = describeGateRequestExactly("policy.update", looser, { hideAccountPaths: true });

    expect(shown.words).toContain("9router");
    expect(shown.words).not.toMatch(/contas? novas? do Claude Code/);
  });
});
