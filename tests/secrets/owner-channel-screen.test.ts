import { describe, expect, it } from "vitest";
import { NoteKind, type OwnerChannelNote, ReplyType } from "../../src/core/owner-channel.js";
import type { Message } from "../../src/core/types.js";
import {
  type OwnerChannelIntakePort,
  type OwnerChannelReplyState,
  OwnerChannelSecretScreen,
  parseOwnerChannelReply,
} from "../../src/secrets/owner-channel-screen.js";
import {
  chainSecretScreens,
  REQUEST_CLOCK_MARGIN_MS,
  type VaultIntakeNote,
  type VaultIntakePort,
  VaultSecretScreen,
} from "../../src/secrets/vault-code-screen.js";

const SELF = "5511900000000@s.whatsapp.net";
const OTHER = "5511911111111@s.whatsapp.net";
const CODE = "739104";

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

function state(over: Partial<OwnerChannelReplyState> = {}): OwnerChannelReplyState {
  return { open: ["TMS"], recent: [], vaultCodes: [], vaultOpen: [], gatePending: false, ...over };
}

describe("parseOwnerChannelReply: with the short code in front", () => {
  it.each([
    ["TMS 739104", "TMS 739104"],
    ["tms 739104", "lower case"],
    ["TMS: 739 104", "colon and spaced digits"],
    ["739104 TMS", "code after the digits"],
    ["TMS 739-104", "hyphen"],
    ["TMS 739\u202F104", "narrow no-break space"],
  ])("Given %s (%s), When read, Then the code goes to TMS", (text) => {
    expect(parseOwnerChannelReply(text, state())).toEqual({
      type: ReplyType.Submit,
      shortCode: "TMS",
      code: CODE,
    });
  });

  it("Given a code with the prefix while a vault request and the gate are open, When read, Then it still goes to TMS", () => {
    expect(
      parseOwnerChannelReply(
        "TMS 739104",
        state({ vaultOpen: ["KQE"], vaultCodes: ["KQE"], gatePending: true }),
      ),
    ).toEqual({ type: ReplyType.Submit, shortCode: "TMS", code: CODE });
  });

  it.each([["deny TMS"], ["TMS deny"], ["DENY tms"]])("Given %s, When read, Then TMS is denied", (text) => {
    expect(parseOwnerChannelReply(text, state())).toEqual({ type: ReplyType.Deny, shortCode: "TMS" });
  });

  it("Given the code of another open request among two, When the owner answers one, Then only that one gets it", () => {
    expect(parseOwnerChannelReply("ABC 739104", state({ open: ["TMS", "ABC"] }))).toEqual({
      type: ReplyType.Submit,
      shortCode: "ABC",
      code: CODE,
    });
  });

  it("Given a request closed a moment ago, When the owner sends its code, Then it is a closed note, not a delivery", () => {
    expect(parseOwnerChannelReply("TMS 739104", state({ open: [], recent: ["TMS"] }))).toEqual({
      kind: NoteKind.Closed,
      shortCode: "TMS",
    });
    expect(parseOwnerChannelReply("deny TMS", state({ open: [], recent: ["TMS"] }))).toEqual({
      kind: NoteKind.Closed,
      shortCode: "TMS",
    });
  });

  it("Given the short code with text that is not a code, When read, Then the message passes", () => {
    expect(parseOwnerChannelReply("TMS what is this?", state())).toBeNull();
    expect(parseOwnerChannelReply("TMS", state())).toBeNull();
  });
});

