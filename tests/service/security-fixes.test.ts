import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PolicyConfig, WaError } from "../../src/core/types.js";
import { createEnginePolicy } from "../../src/daemon/engine-policy.js";
import { ReloadablePolicy } from "../../src/daemon/reloadable-policy.js";
import { defaultPolicyConfig } from "../../src/policy/index.js";
import { WaService } from "../../src/service/wa-service.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { FakeDriver } from "../helpers/fake-driver.js";
import { ALLOWED_JID, createHarness, GROUP_JID, type Harness, OTHER_JID } from "../helpers/harness.js";

let h: Harness;
const cleanups: (() => void)[] = [];
afterEach(() => {
  h?.cleanup();
  h = undefined as unknown as Harness;
  for (const fn of cleanups.splice(0)) fn();
});

const FAST_LIMITS = {
  perMinute: 2,
  perHour: 60,
  perDay: 300,
  perChatPerMinute: 10,
  interactionsPerMinute: 30,
  jitterMinMs: 0,
  jitterMaxMs: 0,
};

function build(policy: Partial<PolicyConfig> = {}): Harness {
  const harness = createHarness({
    policy: {
      mode: "send",
      allowedRecipients: [ALLOWED_JID, GROUP_JID],
      allowGroups: true,
      groupSendConfirmation: "off",
      ...policy,
    },
  });
  harness.store.upsertGroups([
    {
      jid: GROUP_JID,
      subject: "Team",
      description: null,
      ownerJid: null,
      createdAt: null,
      announce: false,
      restrict: false,
      participants: [],
    },
  ]);
  harness.driver.emit({
    type: "chats_upsert",
    chats: [
      { jid: ALLOWED_JID, kind: "user", name: "Alice" },
      { jid: GROUP_JID, kind: "group", name: "Team" },
    ] as never,
  });
  return harness;
}

async function rejection(promise: Promise<unknown>): Promise<WaError> {
  try {
    await promise;
  } catch (error) {
    return error as WaError;
  }
  throw new Error("expected a rejection");
}

describe("M3: group invite link obeys allowGroups and the allowlist", () => {
  it("given allowGroups false, when requesting the invite link, then POLICY_DENIED and the driver is untouched", async () => {
    h = build({ allowGroups: false });
    const error = await rejection(h.service.getGroupInviteLink({ chat: GROUP_JID }));
    expect(error.code).toBe("POLICY_DENIED");
    expect(h.driver.callsTo("groupInviteCode")).toHaveLength(0);
    expect(h.store.listAudit(1)[0]).toMatchObject({ action: "group_invite_link", outcome: "denied" });
  });

  it("given a group outside the allowlist, when requesting the invite link, then POLICY_DENIED", async () => {
    h = build({ allowedRecipients: [ALLOWED_JID] });
    const error = await rejection(h.service.getGroupInviteLink({ chat: GROUP_JID }));
    expect(error.code).toBe("POLICY_DENIED");
    expect(h.driver.callsTo("groupInviteCode")).toHaveLength(0);
  });

  it("given an allowlisted group and allowGroups, when requesting the invite link, then it works in send mode only", async () => {
    h = build();
    await expect(h.service.getGroupInviteLink({ chat: GROUP_JID })).resolves.toMatchObject({
      url: expect.stringContaining("https://chat.whatsapp.com/"),
    });
    const draft = build({ mode: "draft" });
    await expect(draft.service.getGroupInviteLink({ chat: GROUP_JID })).rejects.toMatchObject({
      code: "POLICY_DENIED",
    });
    draft.cleanup();
  });
});

