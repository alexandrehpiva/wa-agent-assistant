/** The hub of what waits for the owner: detail from the owner module's record, the decision and the cancel for adjusting. */
import { OWNER_REQUEST_DETAIL_LIMITS, ownerRequestDetailSchema } from "@wa-agent/contracts";
import { describe, expect, it } from "vitest";
import { WaError } from "../../src/core/types.js";
import { withLocale } from "../../src/i18n/index.js";
import {
  ENDED_REQUESTS_MAX,
  ENDED_REQUESTS_TTL_MS,
  OwnerRequestHub,
  type OwnerRequestHubPorts,
} from "../../src/panel/owner-request-hub.js";
import type { OwnerRequestView } from "../../src/panel/owner-request-mirror.js";

const NOW = 1_800_000_000_000;
const LATER = NOW + 600_000;
const SECRET_CODE = "482913";

interface Fixture {
  hub: OwnerRequestHub;
  views: OwnerRequestView[];
  clock: { now: number };
  notices: string[];
  audits: Parameters<OwnerRequestHubPorts["audit"]>[0][];
  refreshed: number[];
  calls: string[];
  runKeys: Map<string, string[]>;
  codeError: { current: Error | null };
}

function fixture(): Fixture {
  const views: OwnerRequestView[] = [];
  const clock = { now: NOW };
  const notices: string[] = [];
  const audits: Fixture["audits"] = [];
  const refreshed: number[] = [];
  const calls: string[] = [];
  const runKeys = new Map<string, string[]>();
  const codeError: { current: Error | null } = { current: null };
  const open = (key: string): boolean => views.some((v) => v.key === key);
  const close = (key: string): void => {
    const at = views.findIndex((v) => v.key === key);
    if (at >= 0) views.splice(at, 1);
  };
  const hub = new OwnerRequestHub({
    now: () => clock.now,
    list: () => views.map((v) => ({ ...v })),
    approvals: {
      describe: (id) =>
        id === "a1"
          ? {
              summary: 'Send the text "see you at 9" to Alice',
              content: "see you at 9\nbring the files",
              destination: '"Alice" (5511****2222)',
              files: [{ name: "q3.pdf", kind: "document", sizeBytes: 2048 }],
              tainted: false,
              delegatedSession: false,
              redactions: 0,
            }
          : null,
      decide: (id, approve) => {
        calls.push(`approval ${id} ${approve}`);
        if (!open(`approval:${id}`)) return false;
        close(`approval:${id}`);
        return true;
      },
      cancelForAdjust: (id) => {
        calls.push(`approval-cancel ${id}`);
        if (!open(`approval:${id}`)) return false;
        close(`approval:${id}`);
        return true;
      },
    },
    groupSends: {
      describe: (id) =>
        id === "g1"
          ? {
              title: "I will send this to the group Equipe",
              requester: "a Claude Code session (MCP), as the client itself declared",
              groupLabel: "Equipe",
              groupWarning: null,
              admin: false,
              leave: false,
              body: "Hello team, the deploy is done.",
              files: [],
              tainted: false,
              fromOutside: true,
            }
          : null,
      decide: (id, approve) => {
        calls.push(`group ${id} ${approve}`);
        if (!open(`group_send:${id}`)) return false;
        close(`group_send:${id}`);
        return true;
      },
      cancelForAdjust: (id) => {
        calls.push(`group-cancel ${id}`);
        if (!open(`group_send:${id}`)) return false;
        close(`group_send:${id}`);
        return true;
      },
    },
    code: {
      submit: (requestId, code) => {
        calls.push(`code ${requestId}`);
        if (code === "") throw new Error("empty");
        if (codeError.current) throw codeError.current;
        close(`code:${requestId}`);
      },
    },
    questions: {
      get: (id) =>
        id === "q1"
          ? { sessionName: "Sessão Projeto Alfa", text: "Which branch should I use?\nmain or dev?" }
          : null,
    },
    keysOfRun: (runId) => runKeys.get(runId) ?? [],
    notifyOwner: (text) => notices.push(text),
    refresh: () => refreshed.push(clock.now),
    audit: (entry) => audits.push(entry),
  });
  return { hub, views, clock, notices, audits, refreshed, calls, runKeys, codeError };
}

