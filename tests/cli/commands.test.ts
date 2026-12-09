import { describe, expect, it } from "vitest";
import { WaError } from "../../src/core/types.js";
import { createHarness } from "../helpers/cli-harness.js";
import { CHAT_JID, FakeWaApi, GROUP_JID, makeChat, makeMessage, NOW } from "../helpers/fake-api.js";

describe("read commands", () => {
  it("Given chats, When `wa chats`, Then a table with relative times and unread counts is printed", async () => {
    const h = createHarness();

    const r = await h.run("chats");

    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^CHAT\s+JID\s+UNREAD\s+LAST\s+FLAGS\s+PREVIEW/);
    expect(r.out).toContain("Maria");
    expect(r.out).toContain("1m ago");
    expect(r.err).toBe("");
  });

  it("Given --json, When `wa chats --unread -n 5 -q ma`, Then the API gets the filters and stdout is the raw page", async () => {
    const h = createHarness();

    const r = await h.run("chats", "--unread", "-n", "5", "-q", "ma", "--kind", "group", "--json");

    expect(h.api.calls[0]).toEqual(["listChats", { limit: 5, unreadOnly: true, kind: "group", query: "ma" }]);
    const json = JSON.parse(r.out);
    expect(Object.keys(json).sort()).toEqual(["items", "nextCursor"]);
    expect(Object.keys(json.items[0]).sort()).toEqual(
      [
        "archived",
        "jid",
        "kind",
        "lastMessageAt",
        "lastMessagePreview",
        "mutedUntil",
        "name",
        "pinned",
        "unreadCount",
      ].sort(),
    );
  });

  it("Given an invalid --kind, When `wa chats`, Then exit 2 and nothing is called", async () => {
    const h = createHarness();

    const r = await h.run("chats", "--kind", "bogus");

    expect(r.code).toBe(2);
    expect(r.err).toContain("--kind must be");
    expect(h.api.calls).toEqual([]);
  });

  it("Given messages newest-first, When `wa messages`, Then they print oldest-first with ids", async () => {
    const api = new FakeWaApi();
    api.overrides.set("listMessages", {
      items: [
        makeMessage({ id: "B", timestamp: NOW - 1000, text: "second", seq: 2 }),
        makeMessage({ id: "A", timestamp: NOW - 5000, text: "first", seq: 1, fromMe: true }),
      ],
      nextCursor: null,
    });
    const h = createHarness({ api });

    const r = await h.run("messages", "Maria", "-n", "10", "--after", "2h");

    expect(r.out.indexOf("first")).toBeLessThan(r.out.indexOf("second"));
    expect(r.out).toContain("me: first  #A");
    expect(api.calls[0]).toEqual(["listMessages", { chat: "Maria", limit: 10, after: NOW - 2 * 3_600_000 }]);
  });

  it("Given conflicting flags, When `wa messages --from-me --from-others`, Then exit 2", async () => {
    const h = createHarness();

    const r = await h.run("messages", "Maria", "--from-me", "--from-others");

    expect(r.code).toBe(2);
    expect(h.api.calls).toEqual([]);
  });

  it("Given --from-others, When `wa messages`, Then fromMe=false is sent", async () => {
    const h = createHarness();

    await h.run("messages", "Maria", "--from-others");

    expect(h.api.calls[0]?.[1]).toMatchObject({ fromMe: false });
  });

  it("Given a page cursor, When `wa messages --cursor`, Then it is sent as cursor and the next one is printed", async () => {
    const h = createHarness();
    h.api.overrides.set("listMessages", { items: [], nextCursor: "abc123" });

    const r = await h.run("messages", "Maria", "--cursor", "xyz");

    expect(h.api.calls[0]?.[1]).toMatchObject({ cursor: "xyz" });
    expect(r.out).toContain("wa messages Maria --cursor abc123");
  });

  it("Given new messages, When `wa new --since-seq 5` and `wa wait --timeout 20`, Then cursor is printed and timeout converted to ms", async () => {
    const h = createHarness();

    const fresh = await h.run("new", "--since-seq", "5", "--include-mine");
    const waited = await h.run("wait", "--chat", "Maria", "--timeout", "20");

    expect(fresh.out).toContain("cursor: 8");
    expect(h.api.calls[0]).toEqual(["getNewMessages", { sinceSeq: 5, includeFromMe: true }]);
    expect(h.api.calls[1]).toEqual(["waitForMessages", { chat: "Maria", timeoutMs: 20000 }]);
    expect(waited.out).toContain("(no messages)");
  });

  it("Given --timeout above 55, When `wa wait`, Then exit 2", async () => {
    const h = createHarness();

    const r = await h.run("wait", "--timeout", "90");

    expect(r.code).toBe(2);
  });

  it("Given contacts, groups and numbers, When listing, Then each prints a table", async () => {
    const h = createHarness();

    const contacts = await h.run("contacts", "mar");
    const groups = await h.run("groups");
    const check = await h.run("check", "+55 11 99999-0000", "5511988887777");

    expect(contacts.out).toContain("Maria");
    expect(groups.out).toContain("Family");
    expect(groups.out).toContain(GROUP_JID);
    expect(check.out).toContain("yes");
    expect(h.api.calls.find(([m]) => m === "checkNumbers")?.[1]).toEqual([
      "+55 11 99999-0000",
      "5511988887777",
    ]);
  });

  it("Given a media message, When `wa media download`, Then the saved path is shown", async () => {
    const h = createHarness();

    const r = await h.run("media", "download", "Maria", "M1");

    expect(r.out).toContain("/tmp/media/a.jpg");
    expect(h.api.calls[0]).toEqual(["downloadMedia", { chat: "Maria", messageId: "M1" }]);
  });

  it("Given the chat command, When `wa chat Maria --json`, Then the chat is returned as JSON", async () => {
    const api = new FakeWaApi();
    api.overrides.set("getChat", makeChat({ name: "Zed" }));
    const h = createHarness({ api });

    const r = await h.run("chat", "Maria", "--json");

    expect(JSON.parse(r.out).name).toBe("Zed");
  });

  it("Given a search, When `wa search`, Then it filters by chat and limit", async () => {
    const h = createHarness();

    await h.run("search", "invoice", "--chat", "Maria", "-n", "3");

    expect(h.api.calls[0]).toEqual(["searchMessages", { query: "invoice", chat: "Maria", limit: 3 }]);
  });
});