describe("parseOwnerChannelReply: without the short code", () => {
  it("Given exactly one channel request and nothing competing, When bare digits arrive, Then they go to it", () => {
    expect(parseOwnerChannelReply(CODE, state())).toEqual({
      type: ReplyType.Submit,
      shortCode: "TMS",
      code: CODE,
    });
    expect(parseOwnerChannelReply("739 104", state())).toEqual({
      type: ReplyType.Submit,
      shortCode: "TMS",
      code: CODE,
    });
  });

  it.each(["deny", "DENY", "Deny."])(
    "Given exactly one channel request and nothing competing, When the bare word %s arrives, Then TMS is denied",
    (text) => {
      expect(parseOwnerChannelReply(text, state())).toEqual({ type: ReplyType.Deny, shortCode: "TMS" });
    },
  );

  it.each(["não", "nao", "negar", "recusar"])(
    "Given the former Portuguese word %s, When it arrives alone, Then it is ordinary conversation and denies nothing",
    (text) => {
      expect(parseOwnerChannelReply(text, state())).toBeNull();
    },
  );

  it.each([["an open vault approval or site code", { vaultOpen: ["KQE"], vaultCodes: ["KQE"] }]])(
    "Given %s, When bare digits arrive, Then they are claimed, go to nobody and the owner is asked again",
    (_label, over) => {
      const reply = parseOwnerChannelReply(CODE, state(over));
      expect(reply).toEqual({ kind: NoteKind.Ambiguous, codes: ["TMS", ...state(over).vaultOpen] });
      expect(JSON.stringify(reply)).not.toContain(CODE);
    },
  );

  it("Given a pending WhatsApp gate request, When bare digits or a bare deny arrive, Then the screen lets them pass to the gate", () => {
    expect(parseOwnerChannelReply(CODE, state({ gatePending: true }))).toBeNull();
    expect(parseOwnerChannelReply("deny", state({ gatePending: true }))).toBeNull();
  });

  it("Given a pending WhatsApp gate request, When the owner answers with the short code, Then the channel still takes it", () => {
    expect(parseOwnerChannelReply("TMS 739104", state({ gatePending: true }))).toEqual({
      type: ReplyType.Submit,
      shortCode: "TMS",
      code: CODE,
    });
    expect(parseOwnerChannelReply("deny TMS", state({ gatePending: true }))).toEqual({
      type: ReplyType.Deny,
      shortCode: "TMS",
    });
  });

  it.each([["here you go 739104"], ["my pin 739104"], ["the code is 739104"]])(
    "Given the sentence %s (words in lower case, not a short code), When read with one channel request and nothing competing, Then the code is delivered",
    (text) => {
      expect(parseOwnerChannelReply(text, state())).toEqual({
        type: ReplyType.Submit,
        shortCode: "TMS",
        code: CODE,
      });
    },
  );

  it.each([["PIN 739104"], ["TSM 739104"], ["TSM: 739 104"]])(
    "Given an upper case short-code-like word that is nobody's (a typo of TMS, say), When %s arrives, Then it is claimed as closed and the code goes to nobody",
    (text) => {
      const reply = parseOwnerChannelReply(text, state());
      expect(reply).toEqual({ kind: NoteKind.Closed, shortCode: text.slice(0, 3) });
      expect(JSON.stringify(reply)).not.toContain(CODE);
    },
  );

  it("Given a pending WhatsApp gate request, When an unknown short code and digits arrive, Then they pass to the gate (as before)", () => {
    expect(parseOwnerChannelReply("TSM 739104", state({ gatePending: true }))).toBeNull();
  });

  it("Given an unknown short code with a refusal word, When read, Then it passes (no secret in it)", () => {
    expect(parseOwnerChannelReply("deny TSM", state())).toBeNull();
  });

  it.each([
    ["an open vault code", { vaultOpen: ["TMS"], vaultCodes: ["TMS"] }, ["TMS"]],
    ["a recent vault code", { vaultCodes: ["TMS"] }, ["TMS"]],
  ])(
    "Given our short code is also %s, When the owner answers it, Then it is ambiguous and nothing is delivered",
    (_label, over, codes) => {
      expect(parseOwnerChannelReply("TMS 739104", state(over))).toEqual({ kind: NoteKind.Ambiguous, codes });
      expect(parseOwnerChannelReply("deny TMS", state(over))).toEqual({ kind: NoteKind.Ambiguous, codes });
    },
  );

  it("Given a vault request open, When the bare word deny arrives, Then it is ambiguous", () => {
    expect(parseOwnerChannelReply("deny", state({ vaultOpen: ["KQE"], vaultCodes: ["KQE"] }))).toEqual({
      kind: NoteKind.Ambiguous,
      codes: ["TMS", "KQE"],
    });
  });

  it("Given two channel requests, When bare digits arrive, Then ambiguous with both codes", () => {
    expect(parseOwnerChannelReply(CODE, state({ open: ["TMS", "ABC"] }))).toEqual({
      kind: NoteKind.Ambiguous,
      codes: ["TMS", "ABC"],
    });
  });

  it("Given no channel request open (only a recent one), When bare digits arrive, Then the screen lets them pass", () => {
    expect(parseOwnerChannelReply(CODE, state({ open: [], recent: ["TMS"] }))).toBeNull();
    expect(parseOwnerChannelReply("deny", state({ open: [], recent: ["TMS"] }))).toBeNull();
    expect(parseOwnerChannelReply(CODE, state({ open: [], recent: [] }))).toBeNull();
  });

  it("Given a vault short code in front (it is the vault's answer), When read, Then the screen lets it pass", () => {
    expect(
      parseOwnerChannelReply("KQE 739104", state({ vaultOpen: ["KQE"], vaultCodes: ["KQE"] })),
    ).toBeNull();
    expect(parseOwnerChannelReply("KQE 739104", state({ vaultCodes: ["KQE"] }))).toBeNull();
    expect(parseOwnerChannelReply("deny KQE", state({ vaultOpen: ["KQE"], vaultCodes: ["KQE"] }))).toBeNull();
  });

  it("Given a channel request that already closed with the same short code as an open vault request, When the owner answers the vault with it, Then the screen lets it pass to the vault", () => {
    const over = { open: [], recent: ["KQE"], vaultOpen: ["KQE"], vaultCodes: ["KQE"] };
    expect(parseOwnerChannelReply("KQE 739104", state(over))).toBeNull();
    expect(parseOwnerChannelReply("deny KQE", state(over))).toBeNull();
    expect(parseOwnerChannelReply("KQE 739104", state({ ...over, open: ["TMS"] }))).toBeNull();
  });

  it.each([
    ["a sentence with the digits", "the code is 739104 and I will explain later"],
    ["a phone number", "call me at 11 99999 0000"],
    ["five digits", "73910"],
    ["seven digits", "7391045"],
    ["ordinary chat", "good morning"],
  ])("Given %s, When read, Then the message passes", (_label, text) => {
    expect(parseOwnerChannelReply(text, state())).toBeNull();
  });
});

