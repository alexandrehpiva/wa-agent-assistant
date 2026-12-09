import { describe, expect, it } from "vitest";
import type { Message } from "../../src/core/types.js";
import {
  chainSecretScreens,
  parseVaultReply,
  REQUEST_CLOCK_MARGIN_MS,
  type VaultIntakeNote,
  type VaultIntakePort,
  VaultSecretScreen,
} from "../../src/secrets/vault-code-screen.js";

const SELF = "5511900000000@s.whatsapp.net";
const OTHER = "5511911111111@s.whatsapp.net";

let counter = 0;
function msg(text: string | null, over: Partial<Omit<Message, "seq">> = {}): Omit<Message, "seq"> {
  counter += 1;
  return {
    id: `M${counter}`,
    chatJid: SELF,
    senderJid: SELF,
    senderName: null,
    fromMe: true,
    timestamp: 1,
    kind: "text",
    text,
    quotedMessageId: null,
    forwarded: false,
    media: null,
    starred: false,
    edited: false,
    deleted: false,
    reactions: {},
    ...over,
  };
}

function rig(
  state: {
    open?: string[];
    recent?: string[];
    siteOpen?: string[];
    gatePending?: boolean;
    openedAt?: number;
  } = {},
) {
  const submitted: { shortCode: string; code: string }[] = [];
  const siteSubmitted: { shortCode: string; code: string }[] = [];
  const denied: string[] = [];
  const notes: VaultIntakeNote[] = [];
  const port: VaultIntakePort = {
    openCodes: () => state.open ?? [],
    recentCodes: () => state.recent ?? [],
    openSiteCodes: () => state.siteOpen ?? [],
    recentSiteCodes: () => [],
    openedAt: () => state.openedAt ?? null,
    gateRequestPending: () => state.gatePending ?? false,
    submit: (shortCode, code) => void submitted.push({ shortCode, code }),
    submitSite: (shortCode, code) => void siteSubmitted.push({ shortCode, code }),
    deny: (shortCode) => void denied.push(shortCode),
    note: (note) => void notes.push(note),
  };
  const screen = new VaultSecretScreen({ port, clock: () => 1 });
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  return { screen, submitted, siteSubmitted, denied, notes, flush };
}

describe("VaultSecretScreen, only answers stamped after the request opened", () => {
  const OPENED = 100_000;

  const stateCases: [string, { siteOpen?: string[]; open?: string[] }, "site" | "approval"][] = [
    ["site code", { siteOpen: ["KQE"] }, "site"],
    ["approval", { open: ["KQE"] }, "approval"],
  ];
  it.each(stateCases)(
    "Given a %s request opened at T, When a message stamped before T minus the margin arrives, Then it is not claimed and nothing is delivered",
    async (_l, state, kind) => {
      const r = rig({ ...state, openedAt: OPENED });
      const m = msg("250 936", { timestamp: OPENED - REQUEST_CLOCK_MARGIN_MS - 1 });
      const out = r.screen.partition([m], SELF);
      await r.flush();
      expect(out.claimed).toEqual([]);
      expect(out.pass).toEqual([m]);
      expect(kind === "site" ? r.siteSubmitted : r.submitted).toEqual([]);
    },
  );

  it.each([
    ["exactly at the margin", OPENED - REQUEST_CLOCK_MARGIN_MS],
    ["after the opening", OPENED + 5_000],
  ])(
    "Given a site request opened at T, When a message stamped %s arrives, Then the code is delivered normalised",
    async (_l, timestamp) => {
      const r = rig({ siteOpen: ["KQE"], openedAt: OPENED });
      const out = r.screen.partition([msg("250 936", { timestamp })], SELF);
      await r.flush();
      expect(out.claimed).toHaveLength(1);
      expect(r.siteSubmitted).toEqual([{ shortCode: "KQE", code: "250936" }]);
    },
  );

  it("Given an approval opened at T, When a message stamped after T arrives, Then the approval is delivered", async () => {
    const r = rig({ open: ["KQE"], openedAt: OPENED });
    r.screen.partition([msg("250936", { timestamp: OPENED + 1 })], SELF);
    await r.flush();
    expect(r.submitted).toEqual([{ shortCode: "KQE", code: "250936" }]);
  });
});

