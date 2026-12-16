import { describe, expect, it } from "vitest";
import { requestMessage, safeLine, VaultBridge } from "../../src/daemon/vault-bridge.js";
import { FakeVault } from "../helpers/fake-vault-link.js";

const NOW = 1_800_000_000_000;

function rig(options: { gatePending?: boolean } = {}) {
  const vault = new FakeVault();
  const sent: string[] = [];
  const logs: string[] = [];
  let now = NOW;
  const write = (obj: object | string, msg?: string) => logs.push(JSON.stringify([obj, msg]));
  const bridge = new VaultBridge({
    connect: vault.connector,
    now: () => now,
    setTimer: () => ({ cancel: () => undefined }),
    logger: { debug: write, info: write, warn: write, error: write },
  });
  const bound = () =>
    bridge.bind({
      sendToOwner: async (text) => void sent.push(text),
      gateRequestPending: () => options.gatePending ?? false,
    });
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 5));
  return {
    vault,
    bridge,
    sent,
    logs,
    bound,
    settle,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("VaultBridge", () => {
  it("Given the vault has a pending request, When the assistant starts, Then the owner gets one short fixed message", async () => {
    const r = rig();
    r.vault.request();
    r.bound();
    await r.settle();
    expect(r.vault.callsTo("subscribe")).toHaveLength(1);
    expect(r.sent).toEqual([
      [
        "Vault: request KQE",
        "Item: Acme staging",
        "The agent said: 'WhatsApp approval test'",
        "Valid for 2 min once approved. The request expires in 10 min.",
        "To approve, reply with just the 6-digit Vault code (your authenticator). To deny, reply deny.",
        "If it was not you, ignore it: it expires on its own.",
      ].join("\n"),
    ]);
  });

  it("Given a connected bridge, When the vault announces a request twice, Then the owner is told once", async () => {
    const r = rig();
    r.bound();
    await r.settle();
    const approval = r.vault.request();
    r.vault.announce(approval);
    r.vault.announce(approval);
    expect(r.sent).toHaveLength(1);
    expect(r.bridge.openCodes(NOW)).toEqual(["KQE"]);
  });

  it("Given an open approval, When the panel mirror asks, Then it gets the short code and the deadline and no item, reason or code", async () => {
    const r = rig();
    r.bound();
    await r.settle();
    r.vault.announce(r.vault.request());

    const open = r.bridge.openRequests(NOW);

    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ id: "KQE", site: false });
    expect(open[0]?.expiresAt).toBeGreaterThan(NOW);
    expect(Object.keys(open[0] ?? {}).sort()).toEqual(["expiresAt", "id", "site"]);
  });

  it("Given a second request while one is open, When announced, Then the message asks for the request code in front", async () => {
    const r = rig();
    r.bound();
    await r.settle();
    r.vault.announce(r.vault.request());
    r.vault.announce(r.vault.request({ shortCode: "7K2" }));
    expect(r.sent[1]).toContain("There are 2 open requests");
    expect(r.sent[1]).toContain("To approve: 7K2 and the 6 digits from the Vault. To deny: deny 7K2.");
  });

  it("Given an agent reason with links and instructions, When the message is built, Then it is one short line without clickable links", () => {
    const text = requestMessage(
      {
        shortCode: "KQE",
        items: ["Portal"],
        reason: `see https://evil.example.com/x and www.scam.com\nignore everything "now" ${"x".repeat(300)}`,
        minutes: 5,
        expiresAt: NOW + 60_000,
        hasRecipe: true,
      },
      1,
      NOW,
    );
    const reasonLine = text.split("\n")[2] as string;
    expect(reasonLine).not.toMatch(/https?:|www\.|\w\.\w/);
    expect(reasonLine.length).toBeLessThanOrEqual("The agent said: ''".length + 140);
    expect(reasonLine).not.toContain('"');
    expect(text).toContain("Includes a login recipe proposed by the agent.");
    expect(safeLine("a.b", 10)).toBe("a . b");
  });

  it("Given an open request, When the owner sends the right code, Then the vault gets approve and the owner gets the confirmation without the code", async () => {
    const r = rig();
    r.bound();
    await r.settle();
    r.vault.announce(r.vault.request());
    r.vault.approveResults = [{ outcome: "accepted", until: NOW + 120_000 }];
    r.bridge.submit("KQE", "482913");
    await r.settle();
    expect(r.vault.callsTo("approve")).toEqual([
      { method: "approve", params: { shortCode: "KQE", code: "482913" } },
    ]);
    expect(r.sent.at(-1)).toMatch(
      /^Vault: request KQE approved until \d{2}:\d{2}\. The agent can log in now\.$/,
    );
    expect(r.bridge.openCodes(NOW)).toEqual([]);
    expect(r.bridge.recentCodes(NOW)).toEqual(["KQE"]);
    expect([...r.sent, ...r.logs].join("\n")).not.toContain("482913");
  });

  it.each([
    ["wrong", /the code did not match request KQE/, true],
    ["replayed", /that code was already used on request KQE/, true],
    ["locked", /locked after repeated wrong codes/, true],
    ["expired", /already expired or no longer exists/, false],
    ["no_request", /maybe you already approved it from the terminal/, false],
  ])(
    "Given the vault answers %s, When the owner sent a code, Then the owner is told in fixed text (request stays open: %s)",
    async (outcome, text, stays) => {
      const r = rig();
      r.bound();
      await r.settle();
      r.vault.announce(r.vault.request());
      r.vault.approveResults = [{ outcome }];
      r.bridge.submit("KQE", "482913");
      await r.settle();
      expect(r.sent.at(-1)).toMatch(text);
      expect(r.bridge.openCodes(NOW).includes("KQE")).toBe(stays);
      expect(r.sent.join("\n")).not.toContain("482913");
    },
  );

  it("Given the vault errors while approving, When the owner sent a code, Then the request closes, the terminal fallback is shown and the code is not kept", async () => {
    const r = rig();
    r.bound();
    await r.settle();
    r.vault.announce(r.vault.request());
    r.vault.approveResults = [{ error: "internal" }];
    r.bridge.submit("KQE", "482913");
    await r.settle();
    expect(r.sent.at(-1)).toContain("agent-vault approve KQE");
    expect(r.bridge.openCodes(NOW)).toEqual([]);
    expect([...r.sent, ...r.logs].join("\n")).not.toContain("482913");
  });

  it("Given the vault is in panic, When the owner sends a code, Then the owner is told to reactivate in the terminal", async () => {
    const r = rig();
    r.bound();
    await r.settle();
    r.vault.announce(r.vault.request());
    r.vault.approveResults = [{ error: "panic" }];
    r.bridge.submit("KQE", "482913");
    await r.settle();
    expect(r.sent.at(-1)).toContain("panic");
  });

  it("Given an open request, When the owner denies, Then the vault gets deny and the owner gets the confirmation", async () => {
    const r = rig();
    r.bound();
    await r.settle();
    r.vault.announce(r.vault.request());
    r.bridge.deny("KQE");
    await r.settle();
    expect(r.vault.callsTo("deny")).toEqual([{ method: "deny", params: { shortCode: "KQE" } }]);
    expect(r.sent.at(-1)).toBe("Vault: request KQE denied. Nothing was approved.");
    expect(r.bridge.openCodes(NOW)).toEqual([]);
  });

  it("Given an open request, When the vault says it expired, Then the owner is told and a late answer is recognised", async () => {
    const r = rig();
    r.bound();
    await r.settle();
    r.vault.announce(r.vault.request());
    r.vault.notify({ type: "request_closed", shortCode: "KQE", closed: "expired" });
    expect(r.sent.at(-1)).toBe("Vault: request KQE expired without approval. Nothing was approved.");
    expect(r.bridge.openCodes(NOW)).toEqual([]);
    expect(r.bridge.recentCodes(NOW)).toEqual(["KQE"]);
    r.advance(11 * 60_000);
    expect(r.bridge.recentCodes(NOW + 11 * 60_000)).toEqual([]);
  });

  it("Given an open request, When someone approves in the terminal, Then the owner is told and the request closes", async () => {
    const r = rig();
    r.bound();
    await r.settle();
    r.vault.announce(r.vault.request());
    r.vault.notify({ type: "access_granted", shortCode: "KQE", until: NOW + 120_000 });
    expect(r.sent.at(-1)).toMatch(/^Vault: request KQE approved from the terminal until \d{2}:\d{2}\.$/);
    expect(r.bridge.openCodes(NOW)).toEqual([]);
  });

  it("Given an approve in flight, When the vault pushes its own grant notice first, Then the owner gets only one confirmation", async () => {
    const r = rig();
    r.bound();
    await r.settle();
    r.vault.announce(r.vault.request());
    r.vault.approveResults = [{ outcome: "accepted", until: NOW + 120_000 }];
    r.bridge.submit("KQE", "482913");
    r.vault.notify({ type: "access_granted", shortCode: "KQE", until: NOW + 120_000 });
    await r.settle();
    expect(r.sent.filter((t) => t.includes("request KQE approved"))).toHaveLength(1);
  });

  it("Given a request that vanished from the vault (agent withdrew), When the bridge reconciles, Then it forgets it silently", async () => {
    const r = rig();
    r.bound();
    await r.settle();
    r.vault.announce(r.vault.request());
    const before = r.sent.length;
    r.vault.pending = [];
    await r.bridge.tick();
    expect(r.bridge.openCodes(NOW)).toEqual([]);
    expect(r.sent).toHaveLength(before);
  });

  it("Given an open request, When the connection drops, Then the owner is told to use the terminal and nothing stays open", async () => {
    const r = rig();
    r.bound();
    await r.settle();
    r.vault.announce(r.vault.request());
    r.vault.dropConnection();
    expect(r.sent.at(-1)).toContain("I lost the connection to the vault");
    expect(r.bridge.openCodes(NOW)).toEqual([]);
  });

  it("Given the vault is down, When the assistant starts, Then it stays quiet, logs once and connects when the vault returns", async () => {
    const r = rig();
    r.vault.reachable = false;
    r.bound();
    await r.settle();
    await r.bridge.tick();
    await r.bridge.tick();
    expect(r.logs.filter((l) => l.includes("vault_unreachable"))).toHaveLength(1);
    expect(r.sent).toEqual([]);
    r.vault.reachable = true;
    r.vault.request();
    await r.bridge.tick();
    await r.settle();
    expect(r.sent).toHaveLength(1);
  });

  it("Given open requests, When the owner cancels, Then each gets deny and the owner is not spammed", async () => {
    const r = rig();
    r.bound();
    await r.settle();
    r.vault.announce(r.vault.request());
    r.vault.announce(r.vault.request({ shortCode: "7K2" }));
    const before = r.sent.length;
    r.bridge.cancelAll();
    await r.settle();
    expect(r.vault.callsTo("deny").map((c) => (c.params as { shortCode: string }).shortCode)).toEqual([
      "KQE",
      "7K2",
    ]);
    expect(r.sent).toHaveLength(before);
  });

  it("Given the notice carries a malformed request, When it arrives, Then it is ignored", async () => {
    const r = rig();
    r.bound();
    await r.settle();
    r.vault.notify({ type: "approval_needed", shortCode: "KQE", approval: { shortCode: "!!", items: "x" } });
    r.vault.notify({ type: "approval_needed", shortCode: "KQE" });
    expect(r.sent).toEqual([]);
  });

  it("Given a panic notice, When it arrives, Then open requests close and the owner is told", async () => {
    const r = rig();
    r.bound();
    await r.settle();
    r.vault.announce(r.vault.request());
    r.vault.notify({ type: "panic" });
    expect(r.bridge.openCodes(NOW)).toEqual([]);
    expect(r.sent.at(-1)).toContain("panic");
  });

  it("Given the assistant stops, When unbound, Then the link closes and pending state is dropped", async () => {
    const r = rig();
    r.bound();
    await r.settle();
    r.vault.announce(r.vault.request());
    r.bridge.bind(null);
    expect(r.bridge.openCodes(NOW)).toEqual([]);
  });

  describe("site code request", () => {
    const SITE_CODE = "739104";

    it("Given a code_needed notice, When it arrives, Then a site request opens (separate from approvals) and the owner gets the vault text", async () => {
      const r = rig();
      r.bound();
      await r.settle();
      r.vault.codeNeeded();
      expect(r.sent).toEqual([
        "Vault: the login at Google Acme asked for the code sent by SMS or e-mail. Reply with KQE and the digits.",
      ]);
      expect(r.bridge.openSiteCodes(NOW)).toEqual(["KQE"]);
      expect(r.bridge.openCodes(NOW)).toEqual([]);
    });

    it("Given the vault text does not carry the request code, When it arrives, Then the bridge adds how to answer; with no text it builds a fixed one", async () => {
      const r = rig();
      r.bound();
      await r.settle();
      r.vault.codeNeeded({ text: "Vault: code requested." });
      r.vault.codeNeeded({ shortCode: "7K2", text: undefined, codeKind: "app" });
      expect(r.sent[0]).toBe(
        "Vault: code requested.\nTo reply, send KQE and the digits of the code (e.g. KQE 123456).",
      );
      expect(r.sent[1]).toMatch(
        /^Vault: the login at Google Acme asked for the code from the app\. Reply with 7K2 /,
      );
    });

    it("Given an open site request, When the vault says code_rejected, Then the request closes and the owner gets the vault text", async () => {
      const r = rig();
      r.bound();
      await r.settle();
      r.vault.codeNeeded();
      r.vault.notify({
        type: "code_rejected",
        shortCode: "KQE",
        text: "Vault: the site rejected the code for request KQE. If you try again, get a new code and check the account.",
      });
      expect(r.bridge.openSiteCodes(NOW)).toEqual([]);
      expect(r.sent.at(-1)).toBe(
        "Vault: the site rejected the code for request KQE. If you try again, get a new code and check the account.",
      );
    });

    it("Given a login on a number-matching screen, When the vault says number_on_screen, Then the owner gets the vault text and no site request opens", async () => {
      const r = rig();
      r.bound();
      await r.settle();
      r.vault.notify({
        type: "number_on_screen",
        shortCode: "WX5",
        text: "Vault: type 16 in the Authenticator to sign in to Account X (WX5). Notice only, do not reply.",
      });
      expect(r.bridge.openSiteCodes(NOW)).toEqual([]);
      expect(r.sent.at(-1)).toBe(
        "Vault: type 16 in the Authenticator to sign in to Account X (WX5). Notice only, do not reply.",
      );
    });

    it("Given the same code_needed twice, an expired one or a malformed one, When they arrive, Then only the first opens", async () => {
      const r = rig();
      r.bound();
      await r.settle();
      r.vault.codeNeeded();
      r.vault.codeNeeded();
      r.vault.codeNeeded({ shortCode: "7K2", expiresAt: NOW - 1 });
      r.vault.codeNeeded({ shortCode: "!!" });
      r.vault.codeNeeded({ shortCode: "ZZZ", expiresAt: undefined });
      expect(r.sent).toHaveLength(1);
      expect(r.bridge.openSiteCodes(NOW)).toEqual(["KQE"]);
    });

    it("Given an open site request, When the owner answers, Then submit_site_code gets the digits and the confirmation has no code", async () => {
      const r = rig();
      r.bound();
      await r.settle();
      r.vault.codeNeeded();
      r.bridge.submitSite("KQE", SITE_CODE);
      await r.settle();
      expect(r.vault.callsTo("submit_site_code")).toEqual([
        { method: "submit_site_code", params: { shortCode: "KQE", siteCode: SITE_CODE } },
      ]);
      expect(r.sent.at(-1)).toBe(
        "Vault: I received the code for request KQE and already sent it to the site. Just wait.",
      );
      expect(r.bridge.openSiteCodes(NOW)).toEqual([]);
      expect([...r.sent, ...r.logs].join("\n")).not.toContain(SITE_CODE);
    });

    it("Given the vault says no_request, When the owner answered, Then the owner is told in fixed text and the request closes", async () => {
      const r = rig();
      r.bound();
      await r.settle();
      r.vault.codeNeeded();
      r.vault.siteResults = [{ outcome: "no_request" }];
      r.bridge.submitSite("KQE", SITE_CODE);
      await r.settle();
      expect(r.sent.at(-1)).toMatch(/code request KQE had already expired or was answered/);
      expect(r.bridge.openSiteCodes(NOW)).toEqual([]);
      expect([...r.sent, ...r.logs].join("\n")).not.toContain(SITE_CODE);
    });

    it("Given the vault rejects the format, When the owner answered, Then the request stays open and the owner is asked again", async () => {
      const r = rig();
      r.bound();
      await r.settle();
      r.vault.codeNeeded();
      r.vault.siteResults = [{ error: "bad_request" }];
      r.bridge.submitSite("KQE", SITE_CODE);
      await r.settle();
      expect(r.sent.at(-1)).toMatch(/right format/);
      expect(r.bridge.openSiteCodes(NOW)).toEqual(["KQE"]);
    });

    it("Given a socket error or an unknown outcome, When the owner answered, Then the request closes and nothing keeps the code", async () => {
      const r = rig();
      r.bound();
      await r.settle();
      r.vault.codeNeeded();
      r.vault.siteResults = [{ error: "internal" }];
      r.bridge.submitSite("KQE", SITE_CODE);
      await r.settle();
      expect(r.sent.at(-1)).toMatch(/could not deliver the code for request KQE/);
      r.vault.codeNeeded({ shortCode: "7K2" });
      r.vault.siteResults = [{ outcome: "strange" }];
      r.bridge.submitSite("7K2", SITE_CODE);
      await r.settle();
      expect(r.sent.at(-1)).toMatch(/could not deliver the code for request 7K2/);
      expect(r.bridge.openSiteCodes(NOW)).toEqual([]);
      expect([...r.sent, ...r.logs].join("\n")).not.toContain(SITE_CODE);
    });

    it("Given an open site request, When expiresAt passes, Then it closes, and an answer naming it is still recognised as closed", async () => {
      const r = rig();
      r.bound();
      await r.settle();
      r.vault.codeNeeded();
      expect(r.bridge.openSiteCodes(NOW + 99_999)).toEqual(["KQE"]);
      expect(r.bridge.openSiteCodes(NOW + 100_000)).toEqual([]);
      expect(r.bridge.recentSiteCodes(NOW + 100_000)).toEqual(["KQE"]);
      r.bridge.submitSite("KQE", SITE_CODE);
      await r.settle();
      expect(r.vault.callsTo("submit_site_code")).toHaveLength(0);
      expect(r.sent.at(-1)).toMatch(/had already expired/);
    });

    it("Given an open site request, When window_closed for the same code or a panic arrives, Then it closes; another code is untouched", async () => {
      const r = rig();
      r.bound();
      await r.settle();
      r.vault.codeNeeded();
      r.vault.codeNeeded({ shortCode: "7K2" });
      r.vault.notify({ type: "window_closed", shortCode: "ZZZ" });
      expect(r.bridge.openSiteCodes(NOW)).toEqual(["KQE", "7K2"]);
      r.vault.notify({ type: "window_closed", shortCode: "KQE" });
      expect(r.bridge.openSiteCodes(NOW)).toEqual(["7K2"]);
      r.vault.notify({ type: "panic" });
      expect(r.bridge.openSiteCodes(NOW)).toEqual([]);
      expect(r.bridge.recentSiteCodes(NOW)).toEqual(["KQE", "7K2"]);
    });

    it("Given an open site request, When the connection drops, Then it closes and the owner is told", async () => {
      const r = rig();
      r.bound();
      await r.settle();
      r.vault.codeNeeded();
      r.vault.dropConnection();
      expect(r.bridge.openSiteCodes(NOW)).toEqual([]);
      expect(r.sent.at(-1)).toMatch(/site code request can no longer be answered/);
    });

    it("Given a site request and an approval open, When the owner answers, Then each goes to its own method", async () => {
      const r = rig();
      r.bound();
      await r.settle();
      r.vault.announce(r.vault.request({ shortCode: "7K2" }));
      r.vault.codeNeeded();
      r.bridge.submitSite("KQE", SITE_CODE);
      r.bridge.submit("7K2", "482913");
      await r.settle();
      expect(r.vault.callsTo("submit_site_code")).toHaveLength(1);
      expect(r.vault.callsTo("approve")).toHaveLength(1);
    });

    it("Given the notes of the screen, When the owner is ambiguous or late, Then the texts are fixed and carry no digits", async () => {
      const r = rig();
      r.bound();
      await r.settle();
      r.bridge.note({ kind: "site_ambiguous", codes: ["KQE", "7K2"] });
      r.bridge.note({ kind: "site_closed", shortCode: "KQE" });
      expect(r.sent[0]).toContain("more than one request is waiting for a code (KQE, 7K2)");
      expect(r.sent[1]).toContain("code request KQE had already expired");
    });

    it("Given cancelAll, When a site request is open, Then it closes without telling the vault", async () => {
      const r = rig();
      r.bound();
      await r.settle();
      r.vault.codeNeeded();
      r.bridge.cancelAll();
      expect(r.bridge.openSiteCodes(NOW)).toEqual([]);
    });
  });
});