function rig(
  over: {
    open?: string[];
    recent?: string[];
    vaultOpen?: string[];
    vaultRecent?: string[];
    gate?: boolean;
    openedAt?: number;
  } = {},
) {
  const submitted: { shortCode: string; code: string }[] = [];
  const denied: string[] = [];
  const notes: OwnerChannelNote[] = [];
  const port: OwnerChannelIntakePort = {
    openCodes: () => over.open ?? ["TMS"],
    recentCodes: () => over.recent ?? [],
    openedAt: () => over.openedAt ?? null,
    gateRequestPending: () => over.gate ?? false,
    vaultOpenCodes: () => over.vaultOpen ?? [],
    vaultRecentCodes: () => over.vaultRecent ?? [],
    submit: (shortCode, code) => void submitted.push({ shortCode, code }),
    deny: (shortCode) => void denied.push(shortCode),
    note: (note) => void notes.push(note),
  };
  const screen = new OwnerChannelSecretScreen({ port, clock: () => 1 });
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  return { screen, submitted, denied, notes, flush };
}

describe("OwnerChannelSecretScreen", () => {
  it("Given the owner's own message in the own chat, When it is a code for TMS, Then it is claimed and delivered once, after the call returns", async () => {
    const r = rig();
    const message = msg(`TMS ${CODE}`);
    const result = r.screen.partition([message], SELF);
    expect(result.claimed).toEqual([{ chatJid: SELF, id: message.id }]);
    expect(result.pass).toEqual([]);
    expect(r.submitted).toEqual([]); // microtarefa: nunca no caminho da entrada
    await r.flush();
    expect(r.submitted).toEqual([{ shortCode: "TMS", code: CODE }]);
  });

  it("Given a denial, When claimed, Then deny is called and nothing is submitted", async () => {
    const r = rig();
    r.screen.partition([msg("deny")], SELF);
    await r.flush();
    expect(r.denied).toEqual(["TMS"]);
    expect(r.submitted).toEqual([]);
  });

  it("Given an ambiguity, When claimed, Then the consumer gets a note without the code", async () => {
    const r = rig({ vaultOpen: ["KQE"] });
    const result = r.screen.partition([msg(CODE)], SELF);
    expect(result.claimed).toHaveLength(1);
    await r.flush();
    expect(r.notes).toEqual([{ kind: NoteKind.Ambiguous, codes: ["TMS", "KQE"] }]);
    expect(r.submitted).toEqual([]);
    expect(JSON.stringify(r.notes)).not.toContain(CODE);
  });

  it.each([
    ["a forwarded message", { forwarded: true }],
    ["a message from someone else", { fromMe: false, senderJid: OTHER }],
    ["a message in another chat", { chatJid: OTHER }],
    ["a non text message", { kind: "image" as const }],
  ])(
    "Given %s with the code, When screened, Then it passes and nothing is delivered",
    async (_label, over) => {
      const r = rig();
      const message = msg(`TMS ${CODE}`, over);
      const result = r.screen.partition([message], SELF);
      expect(result.pass).toEqual([message]);
      expect(result.claimed).toEqual([]);
      await r.flush();
      expect(r.submitted).toEqual([]);
    },
  );

  it("Given no own JID known, When screened, Then everything passes", () => {
    const r = rig();
    expect(r.screen.partition([msg(`TMS ${CODE}`)], null).claimed).toEqual([]);
  });

  it("Given no channel request open, When the owner sends digits, Then they pass (everything as today)", async () => {
    const r = rig({ open: [] });
    const message = msg(CODE);
    expect(r.screen.partition([message], SELF).pass).toEqual([message]);
    await r.flush();
    expect(r.notes).toEqual([]);
  });

  describe("message too old", () => {
    const OPENED = 100_000;

    it("Given a message stamped before the request opened, When it carries the code, Then it passes undelivered", async () => {
      const r = rig({ openedAt: OPENED });
      const old = msg(`TMS ${CODE}`, { timestamp: OPENED - REQUEST_CLOCK_MARGIN_MS - 1 });
      expect(r.screen.partition([old], SELF).pass).toEqual([old]);
      await r.flush();
      expect(r.submitted).toEqual([]);
    });

    it("Given a message stamped within the clock margin or later, When it carries the code, Then it is delivered", async () => {
      const r = rig({ openedAt: OPENED });
      r.screen.partition([msg(`TMS ${CODE}`, { timestamp: OPENED - REQUEST_CLOCK_MARGIN_MS })], SELF);
      r.screen.partition([msg(CODE, { timestamp: OPENED + 5 })], SELF);
      await r.flush();
      expect(r.submitted).toHaveLength(2);
    });

    it("Given an old denial, When it arrives, Then it still denies (denying only removes power)", async () => {
      const r = rig({ openedAt: OPENED });
      r.screen.partition([msg("deny TMS", { timestamp: 1 })], SELF);
      await r.flush();
      expect(r.denied).toEqual(["TMS"]);
    });
  });

  describe("edits", () => {
    it("Given an edit that turns into the code, When checked, Then it is claimed without being delivered", async () => {
      const r = rig();
      expect(r.screen.claimsUpdate({ chatJid: SELF, id: "E1", text: `TMS ${CODE}` }, SELF)).toBe(true);
      await r.flush();
      expect(r.submitted).toEqual([]);
    });

    it("Given an edit into a denial, an edit elsewhere or ordinary text, When checked, Then it is not claimed", () => {
      const r = rig();
      expect(r.screen.claimsUpdate({ chatJid: SELF, id: "E1", text: "deny TMS" }, SELF)).toBe(false);
      expect(r.screen.claimsUpdate({ chatJid: OTHER, id: "E1", text: `TMS ${CODE}` }, SELF)).toBe(false);
      expect(r.screen.claimsUpdate({ chatJid: SELF, id: "E1", text: "hi" }, SELF)).toBe(false);
      expect(r.screen.claimsUpdate({ chatJid: SELF, id: "E1", text: CODE }, null)).toBe(false);
    });
  });

  it("Given the consumer throws, When delivering, Then the screen keeps working", async () => {
    const r = rig();
    const port = { ...(r.screen as unknown as { port: OwnerChannelIntakePort }).port };
    port.submit = () => {
      throw new Error("boom");
    };
    const screen = new OwnerChannelSecretScreen({ port, clock: () => 1 });
    expect(screen.partition([msg(`TMS ${CODE}`)], SELF).claimed).toHaveLength(1);
    await r.flush();
  });
});