const ONE = { open: ["KQE"] };
const TWO = { open: ["KQE", "7K2"] };

describe("parseVaultReply, site code with separators", () => {
  const site = { open: [], recent: [], siteOpen: ["KQE"], gatePending: false };

  it.each([
    ["250 936", "250936"],
    ["250-936", "250936"],
    ["250.936", "250936"],
    ["250\u00a0936", "250936"],
    ["KQE 250 936", "250936"],
    ["KQE: 250936", "250936"],
    ["12 34", "1234"],
    ["1234 5678 90", "1234567890"],
  ])("Given a site request open, When the owner sends %j, Then the site gets %j", (text, code) => {
    expect(parseVaultReply(text, site)).toEqual({ type: "site_submit", shortCode: "KQE", code });
  });

  it.each(["12 3", "1234 5678 901", "KQE 250 936 abc", "my code 250 936 please ok yes now"])(
    "Given a site request open, When the owner sends %j, Then it is not claimed as a code",
    (text) => {
      const out = parseVaultReply(text, site);
      expect(out === null || !("code" in out)).toBe(true);
    },
  );
});

describe("parseVaultReply", () => {
  it.each([
    ["123456", ONE, { type: "submit", shortCode: "KQE", code: "123456" }],
    ["123 456", ONE, { type: "submit", shortCode: "KQE", code: "123456" }],
    ["the code is 123456", ONE, { type: "submit", shortCode: "KQE", code: "123456" }],
    ["KQE 123456", ONE, { type: "submit", shortCode: "KQE", code: "123456" }],
    ["kqe 123456", TWO, { type: "submit", shortCode: "KQE", code: "123456" }],
    ["7K2: 123 456", TWO, { type: "submit", shortCode: "7K2", code: "123456" }],
    ["123456 KQE", TWO, { type: "submit", shortCode: "KQE", code: "123456" }],
    ["250 936", ONE, { type: "submit", shortCode: "KQE", code: "250936" }],
    ["250-936", ONE, { type: "submit", shortCode: "KQE", code: "250936" }],
    ["250.936", ONE, { type: "submit", shortCode: "KQE", code: "250936" }],
    ["250\u00a0936", ONE, { type: "submit", shortCode: "KQE", code: "250936" }],
    ["250\u202f936", ONE, { type: "submit", shortCode: "KQE", code: "250936" }],
    ["KQE 250 936", ONE, { type: "submit", shortCode: "KQE", code: "250936" }],
    ["KQE: 250936", ONE, { type: "submit", shortCode: "KQE", code: "250936" }],
  ])("Given %j with %j open, When parsed, Then it releases the right request", (text, state, expected) => {
    expect(parseVaultReply(text, { open: state.open, recent: [], gatePending: false })).toEqual(expected);
  });

  it.each([
    ["deny", ONE, { type: "deny", shortCode: "KQE" }],
    ["Deny.", ONE, { type: "deny", shortCode: "KQE" }],
    ["DENY", ONE, { type: "deny", shortCode: "KQE" }],
    ["deny 7K2", TWO, { type: "deny", shortCode: "7K2" }],
    ["7k2 deny", TWO, { type: "deny", shortCode: "7K2" }],
  ])("Given %j, When parsed, Then it denies", (text, state, expected) => {
    expect(parseVaultReply(text, { open: state.open, recent: [], gatePending: false })).toEqual(expected);
  });

  it("Given two open requests, When the owner sends bare digits or a bare deny, Then it asks which one without using the code", () => {
    const state = { open: TWO.open, recent: [], gatePending: false };
    expect(parseVaultReply("123456", state)).toEqual({ kind: "ambiguous", openCodes: ["KQE", "7K2"] });
    expect(parseVaultReply("deny", state)).toEqual({ kind: "ambiguous", openCodes: ["KQE", "7K2"] });
  });

  it.each([
    "hi, how are you?",
    "my order 482913 arrived early today really",
    "123456789",
    "12345",
    "no I don't want it now, I'll look later",
    "yes",
  ])("Given ordinary chat %j, When a request is open, Then it is not claimed", (text) => {
    expect(parseVaultReply(text, { open: ["KQE"], recent: [], gatePending: false })).toBeNull();
  });

  it("Given no request open or recent, When digits or a no arrive, Then it is ordinary chat", () => {
    const state = { open: [], recent: [], gatePending: false };
    expect(parseVaultReply("123456", state)).toBeNull();
    expect(parseVaultReply("deny", state)).toBeNull();
    expect(parseVaultReply("KQE 123456", state)).toBeNull();
  });

  it("Given a request that closed a moment ago, When the owner answers late, Then only an answer naming it is claimed as closed", () => {
    const state = { open: [], recent: ["KQE"], gatePending: false };
    // With no open request, six loose digits are ordinary conversation.
    expect(parseVaultReply("123456", state)).toBeNull();
    expect(parseVaultReply("KQE 123456", state)).toEqual({ kind: "closed", shortCode: "KQE" });
    expect(parseVaultReply("deny KQE", state)).toEqual({ kind: "closed", shortCode: "KQE" });
  });

  it("Given a code naming a request that does not exist while another is open, When parsed, Then it never goes to the other one", () => {
    const state = { open: ["KQE"], recent: [], gatePending: false };
    expect(parseVaultReply("ZZZ 123456", state)).toEqual({ kind: "closed", shortCode: "ZZZ" });
  });

  it("Given a WhatsApp gate request pending, When bare digits or a bare no arrive, Then they belong to the gate", () => {
    const state = { open: ["KQE"], recent: [], gatePending: true };
    expect(parseVaultReply("123456", state)).toBeNull();
    expect(parseVaultReply("deny", state)).toBeNull();
    expect(parseVaultReply("KQE 123456", state)).toEqual({
      type: "submit",
      shortCode: "KQE",
      code: "123456",
    });
  });
});