describe("low-risk actions", () => {
  it.each([
    [
      ["read", "Maria"],
      ["markRead", { chat: "Maria" }],
    ],
    [
      ["read", "Maria", "M1", "M2"],
      ["markRead", { chat: "Maria", messageIds: ["M1", "M2"] }],
    ],
    [
      ["react", "Maria", "M1", "👍"],
      ["react", { chat: "Maria", messageId: "M1", emoji: "👍" }],
    ],
    [
      ["react", "Maria", "M1", ""],
      ["react", { chat: "Maria", messageId: "M1", emoji: "" }],
    ],
    [
      ["star", "Maria", "M1"],
      ["star", { chat: "Maria", messageId: "M1", starred: true }],
    ],
    [
      ["star", "Maria", "M1", "--off"],
      ["star", { chat: "Maria", messageId: "M1", starred: false }],
    ],
    [
      ["pin", "Maria"],
      ["pinChat", { chat: "Maria", pinned: true }],
    ],
    [
      ["pin", "Maria", "--off"],
      ["pinChat", { chat: "Maria", pinned: false }],
    ],
    [
      ["mute", "Maria", "--for", "1d"],
      ["muteChat", { chat: "Maria", durationMs: 86_400_000 }],
    ],
    [
      ["mute", "Maria", "--off"],
      ["muteChat", { chat: "Maria", durationMs: null }],
    ],
    [
      ["archive", "Maria"],
      ["archiveChat", { chat: "Maria", archived: true }],
    ],
    [
      ["typing", "Maria"],
      ["setTyping", { chat: "Maria", state: "composing" }],
    ],
    [
      ["typing", "Maria", "recording"],
      ["setTyping", { chat: "Maria", state: "recording" }],
    ],
  ] as const)("Given `wa %j`, Then the API receives %j", async (argv, expected) => {
    const h = createHarness();

    const r = await h.run(...argv);

    expect(r.code).toBe(0);
    expect(h.api.calls[0]).toEqual(expected);
  });

  it("Given bad durations and states, When muting or typing, Then exit 2", async () => {
    const h = createHarness();

    const mute = await h.run("mute", "Maria", "--for", "soon");
    const typing = await h.run("typing", "Maria", "dancing");

    expect(mute.code).toBe(2);
    expect(typing.code).toBe(2);
    expect(h.api.calls).toEqual([]);
  });
});

