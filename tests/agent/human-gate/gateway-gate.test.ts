import { describe, expect, it } from "vitest";
import { diffConfigs } from "../../../src/agent/human-gate/config-diff.js";
import { describeGateRequestExactly } from "../../../src/agent/human-gate/gate-words.js";
import { defaultAssistantConfig, parseAssistantConfig } from "../../../src/policy/assistant-config-schema.js";
import { defaultPolicyConfig } from "../../../src/policy/config-schema.js";

const policy = defaultPolicyConfig("/state", "darwin");

function withBackends(backends: unknown[]) {
  return { ...defaultAssistantConfig(), backends: parseAssistantConfig({ backends }).backends };
}

describe("human gate for single-harness providers", () => {
  it("Given a new 9router in the queue, When comparing the configs, Then it is looser and the request spells out server and model", () => {
    const before = defaultAssistantConfig();
    const after = withBackends([
      { id: "claude-1" },
      { id: "nine", kind: "ninerouter", baseUrl: "https://router.example.com", model: "cc/claude-sonnet-5" },
    ]);

    const diff = diffConfigs({ policy, assistant: before }, { policy, assistant: after });

    expect(diff.requiresGate).toBe(true);
    expect(diff.looser).toEqual([
      expect.objectContaining({
        path: "assistant.backends",
        added: ["ninerouter:https://router.example.com#cc/claude-sonnet-5"],
      }),
    ]);
    const words = describeGateRequestExactly("policy.update", diff.looser).words;
    expect(words).toContain("9router");
    expect(words).toContain("cc/claude-sonnet-5");
    expect(words).not.toContain("[object Object]");
  });

  it("Given the model of a 9router changed, When comparing, Then it is looser (another queue entry)", () => {
    const before = withBackends([{ id: "claude-1" }, { id: "nine", kind: "ninerouter", model: "a" }]);
    const after = withBackends([{ id: "claude-1" }, { id: "nine", kind: "ninerouter", model: "b" }]);

    expect(diffConfigs({ policy, assistant: before }, { policy, assistant: after }).requiresGate).toBe(true);
  });

  it.each([["anthropicServerTools"], ["images"]])(
    "Given a 9router that was already in the queue, When the entry turns on %s, Then it is looser (asks for the code)",
    (capability) => {
      const before = withBackends([{ id: "claude-1" }, { id: "nine", kind: "ninerouter", model: "m" }]);
      const after = withBackends([
        { id: "claude-1" },
        { id: "nine", kind: "ninerouter", model: "m", capabilities: { [capability]: true } },
      ]);

      const diff = diffConfigs({ policy, assistant: before }, { policy, assistant: after });

      expect(diff.requiresGate).toBe(true);
      expect(diff.looser.map((entry) => entry.path)).toEqual(["assistant.backends"]);
    },
  );

  it("Given a 9router with images on, When the entry turns it off or changes another capability, Then no code is asked", () => {
    const before = withBackends([
      { id: "claude-1" },
      { id: "nine", kind: "ninerouter", model: "m", capabilities: { images: true } },
    ]);
    const after = withBackends([
      { id: "claude-1" },
      { id: "nine", kind: "ninerouter", model: "m", capabilities: { parallelToolCalls: true } },
    ]);

    expect(diffConfigs({ policy, assistant: before }, { policy, assistant: after }).requiresGate).toBe(false);
  });

  it("Given a last-resort 9router already in the queue, When the entry stops being a last resort, Then it is looser (it would answer before Claude comes back)", () => {
    const before = withBackends([
      { id: "claude-1" },
      { id: "nine", kind: "ninerouter", model: "m", lastResort: true },
    ]);
    const after = withBackends([{ id: "claude-1" }, { id: "nine", kind: "ninerouter", model: "m" }]);

    const diff = diffConfigs({ policy, assistant: before }, { policy, assistant: after });

    expect(diff.requiresGate).toBe(true);
    expect(diff.looser.map((entry) => entry.path)).toEqual(["assistant.backends"]);
  });

  it("Given a 9router already in the queue, When the entry becomes a last resort or its wait changes, Then no code is asked (it only narrows when it runs)", () => {
    const before = withBackends([{ id: "claude-1" }, { id: "nine", kind: "ninerouter", model: "m" }]);
    const after = withBackends([
      { id: "claude-1" },
      { id: "nine", kind: "ninerouter", model: "m", lastResort: true, lastResortWaitMinutes: 30 },
    ]);

    expect(diffConfigs({ policy, assistant: before }, { policy, assistant: after }).requiresGate).toBe(false);
  });
});