const approvalView: OwnerRequestView = {
  key: "approval:a1",
  kind: "approval",
  text: 'Send the text "see you at 9" to Alice',
  expiresAt: LATER,
};
const groupView: OwnerRequestView = {
  key: "group_send:g1",
  kind: "group_send",
  text: "I will send this to the group Equipe",
  expiresAt: LATER,
};
const codeView: OwnerRequestView = {
  key: "code:gate.policy.update:x1",
  kind: "code",
  text: "Type the authenticator code to confirm a change to the settings",
  expiresAt: LATER,
};
const questionView: OwnerRequestView = {
  key: "question:q1",
  kind: "question",
  text: "The session Sessão Projeto Alfa asked you a question",
  expiresAt: LATER,
};
const cardView: OwnerRequestView = {
  key: "watch:w1",
  kind: "card",
  text: "Confirm a new watch",
  expiresAt: LATER,
};

const english = <T>(run: () => T): T => withLocale("en-US", run);

async function refusal(run: () => unknown): Promise<WaError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof WaError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("detail of an owner request", () => {
  it("Given an approval waits, When the detail is read, Then the content is the exact text of the registry, the destination and the files are the daemon's, and it can be approved, denied and adjusted", () => {
    const f = fixture();
    f.views.push({ ...approvalView, text: "a line a model could have written" });

    const detail = english(() => f.hub.detail("approval:a1"));

    expect(detail).toMatchObject({
      key: "approval:a1",
      kind: "approval",
      state: "open",
      title: 'Send the text "see you at 9" to Alice',
      destination: '"Alice" (5511****2222)',
      content: { text: "see you at 9\nbring the files", untrusted: true },
      attachments: [{ name: "q3.pdf", kind: "document", sizeBytes: 2048 }],
      tainted: false,
      actions: { approve: true, deny: true, code: false, adjust: true, answerOn: "whatsapp" },
    });
    expect(detail?.ifApprove).not.toBe("");
    expect(detail?.ifDeny).not.toBe("");
    expect(ownerRequestDetailSchema.safeParse(detail).success).toBe(true);
  });

  it("Given a group send of a session, When the detail is read, Then the exact body, the group and the outside origin are shown and it is tainted", () => {
    const f = fixture();
    f.views.push(groupView);

    const detail = english(() => f.hub.detail("group_send:g1"));

    expect(detail).toMatchObject({
      kind: "group_send",
      destination: "Equipe",
      content: { text: "Hello team, the deploy is done.", untrusted: true },
      tainted: true,
      actions: { approve: true, deny: true, code: false, adjust: true },
    });
    expect(detail?.origin).toContain("Claude Code session");
    expect(detail?.warnings.join(" ")).toContain("work session");
    expect(ownerRequestDetailSchema.safeParse(detail).success).toBe(true);
  });

  it("Given a code request, When the detail is read, Then it says what the code releases, asks for the code and has no content or deny", () => {
    const f = fixture();
    f.views.push(codeView);

    const detail = english(() => f.hub.detail(codeView.key));

    expect(detail).toMatchObject({
      kind: "code",
      content: null,
      actions: { approve: true, deny: false, code: true, adjust: false },
    });
    expect(detail?.ifApprove).toBe("The change to the settings is applied.");
    expect(ownerRequestDetailSchema.safeParse(detail).success).toBe(true);
  });

  it("Given a question of a session, When the detail is read, Then the whole text is quoted as untrusted data, with no approve or deny, and it can be taken to the assistant", () => {
    const f = fixture();
    f.views.push(questionView);

    const detail = english(() => f.hub.detail("question:q1"));

    expect(detail?.content).toEqual({ text: "Which branch should I use?\nmain or dev?", untrusted: true });
    expect(detail?.origin).toBe("The work session Sessão Projeto Alfa");
    expect(detail?.tainted).toBe(true);
    expect(detail?.actions).toEqual({
      approve: false,
      deny: false,
      code: false,
      adjust: true,
      answerOn: "whatsapp",
    });
  });

  it("Given any other card, When the detail is read, Then it is the daemon's line, answered on WhatsApp, with nothing to decide here", () => {
    const f = fixture();
    f.views.push(cardView);

    const detail = english(() => f.hub.detail("watch:w1"));

    expect(detail).toMatchObject({
      kind: "card",
      title: "Confirm a new watch",
      content: null,
      actions: { approve: false, deny: false, code: false, adjust: false, answerOn: "whatsapp" },
    });
  });

  it("Given a text longer than a line, When the detail is read, Then the content is never cut below the contract's ceiling", () => {
    const f = fixture();
    f.views.push(groupView);
    const long = "x".repeat(5000);
    const hub = new OwnerRequestHub({
      ...({} as OwnerRequestHubPorts),
      now: () => NOW,
      list: () => [groupView],
      groupSends: {
        describe: () => ({
          title: "t",
          requester: "r",
          groupLabel: "g",
          groupWarning: null,
          admin: false,
          leave: false,
          body: long,
          files: [],
          tainted: false,
          fromOutside: false,
        }),
        decide: () => true,
        cancelForAdjust: () => true,
      },
      keysOfRun: () => [],
      notifyOwner: () => undefined,
      refresh: () => undefined,
      audit: () => undefined,
    });

    expect(hub.detail("group_send:g1")?.content?.text).toHaveLength(5000);
    expect(5000).toBeLessThan(OWNER_REQUEST_DETAIL_LIMITS.content);
  });

  it("Given a key the hub never saw, When the detail is read, Then it is null", () => {
    expect(fixture().hub.detail("approval:nobody")).toBeNull();
  });

  it("Given the owner reads the detail in Portuguese, Then the daemon's words are Portuguese and the quoted text is untouched", () => {
    const f = fixture();
    f.views.push(groupView);

    const detail = withLocale("pt-BR", () => f.hub.detail("group_send:g1"));

    expect(detail?.ifDeny).toBe("Nada é enviado, e quem pediu é avisado de que você disse não.");
    expect(detail?.content?.text).toBe("Hello team, the deploy is done.");
  });
});