describe("L2: group administration counts toward the durable rate limit", () => {
  it("given perMinute 2, when updating a group three times, then the third is RATE_LIMITED", async () => {
    h = build({ rateLimits: FAST_LIMITS });
    await h.service.updateGroup({ chat: GROUP_JID, subject: "A" });
    await h.service.updateGroup({ chat: GROUP_JID, description: "B" });
    const error = await rejection(h.service.updateGroup({ chat: GROUP_JID, subject: "C" }));
    expect(error.code).toBe("RATE_LIMITED");
    expect(h.driver.callsTo("groupUpdate")).toHaveLength(2);
  });

  it("given perMinute 2, when mixing a send, a participants change and a leave, then the shared budget is spent", async () => {
    h = build({ rateLimits: FAST_LIMITS });
    await h.service.sendText({ chat: ALLOWED_JID, text: "hi" });
    await h.service.updateGroupParticipants({
      chat: GROUP_JID,
      participants: ["5511999990001"],
      action: "add",
    });
    await expect(h.service.leaveGroup({ chat: GROUP_JID })).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(h.driver.callsTo("groupLeave")).toHaveLength(0);
  });

  it("given group admin actions, when auditing, then every action name starts with send_group_ (counted by countSends)", async () => {
    h = build();
    await h.service.createGroup({ subject: "G", participants: ["5511999990001"] });
    await h.service.updateGroupParticipants({
      chat: GROUP_JID,
      participants: ["5511999990001"],
      action: "add",
    });
    await h.service.updateGroup({ chat: GROUP_JID, subject: "N" });
    await h.service.leaveGroup({ chat: GROUP_JID });
    const actions = h.store.listAudit(10).map((a) => a.action);
    expect(actions.sort()).toEqual([
      "send_group_create",
      "send_group_leave",
      "send_group_participants",
      "send_group_update",
    ]);
    expect(h.store.countSends(0)).toBe(4);
  });

  it("given a create-group call, when the budget is spent, then group creation is RATE_LIMITED too", async () => {
    h = build({ rateLimits: { ...FAST_LIMITS, perMinute: 1 } });
    await h.service.createGroup({ subject: "G", participants: ["5511999990001"] });
    await expect(
      h.service.createGroup({ subject: "G2", participants: ["5511999990001"] }),
    ).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });
});

describe("L1: concurrent draft confirmation sends at most once", () => {
  it("given a text draft, when three confirmations race, then exactly one sends", async () => {
    h = build({ mode: "draft" });
    const draft = await h.service.createDraft({ type: "text", input: { chat: ALLOWED_JID, text: "once" } });
    const results = await Promise.allSettled(
      [1, 2, 3].map(() => h.service.confirmDraft({ draftId: draft.id })),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(h.driver.callsTo("sendText")).toHaveLength(1);
    for (const r of results.filter((r) => r.status === "rejected")) {
      expect((r as PromiseRejectedResult).reason).toMatchObject({ code: "INVALID_INPUT" });
    }
  });

  it("given a media draft (real file I/O), when three confirmations race, then exactly one sends", async () => {
    h = build({ mode: "draft" });
    const file = join(h.outboxDir, "pic.png");
    writeFileSync(file, "png-bytes");
    const draft = await h.service.createDraft({
      type: "media",
      input: { chat: ALLOWED_JID, kind: "image", path: file },
    });
    const results = await Promise.allSettled(
      [1, 2, 3].map(() => h.service.confirmDraft({ draftId: draft.id })),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(h.driver.callsTo("sendMedia")).toHaveLength(1);
  });

  it("given a failing send, when confirming, then the claim is released and a retry can send", async () => {
    h = build({ mode: "draft" });
    const draft = await h.service.createDraft({ type: "text", input: { chat: ALLOWED_JID, text: "retry" } });
    h.driver.failWith = new Error("down");
    await expect(h.service.confirmDraft({ draftId: draft.id })).rejects.toMatchObject({
      code: "DRIVER_ERROR",
    });
    h.driver.failWith = null;
    await expect(h.service.confirmDraft({ draftId: draft.id })).resolves.toMatchObject({ outcome: "sent" });
    expect(h.driver.callsTo("sendText")).toHaveLength(2); // a tentativa que falhou e o reenvio
    expect(h.store.getDraft(draft.id)?.status).toBe("confirmed");
  });

  it("given a policy denial after the claim, when confirming, then the draft returns to pending", async () => {
    h = build({ mode: "draft" });
    const draft = await h.service.createDraft({ type: "text", input: { chat: ALLOWED_JID, text: "x" } });
    h.config.mode = "readonly";
    await expect(h.service.confirmDraft({ draftId: draft.id })).rejects.toMatchObject({
      code: "POLICY_DENIED",
    });
    h.config.mode = "draft";
    await expect(h.service.confirmDraft({ draftId: draft.id })).resolves.toMatchObject({ outcome: "sent" });
  });
});

/** Service with a reloadable policy and a jitter that triggers the reload in the middle of the wait. */
function buildReloadable(
  initial: Partial<PolicyConfig>,
  onJitter: (policy: ReloadablePolicy, base: PolicyConfig) => void,
) {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "wa-reload-")));
  cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
  mkdirSync(join(stateDir, "outbox"), { recursive: true });
  const base: PolicyConfig = {
    ...defaultPolicyConfig(stateDir),
    mode: "send",
    allowedRecipients: [ALLOWED_JID, GROUP_JID],
    allowGroups: true,
    groupSendConfirmation: "off",
    ...initial,
  };
  const store = new SqliteStore(":memory:");
  cleanups.push(() => store.close());
  let policy: ReloadablePolicy | undefined;
  const sleep = async () => {
    if (policy) onJitter(policy, base);
  };
  const clock = () => 1_700_000_100_000;
  policy = new ReloadablePolicy((config) => createEnginePolicy(config, store, { clock, sleep }), base);
  const driver = new FakeDriver();
  const service = new WaService({
    driver,
    store,
    policy,
    paths: { stateDir, mediaDir: join(stateDir, "media"), qrPngPath: join(stateDir, "qr.png") },
    clock,
  });
  driver.setState("connected", { accountJid: "5511900000000:3@s.whatsapp.net", accountName: "Me" });
  driver.emit({
    type: "chats_upsert",
    chats: [
      { jid: ALLOWED_JID, kind: "user", name: "Alice" },
      { jid: GROUP_JID, kind: "group", name: "Team" },
    ] as never,
  });
  store.upsertGroups([
    {
      jid: GROUP_JID,
      subject: "Team",
      description: null,
      ownerJid: null,
      createdAt: null,
      announce: false,
      restrict: false,
      participants: [],
    },
  ]);
  return { service, driver, store };
}