describe("send commands", () => {
  it("Given a sent text, When `wa send text`, Then the id is reported", async () => {
    const h = createHarness();

    const r = await h.run("send", "text", "Maria", "hello", "--reply-to", "M0");

    expect(r.code).toBe(0);
    expect(r.out).toContain("Sent to");
    expect(r.out).toContain("NEWMSG");
    expect(h.api.calls[0]).toEqual(["sendText", { chat: "Maria", text: "hello", replyToMessageId: "M0" }]);
  });

  it("Given dry-run, When sending, Then the output says it was NOT sent", async () => {
    const api = new FakeWaApi();
    api.overrides.set("sendText", { outcome: "dry_run", messageId: null, chatJid: CHAT_JID, timestamp: 1 });
    const h = createHarness({ api });

    const r = await h.run("send", "text", "Maria", "hello");

    expect(r.out).toContain("NOT sent");
  });

  it("Given `-` as text, When `wa send text`, Then the text is read from stdin", async () => {
    const h = createHarness();
    h.stdin.text = "from a pipe\n";

    await h.run("send", "text", "Maria", "-");

    expect(h.api.calls[0]?.[1]).toMatchObject({ text: "from a pipe" });
  });

  it("Given empty stdin, When `wa send text Maria -`, Then exit 2", async () => {
    const h = createHarness();

    const r = await h.run("send", "text", "Maria", "-");

    expect(r.code).toBe(2);
  });

  it("Given a file, When `wa send media`, Then the kind is inferred from the extension and the path made absolute", async () => {
    const h = createHarness();

    await h.run("send", "media", "Maria", "./photo.JPG", "--caption", "hi");
    await h.run("send", "media", "Maria", "/tmp/doc.pdf");
    await h.run("send", "media", "Maria", "/tmp/note.ogg", "--kind", "voice");

    expect(h.api.calls[0]?.[1]).toEqual({
      chat: "Maria",
      kind: "image",
      path: expect.stringMatching(/^\/.*photo\.JPG$/),
      caption: "hi",
    });
    expect(h.api.calls[1]?.[1]).toMatchObject({ kind: "document" });
    expect(h.api.calls[2]?.[1]).toMatchObject({ kind: "voice" });
  });

  it("Given a bad media kind, When `wa send media --kind x`, Then exit 2", async () => {
    const h = createHarness();

    const r = await h.run("send", "media", "Maria", "/tmp/a.jpg", "--kind", "gif");

    expect(r.code).toBe(2);
  });

  it("Given location, contact and poll, When sent, Then the inputs are shaped correctly", async () => {
    const h = createHarness();

    await h.run("send", "location", "Maria", "-23.55", "-46.63", "--name", "Office");
    await h.run("send", "contact", "Maria", "Alice", "+5511900000000");
    await h.run("send", "poll", "Family", "Dinner?", "Pizza", "Sushi", "--multiple");

    expect(h.api.calls).toEqual([
      ["sendLocation", { chat: "Maria", latitude: -23.55, longitude: -46.63, name: "Office" }],
      ["sendContact", { chat: "Maria", contacts: [{ displayName: "Alice", phone: "+5511900000000" }] }],
      [
        "sendPoll",
        { chat: "Family", question: "Dinner?", options: ["Pizza", "Sushi"], multipleAnswers: true },
      ],
    ]);
  });

  it("Given a non-numeric latitude, When `wa send location`, Then exit 2", async () => {
    const h = createHarness();

    const r = await h.run("send", "location", "Maria", "north", "10");

    expect(r.code).toBe(2);
  });

  it("Given reply, forward and edit, Then they map to the API", async () => {
    const h = createHarness();

    await h.run("reply", "Maria", "M1", "ok");
    await h.run("forward", "Maria", "M1", "Family");
    await h.run("edit", "Maria", "M1", "fixed");

    expect(h.api.calls).toEqual([
      ["sendText", { chat: "Maria", text: "ok", replyToMessageId: "M1" }],
      ["forwardMessage", { chat: "Maria", messageId: "M1", toChat: "Family" }],
      ["editMessage", { chat: "Maria", messageId: "M1", text: "fixed" }],
    ]);
  });
});

