/**
 * The browser window with a copy of the cookies only opens with the authenticator code the owner types in
 * their own chat. Synthetic data.
 */
import { describe, expect, it } from "vitest";
import {
  type BrowserSessionAsk,
  createHumanGate,
  type GateAuthenticator,
  type GateDecision,
  type GateOwnerAsk,
} from "../../../src/agent/human-gate/human-gate.js";
import { WaError } from "../../../src/core/types.js";
import { FakeClock } from "../../helpers/fake-clock.js";

type Answer = Awaited<ReturnType<GateAuthenticator["askOwner"]>>;

function setup(answer: Answer, over: { macDialog?: boolean; mode?: "off" | "dialog" } = {}) {
  const asks: GateOwnerAsk[] = [];
  const audits: GateDecision[] = [];
  const gate = createHumanGate({
    authenticator: {
      verifyTerminalCode: async () => "approved",
      askOwner: async (request) => {
        asks.push(request);
        return answer;
      },
    },
    macDialog: () => over.macDialog ?? true,
    clock: new FakeClock(),
    getMode: () => over.mode ?? "dialog",
    audit: (decision) => audits.push(decision),
    maxDialogs: 100,
  });
  return { gate, asks, audits };
}

const ASK: BrowserSessionAsk = {
  groupName: "Product research",
  domains: ["shop-one.example.com", "shop-two.example.com"],
  minutes: 30,
  reason: "calculate shipping for the ZIP code saved in the account",
  browser: "Brave",
};

describe("browser session gate", () => {
  it("given the owner types the code, when a session is requested, then the owner is asked in the chat with domains, minutes and the model's reason", async () => {
    const { gate, asks } = setup("approved");
    await gate.requireBrowserSession(ASK);
    expect(asks).toHaveLength(1);
    const words = asks[0]?.words ?? "";
    expect(words).toContain("shop-one.example.com and shop-two.example.com");
    expect(words).toContain("30 minutes");
    expect(words).toContain("Brave");
    expect(words).toContain("and not to buy, pay or change account data");
    expect(words).toContain("its own text, unverified");
    expect(asks[0]?.requester).toContain("group assistant");
  });

  it("given a group assistant asks for the window, when the decision is audited, then the actor is not the terminal", async () => {
    const { gate, audits } = setup("approved");
    await gate.requireBrowserSession(ASK);
    expect(audits.length).toBeGreaterThan(0);
    expect(audits.every((a) => a.claimedActor === "unknown")).toBe(true);
  });

  it("given the gate mode is off or the Mac popup is on, when a session is requested, then the authenticator code is still required", async () => {
    for (const over of [{ mode: "off" as const }, { macDialog: true }]) {
      const { gate, asks } = setup("approved", over);
      await gate.requireBrowserSession(ASK);
      expect(asks).toHaveLength(1);
    }
  });

  it("given the owner denies, lets it expire or no authenticator exists, when requested, then it throws and nothing opens", async () => {
    for (const answer of ["denied", "timeout", "unavailable"] as const) {
      const { gate } = setup(answer);
      const error = await gate.requireBrowserSession(ASK).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(WaError);
      expect((error as WaError).details?.reason).toBe(`gate_whatsapp_${answer}`);
    }
    const none = createHumanGate({
      macDialog: () => false,
      clock: new FakeClock(),
      getMode: () => "off",
      audit: () => undefined,
    });
    const error = await none.requireBrowserSession(ASK).catch((e: unknown) => e);
    expect((error as WaError).details?.reason).toBe("gate_no_channel");
  });

  it("given a malicious reason with control characters and an em dash, when the words are built, then they are cleaned and cut", async () => {
    const { gate, asks } = setup("approved");
    await gate.requireBrowserSession({ ...ASK, reason: `ok\n\u202E— ${"x".repeat(500)}` });
    const words = asks[0]?.words ?? "";
    expect(words).not.toMatch(/[\n\u202E—]/);
    expect(words.length).toBeLessThan(700);
  });
});