describe("requests that ended", () => {
  it("Given a request that left the list, When the detail is read, Then it is still readable, ended, with nothing to decide", () => {
    const f = fixture();
    f.views.push(approvalView);
    f.hub.list(NOW);
    f.views.length = 0;

    const detail = english(() => f.hub.detail("approval:a1"));

    expect(detail?.state).toBe("ended");
    expect(detail?.content?.text).toBe("see you at 9\nbring the files");
    expect(detail?.actions).toMatchObject({
      approve: false,
      deny: false,
      code: false,
      answerOn: null,
      adjust: true,
    });
  });

  it("Given an ended request an hour old, When the detail is read, Then the hub no longer knows it", () => {
    const f = fixture();
    f.views.push(approvalView);
    f.hub.list(NOW);
    f.views.length = 0;
    f.hub.list(NOW);

    f.clock.now = NOW + ENDED_REQUESTS_TTL_MS + 1;

    expect(f.hub.detail("approval:a1")).toBeNull();
  });

  it("Given more ended requests than the window, When one more ends, Then the oldest is forgotten", () => {
    const f = fixture();
    for (let i = 0; i <= ENDED_REQUESTS_MAX; i += 1) {
      f.views.push({ ...cardView, key: `watch:w${i}` });
      f.hub.list(NOW + i);
      f.views.length = 0;
      f.hub.list(NOW + i);
    }

    expect(f.hub.detail("watch:w0")).toBeNull();
    expect(f.hub.detail(`watch:w${ENDED_REQUESTS_MAX}`)?.state).toBe("ended");
  });
});

