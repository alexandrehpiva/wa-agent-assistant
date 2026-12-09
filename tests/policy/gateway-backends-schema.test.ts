import { describe, expect, it } from "vitest";
import {
  accountOf,
  gatewayCapabilities,
  isAllowedGatewayUrl,
  parseAssistantConfig,
} from "../../src/policy/assistant-config-schema.js";

const problemsOf = (raw: unknown): string => {
  try {
    parseAssistantConfig(raw);
  } catch (error) {
    return (error as Error).message;
  }
  return "";
};

describe("assistant.backends: single-harness providers", () => {
  it("Given a ninerouter entry with only the model, When reading the config, Then it uses the local 9router, the Keychain key and the conservative default", () => {
    const [, nine] = parseAssistantConfig({
      backends: [{ id: "claude-1" }, { id: "nine", kind: "ninerouter", model: "cc/claude-sonnet-5" }],
    }).backends;
    expect(nine).toEqual({
      id: "nine",
      kind: "ninerouter",
      baseUrl: "http://127.0.0.1:20128",
      model: "cc/claude-sonnet-5",
      keyRef: "keychain:9router",
      capabilities: {},
      classes: ["assistant-turn", "aux-no-tools"],
      lastResort: false,
      lastResortWaitMinutes: 15,
    });
    if (nine?.kind !== "ninerouter") throw new Error("unreachable");
    expect(accountOf(nine)).toBe("ninerouter:http://127.0.0.1:20128#cc/claude-sonnet-5");
    expect(gatewayCapabilities(nine)).toMatchObject({
      systemPrompt: "folded",
      images: false,
      reportsCost: false,
    });
  });

  it("Given declared capabilities, When reading, Then they override the default", () => {
    const [, nine] = parseAssistantConfig({
      backends: [
        { id: "claude-1" },
        {
          id: "nine",
          kind: "ninerouter",
          model: "m",
          capabilities: { systemPrompt: "native", images: true },
        },
      ],
    }).backends;
    if (nine?.kind !== "ninerouter") throw new Error("unreachable");
    expect(gatewayCapabilities(nine)).toMatchObject({
      systemPrompt: "native",
      images: true,
      toolUse: "translated",
    });
  });

  it("Given 9router URLs, When validating, Then https is accepted on any host and http only on loopback or the tailnet", () => {
    for (const ok of [
      "https://router.example.com",
      "http://127.0.0.1:20128",
      "http://localhost:20128",
      "http://100.64.0.1:20128",
      "http://100.127.255.254:20128",
      "http://mac-de-casa.tail1234.ts.net:20128",
    ]) {
      expect(isAllowedGatewayUrl(ok)).toBe(true);
    }
    for (const bad of [
      "http://192.168.0.10:20128",
      "http://100.128.0.1:20128",
      "http://100.63.255.255:20128",
      "http://router.example.com",
      "https://user:pass@router.example.com",
      "ftp://127.0.0.1",
      "not a url",
    ]) {
      expect(isAllowedGatewayUrl(bad)).toBe(false);
    }
  });

  it("Given http outside loopback and the tailnet, When reading the config, Then it is refused with the reason", () => {
    expect(
      problemsOf({
        backends: [
          { id: "claude-1" },
          { id: "nine", kind: "ninerouter", baseUrl: "http://192.168.0.10:20128", model: "m" },
        ],
      }),
    ).toContain("http:// only on loopback or the tailnet");
  });

  it("Given a queue with only 9router, When reading, Then it is accepted (no Anthropic account, no dev session)", () => {
    const backends = parseAssistantConfig({
      backends: [{ id: "nine", kind: "ninerouter", model: "m" }],
    }).backends;
    expect(backends).toMatchObject([
      { id: "nine", kind: "ninerouter", model: "m", classes: ["assistant-turn", "aux-no-tools"] },
    ]);
    expect(accountOf(backends[0] as (typeof backends)[number])).toBe("ninerouter:http://127.0.0.1:20128#m");
  });

  it("Given the same server and model twice, When reading, Then it is refused", () => {
    expect(
      problemsOf({
        backends: [
          { id: "claude-1" },
          { id: "a", kind: "ninerouter", model: "m" },
          { id: "b", kind: "ninerouter", model: "m" },
        ],
      }),
    ).toContain("must not repeat the same server and model");
  });

  it("Given a 9router entry with the last-resort role and a Claude account, When reading, Then it is accepted with the default wait of 15 minutes", () => {
    const [, nine] = parseAssistantConfig({
      backends: [{ id: "claude-1" }, { id: "nine", kind: "ninerouter", model: "m", lastResort: true }],
    }).backends;

    expect(nine).toMatchObject({ id: "nine", lastResort: true, lastResortWaitMinutes: 15 });
  });

  it("Given a last-resort 9router that is the only entry serving a class, When reading, Then it is refused", () => {
    expect(
      problemsOf({
        backends: [
          { id: "claude-1", classes: ["assistant-turn"] },
          { id: "nine", kind: "ninerouter", model: "m", lastResort: true },
        ],
      }),
    ).toContain('last-resort backend nine needs another backend that serves "aux-no-tools"');
  });

  it("Given the last-resort role on a Claude account, When reading, Then it is refused (only gateway entries have the role)", () => {
    expect(problemsOf({ backends: [{ id: "claude-1", lastResort: true }] })).not.toBe("");
  });
});