describe("drafts", () => {
  it("Given text, When `wa draft create text`, Then createDraft receives the discriminated payload", async () => {
    const h = createHarness();

    const r = await h.run("draft", "create", "text", "Maria", "see you");

    expect(h.api.calls[0]).toEqual([
      "createDraft",
      { type: "text", input: { chat: "Maria", text: "see you" } },
    ]);
    expect(r.out).toContain("draft-1");
    expect(r.out).toContain("wa draft confirm draft-1");
  });

  it("Given drafts, When `wa draft list`, Then a table is printed", async () => {
    const h = createHarness();

    const r = await h.run("draft", "list");

    expect(r.out).toMatch(/^ID\s+STATUS\s+KIND/);
    expect(r.out).toContain("pending");
  });

  it("Given a draft, When confirming non-interactively without --yes, Then exit 2 and nothing is sent", async () => {
    const h = createHarness();

    const r = await h.run("draft", "confirm", "draft-1");

    expect(r.code).toBe(2);
    expect(h.api.calls).toEqual([]);
  });

  it("Given --yes, When confirming and discarding, Then the API is called", async () => {
    const h = createHarness();

    const confirm = await h.run("draft", "confirm", "draft-1", "--yes");
    const discard = await h.run("draft", "discard", "draft-1");

    expect(confirm.out).toContain("Sent to");
    expect(discard.out).toContain("discarded");
    expect(h.api.calls.map(([m]) => m)).toEqual(["confirmDraft", "discardDraft"]);
  });
});

describe("confirmation of destructive commands", () => {
  const destructive: [string, string[], string][] = [
    ["delete", ["delete", "Maria", "M1"], "deleteMessage"],
    ["logout", ["logout"], "logout"],
    ["group leave", ["group", "leave", "Family"], "leaveGroup"],
    ["group remove", ["group", "remove", "Family", "5511999990000"], "updateGroupParticipants"],
    ["draft confirm", ["draft", "confirm", "draft-1"], "confirmDraft"],
  ];

  it.each(destructive)(
    "Given non-interactive stdin, When `wa %s` has no --yes, Then exit 2 with a hint and no API call",
    async (_n, argv) => {
      const h = createHarness({ interactive: false });

      const r = await h.run(...argv);

      expect(r.code).toBe(2);
      expect(r.err).toContain("--yes");
      expect(h.api.calls).toEqual([]);
    },
  );

  it.each(destructive)(
    "Given --yes, When `wa %s`, Then it runs without prompting",
    async (_n, argv, method) => {
      const h = createHarness({ interactive: false });

      const r = await h.run(...argv, "--yes");

      expect(r.code).toBe(0);
      expect(h.prompts).toEqual([]);
      expect(h.api.calls[0]?.[0]).toBe(method);
    },
  );

  it.each(destructive)(
    "Given a TTY and the user answers no, When `wa %s`, Then it aborts with exit 2",
    async (_n, argv) => {
      const h = createHarness({ interactive: true });
      h.answers.push(false);

      const r = await h.run(...argv);

      expect(r.code).toBe(2);
      expect(r.err).toContain("Aborted");
      expect(h.prompts).toHaveLength(1);
      expect(h.api.calls).toEqual([]);
    },
  );

  it.each(destructive)(
    "Given a TTY and the user answers yes, When `wa %s`, Then it runs",
    async (_n, argv, method) => {
      const h = createHarness({ interactive: true });
      h.answers.push(true);

      const r = await h.run(...argv);

      expect(r.code).toBe(0);
      expect(h.api.calls[0]?.[0]).toBe(method);
    },
  );

  it("Given --everyone, When `wa delete`, Then forEveryone is true and the prompt says EVERYONE", async () => {
    const h = createHarness({ interactive: true });
    h.answers.push(true);

    await h.run("delete", "Maria", "M1", "--everyone");

    expect(h.prompts[0]).toContain("EVERYONE");
    expect(h.api.calls[0]).toEqual(["deleteMessage", { chat: "Maria", messageId: "M1", forEveryone: true }]);
  });
});