describe("VaultSecretScreen", () => {
  it("Given an open request, When the owner sends the digits in the self chat, Then the message is claimed and the code reaches the port once", async () => {
    const r = rig(ONE);
    const incoming = msg("482913");
    const { pass, claimed } = r.screen.partition([incoming], SELF);
    await r.flush();
    expect(pass).toEqual([]);
    expect(claimed).toEqual([{ chatJid: SELF, id: incoming.id }]);
    expect(r.submitted).toEqual([{ shortCode: "KQE", code: "482913" }]);
  });

  it("Given an open request, When a third party, another chat, a forward, media or a message from the account of others sends digits, Then nothing is claimed", async () => {
    const r = rig(ONE);
    const batch = [
      msg("482913", { fromMe: false, senderJid: OTHER, chatJid: OTHER }),
      msg("482913", { chatJid: OTHER }),
      msg("482913", { forwarded: true }),
      msg("482913", { kind: "image" }),
      msg("482913", { fromMe: false }),
      msg(null),
    ];
    const { pass, claimed } = r.screen.partition(batch, SELF);
    await r.flush();
    expect(pass).toHaveLength(batch.length);
    expect(claimed).toEqual([]);
    expect(r.submitted).toEqual([]);
  });

  it("Given the account is not connected yet (selfJid null), When digits arrive, Then nothing is claimed", () => {
    const r = rig(ONE);
    expect(r.screen.partition([msg("482913")], null).claimed).toEqual([]);
  });

  it("Given an open request, When the owner says no, Then the request is denied and the message is claimed", async () => {
    const r = rig(ONE);
    const { claimed } = r.screen.partition([msg("deny")], SELF);
    await r.flush();
    expect(claimed).toHaveLength(1);
    expect(r.denied).toEqual(["KQE"]);
    expect(r.submitted).toEqual([]);
  });

  it("Given two open requests, When the owner sends bare digits, Then the message is claimed, nothing is submitted and the owner is told which are open", async () => {
    const r = rig(TWO);
    const { claimed } = r.screen.partition([msg("482913")], SELF);
    await r.flush();
    expect(claimed).toHaveLength(1);
    expect(r.submitted).toEqual([]);
    expect(r.notes).toEqual([{ kind: "ambiguous", openCodes: ["KQE", "7K2"] }]);
  });

  it("Given a port that throws, When the owner answers, Then the screen still claims and never throws", async () => {
    const port: VaultIntakePort = {
      openCodes: () => ["KQE"],
      recentCodes: () => [],
      openSiteCodes: () => [],
      recentSiteCodes: () => [],
      openedAt: () => null,
      gateRequestPending: () => false,
      submitSite: () => undefined,
      submit: () => {
        throw new Error("boom");
      },
      deny: () => undefined,
      note: () => undefined,
    };
    const screen = new VaultSecretScreen({ port, clock: () => 1 });
    expect(screen.partition([msg("482913")], SELF).claimed).toHaveLength(1);
    await new Promise((resolve) => setImmediate(resolve));
  });

  it("Given an open request, When the owner edits a message into the digits, Then the edit is claimed without submitting; an edit into a no is not", async () => {
    const r = rig(ONE);
    expect(r.screen.claimsUpdate({ chatJid: SELF, id: "E1", text: "482913" }, SELF)).toBe(true);
    expect(r.screen.claimsUpdate({ chatJid: SELF, id: "E2", text: "deny" }, SELF)).toBe(false);
    expect(r.screen.claimsUpdate({ chatJid: OTHER, id: "E3", text: "482913" }, SELF)).toBe(false);
    await r.flush();
    expect(r.submitted).toEqual([]);
  });

  it("Given a chain, When the vault screen claims a message, Then the next screen never sees it", () => {
    const seen: string[] = [];
    const next = {
      partition: (messages: readonly Omit<Message, "seq">[]) => {
        for (const m of messages) seen.push(m.text ?? "");
        return { pass: [...messages], claimed: [] };
      },
      claimsUpdate: () => false,
    };
    const chain = chainSecretScreens([rig(ONE).screen, next]);
    const result = chain.partition([msg("482913"), msg("hi")], SELF);
    expect(seen).toEqual(["hi"]);
    expect(result.claimed).toHaveLength(1);
    expect(result.pass.map((m) => m.text)).toEqual(["hi"]);
  });
});