describe("channel -> vault -> gate chain", () => {
  function chain(over: { channelOpen?: string[]; vaultOpen?: string[]; gate?: boolean } = {}) {
    const channel = rig({
      open: over.channelOpen ?? ["TMS"],
      vaultOpen: over.vaultOpen ?? [],
      vaultRecent: [],
      gate: over.gate ?? false,
    });
    const vaultSubmitted: { shortCode: string; code: string }[] = [];
    const vaultNotes: VaultIntakeNote[] = [];
    const vaultPort: VaultIntakePort = {
      openCodes: () => over.vaultOpen ?? [],
      recentCodes: () => [],
      openSiteCodes: () => [],
      recentSiteCodes: () => [],
      openedAt: () => null,
      // The vault treats an open channel request as a pending gate (wired in `assistant-parts`).
      gateRequestPending: () => (over.gate ?? false) || (over.channelOpen ?? ["TMS"]).length > 0,
      submit: (shortCode, code) => void vaultSubmitted.push({ shortCode, code }),
      submitSite: () => undefined,
      deny: () => undefined,
      note: (note) => void vaultNotes.push(note),
    };
    const gateSeen: string[] = [];
    const gateScreen = {
      partition: (messages: readonly Omit<Message, "seq">[]) => {
        for (const message of messages) gateSeen.push(message.text ?? "");
        return { pass: [...messages], claimed: [] };
      },
      claimsUpdate: () => false,
    };
    const screen = chainSecretScreens([
      channel.screen,
      new VaultSecretScreen({ port: vaultPort, clock: () => 1 }),
      gateScreen,
    ]);
    return { screen, channel, vaultSubmitted, vaultNotes, gateSeen };
  }

  it("Given a channel and a vault request, When the owner answers with each short code, Then each screen takes only its own and the gate sees none", async () => {
    const c = chain({ vaultOpen: ["KQE"] });
    const result = c.screen.partition([msg(`TMS ${CODE}`), msg("KQE 123456")], SELF);
    await c.channel.flush();
    expect(result.claimed).toHaveLength(2);
    expect(c.channel.submitted).toEqual([{ shortCode: "TMS", code: CODE }]);
    expect(c.vaultSubmitted).toEqual([{ shortCode: "KQE", code: "123456" }]);
    expect(c.gateSeen).toEqual([]);
  });

  it("Given a channel request and a vault request, When bare digits arrive, Then the channel screen claims them as ambiguous and the vault and the gate never see them", async () => {
    const c = chain({ vaultOpen: ["KQE"] });
    const result = c.screen.partition([msg(CODE)], SELF);
    await c.channel.flush();
    expect(result.claimed).toHaveLength(1);
    expect(c.channel.notes).toEqual([{ kind: NoteKind.Ambiguous, codes: ["TMS", "KQE"] }]);
    expect(c.vaultSubmitted).toEqual([]);
    expect(c.gateSeen).toEqual([]);
  });

  it("Given only a vault request open, When bare digits arrive, Then the channel lets them pass and the vault takes them (as today)", async () => {
    const c = chain({ channelOpen: [], vaultOpen: ["KQE"] });
    c.screen.partition([msg(CODE)], SELF);
    await c.channel.flush();
    expect(c.channel.submitted).toEqual([]);
    expect(c.vaultSubmitted).toEqual([{ shortCode: "KQE", code: CODE }]);
  });

  it("Given a channel request and nothing else, When bare digits arrive, Then the channel takes them and the vault does not", async () => {
    const c = chain();
    c.screen.partition([msg(CODE)], SELF);
    await c.channel.flush();
    expect(c.channel.submitted).toEqual([{ shortCode: "TMS", code: CODE }]);
    expect(c.vaultSubmitted).toEqual([]);
  });

  it("Given ordinary chat, When screened, Then it reaches the gate screen untouched", () => {
    const c = chain({ vaultOpen: ["KQE"] });
    c.screen.partition([msg("good morning")], SELF);
    expect(c.gateSeen).toEqual(["good morning"]);
  });
});