describe("decision of an owner request", () => {
  it("Given an approval, When the owner approves, Then it goes through the approval gate, the chat on WhatsApp is told and the mirror refreshes", () => {
    const f = fixture();
    f.views.push(approvalView);

    const result = english(() => f.hub.decide({ key: "approval:a1", decision: "approve" }));

    expect(result).toEqual({ state: "approved" });
    expect(f.calls).toEqual(["approval a1 true"]);
    expect(f.notices).toEqual([
      'Resolved in the panel: you approved "Send the text "see you at 9" to Alice".',
    ]);
    expect(f.refreshed).toHaveLength(1);
    expect(f.audits).toEqual([
      { action: "owner_request_decide", actor: "cli", outcome: "ok", detail: "approval approve" },
    ]);
  });

  it("Given a group card, When the owner denies, Then the card is answered no and the notice says denied in his language", () => {
    const f = fixture();
    f.views.push(groupView);

    const result = withLocale("pt-BR", () => f.hub.decide({ key: "group_send:g1", decision: "deny" }));

    expect(result).toEqual({ state: "denied" });
    expect(f.calls).toEqual(["group g1 false"]);
    expect(f.notices[0]).toContain("Resolvido pelo painel: você negou");
  });

  it("Given a request that was answered on WhatsApp meanwhile, When the panel decides, Then it is already resolved and nothing is told or run", async () => {
    const f = fixture();
    f.views.push(approvalView);
    f.hub.list(NOW);
    f.views.length = 0;

    const error = await refusal(() => f.hub.decide({ key: "approval:a1", decision: "approve" }));

    expect(error.details).toMatchObject({ reason: "already_resolved" });
    expect(f.calls).toEqual([]);
    expect(f.notices).toEqual([]);
  });

  it("Given an unknown key, When the panel decides, Then it is not found", async () => {
    const error = await refusal(() => fixture().hub.decide({ key: "approval:nope", decision: "approve" }));

    expect(error.details).toMatchObject({ reason: "not_found" });
  });

  it("Given a card, a question or a program's code, When the panel decides, Then it is not decidable and nothing is run", async () => {
    const f = fixture();
    f.views.push(cardView, questionView, { key: "channel:r1", kind: "code", text: "x", expiresAt: LATER });

    for (const key of ["watch:w1", "question:q1", "channel:r1"]) {
      const error = await refusal(() => f.hub.decide({ key, decision: "approve" }));
      expect(error.details).toMatchObject({ reason: "not_decidable" });
    }
    expect(f.calls).toEqual([]);
    expect(f.notices).toEqual([]);
  });

  it("Given a code request, When the owner approves without the code, Then the code is required", async () => {
    const f = fixture();
    f.views.push(codeView);

    const error = await refusal(() => f.hub.decide({ key: codeView.key, decision: "approve" }));

    expect(error.details).toMatchObject({ reason: "code_required" });
    expect(f.calls).toEqual([]);
  });

  it("Given a code request, When the owner denies, Then it is not decidable: the request ends by itself", async () => {
    const f = fixture();
    f.views.push(codeView);

    const error = await refusal(() => f.hub.decide({ key: codeView.key, decision: "deny" }));

    expect(error.details).toMatchObject({ reason: "not_decidable" });
  });

  it("Given a code request, When the right code is sent, Then it is accepted, the notice and the audit never hold the code", () => {
    const f = fixture();
    f.views.push(codeView);

    const result = english(() => f.hub.decide({ key: codeView.key, decision: "approve", code: SECRET_CODE }));

    expect(result).toEqual({ state: "approved" });
    expect(f.calls).toEqual(["code gate.policy.update:x1"]);
    expect(JSON.stringify([f.notices, f.audits])).not.toContain(SECRET_CODE);
    expect(f.notices[0]).toContain("authenticator code was accepted");
  });

  it("Given a code request, When the gate refuses the code, Then the refusal goes through with its attempts, no notice is sent and the audit has the reason only", async () => {
    const f = fixture();
    f.views.push(codeView);
    f.codeError.current = new WaError("POLICY_DENIED", "That code was not accepted.", {
      reason: "gate_denied",
      attemptsLeft: 3,
    });

    const error = await refusal(() =>
      f.hub.decide({ key: codeView.key, decision: "approve", code: SECRET_CODE }),
    );

    expect(error.details).toEqual({ reason: "gate_denied", attemptsLeft: 3 });
    expect(f.notices).toEqual([]);
    expect(f.refreshed).toEqual([]);
    expect(f.audits).toEqual([
      { action: "owner_request_decide", actor: "cli", outcome: "denied", detail: "code approve gate_denied" },
    ]);
    expect(JSON.stringify(f.audits)).not.toContain(SECRET_CODE);
  });
});