describe("groups", () => {
  it("Given a group, When `wa group Family` (default subcommand) and `wa group info`, Then the info is rendered", async () => {
    const h = createHarness();

    const implicit = await h.run("group", "Family");
    const explicit = await h.run("group", "info", "Family");

    expect(implicit.out).toContain("Participants (2)");
    expect(implicit.out).toBe(explicit.out);
    expect(h.api.calls.map(([m]) => m)).toEqual(["getGroupInfo", "getGroupInfo"]);
  });

  it("Given admin commands, When run, Then they map to the API", async () => {
    const h = createHarness();

    await h.run("group", "create", "Trip", "5511999990000", "5511988887777");
    await h.run("group", "add", "Trip", "5511977776666");
    await h.run("group", "promote", "Trip", "5511977776666");
    await h.run("group", "demote", "Trip", "5511977776666");
    await h.run("group", "rename", "Trip", "Trip 2");
    await h.run("group", "describe", "Trip", "About");
    const invite = await h.run("group", "invite", "Trip");

    expect(h.api.calls).toEqual([
      ["createGroup", { subject: "Trip", participants: ["5511999990000", "5511988887777"] }],
      ["updateGroupParticipants", { chat: "Trip", participants: ["5511977776666"], action: "add" }],
      ["updateGroupParticipants", { chat: "Trip", participants: ["5511977776666"], action: "promote" }],
      ["updateGroupParticipants", { chat: "Trip", participants: ["5511977776666"], action: "demote" }],
      ["updateGroup", { chat: "Trip", subject: "Trip 2" }],
      ["updateGroup", { chat: "Trip", description: "About" }],
      ["getGroupInviteLink", { chat: "Trip" }],
    ]);
    expect(invite.out.trim()).toBe("https://chat.whatsapp.com/ABCDEF");
  });
});

describe("session commands", () => {
  it("Given a connection, When `wa status`, Then key facts are shown; --json returns the raw status", async () => {
    const h = createHarness();

    const human = await h.run("status");
    const json = await h.run("status", "--json");

    expect(human.out).toMatch(/State:\s+connected/);
    expect(human.out).toContain("Policy mode");
    expect(JSON.parse(json.out)).toMatchObject({
      state: "connected",
      mode: "readonly",
      accountPhone: "5511988887777",
    });
  });

  it("Given a QR, When `wa login`, Then the QR is shown and the command waits until the link succeeds", async () => {
    const api = new FakeWaApi();
    const states = ["awaiting_login", "connected"] as const;
    const status = api.status;
    api.status = async () => ({
      ...(await status()),
      state: states[Math.min(api.calls.filter(([m]) => m === "status").length - 1, 1)] ?? "connected",
    });
    const h = createHarness({ api });

    const r = await h.run("login");

    expect(r.code).toBe(0);
    expect(r.out).toContain("##ASCII-QR##");
    expect(r.out).toContain("Connected as 5511988887777");
  });

  it("Given --json, When `wa login`, Then it prints the login result once and does not wait", async () => {
    const h = createHarness();

    const r = await h.run("login", "--json");

    expect(JSON.parse(r.out)).toMatchObject({ state: "awaiting_login", qrAscii: "##ASCII-QR##" });
    expect(h.api.calls.map(([m]) => m)).toEqual(["login"]);
  });

  it("Given --phone, When `wa login`, Then the pairing code is displayed", async () => {
    const api = new FakeWaApi();
    api.overrides.set("login", {
      state: "connected",
      qr: null,
      qrAscii: null,
      qrPngPath: null,
      pairingCode: null,
      message: "ok",
    });
    const h = createHarness({ api });

    const r = await h.run("login", "--phone", "5511988887777");

    expect(api.calls[0]).toEqual(["login", { phone: "5511988887777" }]);
    expect(r.out).toContain("Already connected");
  });

  it("Given nobody scans, When `wa login --timeout 4`, Then exit 1 with a retry hint", async () => {
    const api = new FakeWaApi();
    api.status = async () => ({ ...(await new FakeWaApi().status()), state: "awaiting_login" });
    const h = createHarness({ api });

    const r = await h.run("login", "--timeout", "4");

    expect(r.code).toBe(1);
    expect(r.err).toContain("Timed out");
    expect(r.err).toContain("wa login");
  });

  it("Given a refreshed QR while waiting, Then the new QR is printed", async () => {
    const api = new FakeWaApi();
    let calls = 0;
    api.login = async () => {
      calls += 1;
      return {
        state: "awaiting_login",
        qr: `qr-${calls}`,
        qrAscii: `ASCII-${calls}`,
        qrPngPath: null,
        pairingCode: null,
        message: "scan",
      };
    };
    let polls = 0;
    api.status = async () => ({
      ...(await new FakeWaApi().status()),
      state: ++polls >= 3 ? "connected" : "awaiting_login",
    });
    const h = createHarness({ api });

    const r = await h.run("login");

    expect(r.out).toContain("ASCII-1");
    expect(r.out).toContain("refreshed");
    expect(r.out).toContain("ASCII-2");
  });

  it("Given --yes, When `wa logout`, Then the session is unlinked", async () => {
    const h = createHarness();

    const r = await h.run("logout", "--yes");

    expect(r.out).toContain("Logged out");
    expect(h.api.calls).toEqual([["logout", undefined]]);
  });

  it("Given --purge-data, When `wa logout --yes --purge-data`, Then the API is asked to erase local data", async () => {
    const h = createHarness();

    const r = await h.run("logout", "--yes", "--purge-data");

    expect(r.out).toContain("local chats and messages were erased");
    expect(h.api.calls).toEqual([["logout", { purgeData: true }]]);
  });

  it("Given --purge-data and a non-interactive terminal, When `wa logout --purge-data` has no --yes, Then it is refused naming the data loss", async () => {
    const h = createHarness({ interactive: false });

    const r = await h.run("logout", "--purge-data");

    expect(r.code).toBe(2);
    expect(r.err).toContain("erase");
    expect(h.api.calls).toEqual([]);
  });
});