describe("L3: policy is revalidated after the jitter delay", () => {
  it("given the owner removes the recipient while a send waits on jitter, when it resumes, then it is denied and nothing is sent", async () => {
    const t = buildReloadable({}, (policy, base) =>
      policy.replace({ ...base, allowedRecipients: [OTHER_JID] }),
    );
    const error = await rejection(t.service.sendText({ chat: ALLOWED_JID, text: "late" }));
    expect(error.code).toBe("POLICY_DENIED");
    expect(t.driver.callsTo("sendText")).toHaveLength(0);
    expect(t.store.listAudit(1)[0]).toMatchObject({ action: "send_text", outcome: "denied" });
    expect(t.store.countSends(0)).toBe(0);
  });

  it("given the mode drops to readonly during jitter, when a group admin action resumes, then it is denied", async () => {
    const t = buildReloadable({}, (policy, base) => policy.replace({ ...base, mode: "readonly" }));
    await expect(t.service.updateGroup({ chat: GROUP_JID, subject: "x" })).rejects.toMatchObject({
      code: "POLICY_DENIED",
    });
    expect(t.driver.callsTo("groupUpdate")).toHaveLength(0);
  });

  it("given the recipient is removed during jitter, when confirming a draft, then it is denied and the draft stays pending", async () => {
    let armed = false;
    const t = buildReloadable({ mode: "draft" }, (policy, base) => {
      if (armed) policy.replace({ ...base, allowedRecipients: [OTHER_JID] });
    });
    const draft = await t.service.createDraft({ type: "text", input: { chat: ALLOWED_JID, text: "x" } });
    armed = true;
    await expect(t.service.confirmDraft({ draftId: draft.id })).rejects.toMatchObject({
      code: "POLICY_DENIED",
    });
    expect(t.driver.callsTo("sendText")).toHaveLength(0);
    expect(t.store.getDraft(draft.id)?.status).toBe("pending");
  });

  it("given an unchanged policy, when the jitter ends, then the send proceeds", async () => {
    const t = buildReloadable({}, () => undefined);
    await expect(t.service.sendText({ chat: ALLOWED_JID, text: "ok" })).resolves.toMatchObject({
      outcome: "sent",
    });
  });
});

describe("L4: media roots that cover the state dir are unusable at send time too", () => {
  it("given a root equal to the state dir (config bypassed), when sending media, then it is denied and the file is not read", async () => {
    h = build();
    h.config.mediaRoots = [h.stateDir];
    writeFileSync(join(h.stateDir, "db.sqlite-copy"), "secrets");
    const error = await rejection(
      h.service.sendMedia({ chat: ALLOWED_JID, kind: "document", path: join(h.stateDir, "db.sqlite-copy") }),
    );
    expect(error.code).toBe("POLICY_DENIED");
    expect(error.message).toMatch(/mediaRoots/);
    expect(h.driver.callsTo("sendMedia")).toHaveLength(0);
  });

  it("given a root that is an ancestor of the state dir, when sending a file in auth, then it is denied", async () => {
    h = build();
    h.config.mediaRoots = [join(h.stateDir, "..")];
    mkdirSync(join(h.stateDir, "auth"), { recursive: true });
    writeFileSync(join(h.stateDir, "auth", "creds.json"), "{}");
    await expect(
      h.service.sendMedia({
        chat: ALLOWED_JID,
        kind: "document",
        path: join(h.stateDir, "auth", "creds.json"),
      }),
    ).rejects.toMatchObject({ code: "POLICY_DENIED" });
    expect(h.driver.callsTo("sendMedia")).toHaveLength(0);
  });
});