describe("cancel for adjusting", () => {
  it("Given the key the owner attached to this run's turn, When the assistant cancels an approval, Then it is cancelled, the owner is told and the mirror refreshes", () => {
    const f = fixture();
    f.views.push(approvalView);
    f.runKeys.set("run-1", ["approval:a1"]);

    const result = english(() => f.hub.cancelForAdjust("run-1", "approval:a1"));

    expect(result).toEqual({ result: "cancelled" });
    expect(f.calls).toEqual(["approval-cancel a1"]);
    expect(f.notices[0]).toContain("Cancelled to adjust with the assistant");
    expect(f.refreshed).toHaveLength(1);
    expect(f.audits).toEqual([
      { action: "owner_request_cancel", actor: "assistant", outcome: "ok", detail: "approval cancelled" },
    ]);
  });

  it("Given the key of a group send attached to the turn, When the assistant cancels it, Then the group card is cancelled for adjusting", () => {
    const f = fixture();
    f.views.push(groupView);
    f.runKeys.set("run-1", ["group_send:g1"]);

    expect(english(() => f.hub.cancelForAdjust("run-1", "group_send:g1"))).toEqual({ result: "cancelled" });
    expect(f.calls).toEqual(["group-cancel g1"]);
  });

  it("Given an open request that the owner did not attach to this run, When the assistant cancels it, Then it is refused and untouched", async () => {
    const f = fixture();
    f.views.push(approvalView, groupView);
    f.runKeys.set("run-1", ["group_send:g1"]);

    for (const [run, key] of [
      ["run-1", "approval:a1"],
      ["run-2", "group_send:g1"],
      [null, "group_send:g1"],
      ["run-1", "approval:random"],
    ] as const) {
      const error = await refusal(() => f.hub.cancelForAdjust(run, key));
      expect(error.details).toMatchObject({ reason: "not_this_turn" });
    }
    expect(f.calls).toEqual([]);
    expect(f.notices).toEqual([]);
  });

  it("Given the attached request already ended, When the assistant cancels it, Then it is not open and the owner is not told anything", () => {
    const f = fixture();
    f.views.push(approvalView);
    f.runKeys.set("run-1", ["approval:a1"]);
    f.hub.list(NOW);
    f.views.length = 0;

    expect(f.hub.cancelForAdjust("run-1", "approval:a1")).toEqual({ result: "not_open" });
    expect(f.calls).toEqual([]);
    expect(f.notices).toEqual([]);
  });

  it("Given the attached request is a question or a code, When the assistant cancels it, Then there is nothing to cancel", async () => {
    const f = fixture();
    f.views.push(questionView, codeView);
    f.runKeys.set("run-1", ["question:q1", codeView.key]);

    for (const key of ["question:q1", codeView.key]) {
      const error = await refusal(() => f.hub.cancelForAdjust("run-1", key));
      expect(error.details).toMatchObject({ reason: "not_decidable" });
    }
  });
});