describe("audit, policy and mcp", () => {
  it("Given audit entries, When `wa audit -n 5`, Then a table without message content is printed", async () => {
    const h = createHarness();

    const r = await h.run("audit", "-n", "5");

    expect(h.api.calls[0]).toEqual(["listAudit", { limit: 5 }]);
    expect(r.out).toMatch(/^#\s+TIME\s+ACTOR\s+ACTION/);
    expect(r.out).toContain("denied");
  });

  it("Given the config, When `wa policy show`, Then it explains an empty allowlist; --json is the raw policy", async () => {
    const h = createHarness();

    const human = await h.run("policy", "show");
    const json = await h.run("policy", "show", "--json");

    expect(human.out).toContain("nobody can receive messages");
    expect(human.out).toContain("/tmp/wa/config.json");
    expect(JSON.parse(json.out)).toMatchObject({ mode: "readonly", allowGroups: false });
  });

  it("Given valid settings, When `wa policy set`, Then values are coerced and nested keys become nested patches", async () => {
    const h = createHarness();

    await h.run("policy", "set", "mode", "draft");
    await h.run("policy", "set", "dryRun", "on");
    await h.run("policy", "set", "rateLimits.perMinute", "3");
    await h.run("policy", "set", "rateLimits.jitterMinMs", "0");
    await h.run("policy", "set", "allowedRecipients", "5511999990000,5511988887777");

    expect(h.policyState.updates).toEqual([
      { mode: "draft" },
      { dryRun: true },
      { rateLimits: { perMinute: 3 } },
      { rateLimits: { jitterMinMs: 0 } },
      { allowedRecipients: ["5511999990000", "5511988887777"] },
    ]);
  });

  it.each([
    [["policy", "set", "mode", "yolo"], "mode must be one of"],
    [["policy", "set", "dryRun", "maybe"], "true or false"],
    [["policy", "set", "rateLimits.perMinute", "-1"], "non-negative integer"],
    [["policy", "set", "nope", "1"], "Unknown policy setting"],
  ])("Given the invalid `wa %j`, Then exit 2 and the config is untouched", async (argv, message) => {
    const h = createHarness();

    const r = await h.run(...argv);

    expect(r.code).toBe(2);
    expect(r.err).toContain(message);
    expect(h.policyState.updates).toEqual([]);
  });

  it("Given a validation error from the config layer, When `wa policy set`, Then it is shown with exit 2", async () => {
    const h = createHarness();
    h.deps.policy.update = async () => {
      throw new WaError("INVALID_INPUT", "policy.rateLimits.jitterMaxMs: must be >= jitterMinMs");
    };

    const r = await h.run("policy", "set", "rateLimits.jitterMinMs", "9999");

    expect(r.code).toBe(2);
    expect(r.err).toContain("jitterMaxMs");
  });

  it("Given allow and disallow, When used, Then the allowlist is merged without duplicates and entries removed", async () => {
    const h = createHarness();

    await h.run("policy", "allow", "5511999990000", "5511988887777");
    await h.run("policy", "allow", "5511999990000");
    const removed = await h.run("policy", "disallow", "5511999990000");

    expect(h.policyState.current.allowedRecipients).toEqual(["5511988887777"]);
    expect(removed.out).toContain("Allowlist now: 5511988887777");
    expect(removed.out).toContain("Applied to the running daemon");
  });

  it("Given the daemon is down, When the policy changes, Then the output says it applies on start", async () => {
    const h = createHarness();
    h.policyState.reloaded = false;

    const r = await h.run("policy", "set", "mode", "interact");

    expect(r.out).toContain("applies when it starts");
  });

  it("Given a built launch, When `wa mcp`, Then ready-to-paste snippets for the three clients are printed", async () => {
    const h = createHarness();

    const r = await h.run("mcp");

    expect(r.out).toContain("claude mcp add wa -- node /opt/wa/dist/mcp/main.js");
    expect(r.out).toContain("# Claude Desktop");
    expect(r.out).toContain("# Cursor");
    expect(r.out).not.toContain("npx tsx");
  });

  it("Given --json --client cursor, When `wa mcp`, Then one bundle with valid JSON config is returned", async () => {
    const h = createHarness();

    const r = await h.run("mcp", "--client", "cursor", "--json");

    const bundles = JSON.parse(r.out);
    expect(bundles).toHaveLength(1);
    expect(JSON.parse(bundles[0].snippet)).toEqual({
      mcpServers: { wa: { command: "node", args: ["/opt/wa/dist/mcp/main.js"] } },
    });
  });

  it("Given a custom home, When `wa mcp`, Then WA_AGENT_HOME is propagated in every snippet", async () => {
    const h = createHarness();
    h.deps.mcp = { ...h.deps.mcp, home: "/data/wa home" };

    const r = await h.run("mcp");

    expect(r.out).toContain("--env 'WA_AGENT_HOME=/data/wa home'");
    expect(r.out).toContain('"WA_AGENT_HOME": "/data/wa home"');
  });

  it("Given an unknown client, When `wa mcp --client vim`, Then exit 2", async () => {
    const h = createHarness();

    const r = await h.run("mcp", "--client", "vim");

    expect(r.code).toBe(2);
  });
});

describe("daemon and doctor", () => {
  it("Given the daemon controls, When start/stop/restart/status/logs run, Then each calls the control", async () => {
    const h = createHarness();

    const start = await h.run("daemon", "start");
    const stop = await h.run("daemon", "stop");
    await h.run("daemon", "restart");
    const status = await h.run("daemon", "status", "--json");
    const logs = await h.run("daemon", "logs", "-n", "20");

    expect(start.out).toContain("Daemon started (pid 4242)");
    expect(stop.out).toContain("Daemon stopped");
    expect(JSON.parse(status.out)).toMatchObject({ running: true, pid: 4242 });
    expect(logs.out).toContain("line two");
    expect(h.daemonCalls).toEqual(["start", "stop", "stop", "start", "status", "logs:20"]);
    expect(h.api.calls).toEqual([]);
  });

  it("Given the hidden entry, When `wa daemon run`, Then the daemon runs in this process and the help hides it", async () => {
    const h = createHarness();

    const help = await h.run("daemon", "--help");
    await h.run("daemon", "run");

    expect(help.out).not.toMatch(/\brun\b.*internal/i);
    expect(help.out).toContain("start");
    expect(h.daemonCalls).toContain("run");
  });

  it("Given a healthy environment, When `wa doctor`, Then all checks pass with exit 0", async () => {
    const h = createHarness();

    const r = await h.run("doctor");

    expect(r.code).toBe(0);
    expect(r.out).toContain("[ok  ] Node.js: v25.0.0");
    expect(r.out).toContain("WhatsApp session: connected");
  });

  it("Given a failing check, When `wa doctor`, Then exit 1 and the fix is shown", async () => {
    const h = createHarness();
    h.deps.doctorEnv.nodeVersion = "v20.1.0";

    const r = await h.run("doctor");

    expect(r.code).toBe(1);
    expect(r.out).toContain("[FAIL] Node.js");
    expect(r.out).toContain("Install Node 24");
  });
});

describe("errors and exit codes", () => {
  it("Given a policy denial, When any command fails, Then exit 3 with the explanation and how to change the policy", async () => {
    const h = createHarness();
    h.api.policyDenied("sendText");

    const r = await h.run("send", "text", "Maria", "hi");

    expect(r.code).toBe(3);
    expect(r.err).toContain("error:");
    expect(r.err).toContain("policy.mode");
    expect(r.err).toContain("wa policy set mode");
  });

  it.each([
    ["NOT_CONNECTED", 4],
    ["LOGGED_OUT", 4],
    ["INVALID_INPUT", 2],
    ["NOT_FOUND", 1],
    ["AMBIGUOUS_CHAT", 1],
    ["RATE_LIMITED", 1],
    ["DRIVER_ERROR", 1],
    ["INTERNAL", 1],
  ] as const)("Given a %s error, Then the exit code is %i", async (code, exit) => {
    const h = createHarness();
    h.api.failWith("getChat", new WaError(code, "boom"));

    const r = await h.run("chat", "x");

    expect(r.code).toBe(exit);
    expect(r.err).toContain("error: boom");
  });

  it("Given an unreachable daemon, When a command needs it, Then exit 4 with the start hint", async () => {
    const h = createHarness();
    h.api.failWith("status", new WaError("NOT_CONNECTED", "no daemon", { reason: "daemon_unreachable" }));

    const r = await h.run("status");

    expect(r.code).toBe(4);
    expect(r.err).toContain("wa daemon start");
  });

  it("Given a raw connection error, When a command fails, Then it is also exit 4", async () => {
    const h = createHarness();
    h.api.failWith("status", Object.assign(new Error("x"), { code: "ECONNREFUSED" }));

    const r = await h.run("status");

    expect(r.code).toBe(4);
  });

  it("Given --json, When a command fails, Then stderr is a JSON error and stdout stays empty", async () => {
    const h = createHarness();
    h.api.policyDenied("sendText");

    const r = await h.run("send", "text", "Maria", "hi", "--json");

    expect(r.out).toBe("");
    expect(JSON.parse(r.err)).toMatchObject({ error: { code: "POLICY_DENIED" } });
  });

  it("Given an unexpected exception, When a command fails, Then exit 1", async () => {
    const h = createHarness();
    h.api.failWith("status", new TypeError("kaboom"));

    const r = await h.run("status");

    expect(r.code).toBe(1);
    expect(r.err).toContain("kaboom");
  });

  it("Given usage mistakes, Then exit 2: unknown command, missing argument, unknown option, no command", async () => {
    const h = createHarness();

    const unknown = await h.run("frobnicate");
    const missing = await h.run("messages");
    const option = await h.run("chats", "--nope");
    const none = await h.run();
    const group = await h.run("daemon");

    expect([unknown.code, missing.code, option.code, none.code, group.code]).toEqual([2, 2, 2, 2, 2]);
    expect(unknown.err).toContain("unknown command");
    expect(h.api.calls).toEqual([]);
  });

  it("Given --help and --version, Then exit 0 with examples and the version", async () => {
    const h = createHarness();

    const help = await h.run("send", "text", "--help");
    const top = await h.run("--help");
    const version = await h.run("--version");

    expect(help.code).toBe(0);
    expect(help.out).toContain("Examples:");
    expect(top.out).toContain("Exit codes:");
    expect(version.out.trim()).toBe("9.9.9");
  });
});