describe("parseVaultReply: site code", () => {
  const site = { open: [], recent: [], siteOpen: ["KQE"], gatePending: false };

  it.each([
    ["4821", { type: "site_submit", shortCode: "KQE", code: "4821" }],
    ["123 456", { type: "site_submit", shortCode: "KQE", code: "123456" }],
    ["the code is 12345678.", { type: "site_submit", shortCode: "KQE", code: "12345678" }],
    ["1234567890", { type: "site_submit", shortCode: "KQE", code: "1234567890" }],
    ["kqe 987654", { type: "site_submit", shortCode: "KQE", code: "987654" }],
    ["KQE: 4821", { type: "site_submit", shortCode: "KQE", code: "4821" }],
  ])(
    "Given a lone site request, When the owner sends %j, Then it goes to the site code",
    (text, expected) => {
      expect(parseVaultReply(text, site)).toEqual(expected);
    },
  );

  it.each(["123", "12345678901", "hi, how are you?", "my order 482913 arrived early today really"])(
    "Given a site request, When the owner sends %j, Then it is ordinary chat",
    (text) => {
      expect(parseVaultReply(text, site)).toBeNull();
    },
  );

  it("Given two site requests, When bare digits arrive, Then it asks which one; with the code in front it picks", () => {
    const two = { ...site, siteOpen: ["KQE", "7K2"] };
    expect(parseVaultReply("4821", two)).toEqual({ kind: "site_ambiguous", codes: ["KQE", "7K2"] });
    expect(parseVaultReply("7K2 4821", two)).toEqual({ type: "site_submit", shortCode: "7K2", code: "4821" });
  });

  it("Given a site request and an approval open, When six bare digits arrive, Then it is ambiguous and goes to neither", () => {
    const both = { open: ["7K2"], recent: [], siteOpen: ["KQE"], gatePending: false };
    expect(parseVaultReply("123456", both)).toEqual({ kind: "site_ambiguous", codes: ["KQE", "7K2"] });
  });

  it("Given a site request and an approval open, When the code is written or the length is not six, Then the shortCode or the length decides", () => {
    const both = { open: ["7K2"], recent: [], siteOpen: ["KQE"], gatePending: false };
    expect(parseVaultReply("KQE 123456", both)).toEqual({
      type: "site_submit",
      shortCode: "KQE",
      code: "123456",
    });
    expect(parseVaultReply("7K2 123456", both)).toEqual({
      type: "submit",
      shortCode: "7K2",
      code: "123456",
    });
    expect(parseVaultReply("48213", both)).toEqual({ type: "site_submit", shortCode: "KQE", code: "48213" });
  });

  it("Given a site request and a WhatsApp gate request, When six bare digits arrive, Then it is ambiguous and the gate is not fed", () => {
    const gate = { ...site, gatePending: true };
    expect(parseVaultReply("123456", gate)).toEqual({ kind: "site_ambiguous", codes: ["KQE"] });
    expect(parseVaultReply("4821", gate)).toEqual({ type: "site_submit", shortCode: "KQE", code: "4821" });
  });

  it("Given a bare no with a site request open, When parsed, Then it is ordinary chat (site code has no deny)", () => {
    expect(parseVaultReply("deny", site)).toBeNull();
    expect(parseVaultReply("deny KQE", site)).toBeNull();
  });

  it("Given a site request that closed a moment ago, When the owner names it, Then it is claimed as closed; bare digits stay chat", () => {
    const closed = { open: [], recent: [], siteOpen: [], siteRecent: ["KQE"], gatePending: false };
    expect(parseVaultReply("KQE 4821", closed)).toEqual({ kind: "site_closed", shortCode: "KQE" });
    expect(parseVaultReply("4821", closed)).toBeNull();
  });
});

describe("VaultSecretScreen: site code", () => {
  it("Given a site request, When the owner sends the digits, Then the message is claimed and the code reaches submitSite only", async () => {
    const r = rig({ siteOpen: ["KQE"] });
    const incoming = msg("482913");
    const { pass, claimed } = r.screen.partition([incoming], SELF);
    await r.flush();
    expect(pass).toEqual([]);
    expect(claimed).toEqual([{ chatJid: SELF, id: incoming.id }]);
    expect(r.siteSubmitted).toEqual([{ shortCode: "KQE", code: "482913" }]);
    expect(r.submitted).toEqual([]);
  });

  it("Given a site request and an approval, When bare digits arrive, Then the message is claimed and the owner is asked again", async () => {
    const r = rig({ siteOpen: ["KQE"], open: ["7K2"] });
    const { claimed } = r.screen.partition([msg("482913")], SELF);
    await r.flush();
    expect(claimed).toHaveLength(1);
    expect(r.siteSubmitted).toEqual([]);
    expect(r.submitted).toEqual([]);
    expect(r.notes).toEqual([{ kind: "site_ambiguous", codes: ["KQE", "7K2"] }]);
  });
});
