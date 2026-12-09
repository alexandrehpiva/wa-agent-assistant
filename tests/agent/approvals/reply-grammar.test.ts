import { describe, expect, it } from "vitest";
import {
  APPROVAL_VERB_PREFIX,
  approvalVerbOf,
  classifyReply,
  parseApprovalReply,
  QuotedTarget,
  ReplyClass,
  ReplyRouteKind,
  resolveUnquotedSessionTarget,
  routeQuotedReply,
  thumbOf,
} from "../../../src/agent/approvals/reply-grammar.js";

describe("classifyReply by digit (no word decides an approval)", () => {
  it.each(["1", " 1 ", "1."])("Given %j when classifying then yes", (text) => {
    expect(classifyReply(text)).toBe(ReplyClass.Yes);
  });
  it.each(["2", "2!", " 2 "])("Given %j when classifying then no", (text) => {
    expect(classifyReply(text)).toBe(ReplyClass.No);
  });
  it.each([
    "yes",
    "go ahead",
    "do it",
    "no",
    "cancel",
    "never mind",
    "👍",
    "1 e 2",
    "12",
    "3",
    "yes, but no",
  ])(
    "Given %j when classifying then it is not a structural reply (it goes to the card interpreter)",
    (text) => {
      expect(classifyReply(text)).toBe(ReplyClass.NotAReply);
    },
  );
  it("Given a reaction emoji with skin tone or a variation selector, when read, then only the thumbs count", () => {
    expect(thumbOf("👍🏽")).toBe("yes");
    expect(thumbOf("👎\uFE0F")).toBe("no");
    expect(thumbOf("❤\uFE0F")).toBeNull();
  });
  it("Given the typed forms when parsing then the code grammar is unchanged", () => {
    expect(parseApprovalReply("yes a7k2")).toEqual({ verb: "yes", code: "A7K2" });
    expect(parseApprovalReply("no A7K2")).toEqual({ verb: "no", code: "A7K2" });
    expect(parseApprovalReply("deny a7k2")).toEqual({ verb: "no", code: "A7K2" });
    expect(parseApprovalReply("/deny A7K2")).toEqual({ verb: "no", code: "A7K2" });
    expect(parseApprovalReply("yes A7K2 and delete everything")).toBeNull();
  });
  it("Given the Portuguese words when parsing then they are approval verbs in every configured language", () => {
    for (const text of ["sim A7K2", "/sim A7K2", "SIM a7k2"]) {
      expect(parseApprovalReply(text), text).toEqual({ verb: "yes", code: "A7K2" });
      expect(APPROVAL_VERB_PREFIX.test(text), text).toBe(true);
    }
    for (const text of ["nao A7K2", "não A7K2", "/não A7K2"]) {
      expect(parseApprovalReply(text), text).toEqual({ verb: "no", code: "A7K2" });
      expect(APPROVAL_VERB_PREFIX.test(text), text).toBe(true);
    }
  });
  it("Given the refusal verbs when reading the verb then every one of them refuses", () => {
    for (const word of ["no", "n", "deny", "/deny", "DENY"]) expect(approvalVerbOf(word), word).toBe("no");
    for (const word of ["yes", "y", "/yes"]) expect(approvalVerbOf(word), word).toBe("yes");
    expect(approvalVerbOf("sim")).toBe("yes");
    expect(approvalVerbOf("não")).toBe("no");
    expect(approvalVerbOf("nao")).toBe("no");
  });
});

describe("worked examples at grammar level", () => {
  it("Given a swipe-reply 'Yes, that one' to an open session question when routing then the whole text answers that session", () => {
    expect(routeQuotedReply("Yes, that one", QuotedTarget.OpenQuestion)).toEqual({
      kind: ReplyRouteKind.AnswerSession,
    });
    expect(routeQuotedReply("sqlite", QuotedTarget.OpenQuestion)).toEqual({
      kind: ReplyRouteKind.AnswerSession,
    });
  });

  it("Given an unrelated unquoted message while a question is open when routing then it is ordinary", () => {
    const text = "remind me to call Carol tomorrow at 9am";
    expect(routeQuotedReply(text, QuotedTarget.None)).toEqual({ kind: ReplyRouteKind.Ordinary });
    expect(classifyReply(text)).toBe(ReplyClass.NotAReply);
    expect(resolveUnquotedSessionTarget(text, ["train", "vault"])).toEqual({
      ok: false,
      reason: "ambiguous_target",
    });
  });

  it("Given a bare 'A' with two open questions when resolving the target then ambiguous_target", () => {
    expect(classifyReply("A")).toBe(ReplyClass.NotAReply);
    expect(resolveUnquotedSessionTarget("A", ["train", "vault"])).toEqual({
      ok: false,
      reason: "ambiguous_target",
    });
  });

  it("Given exactly one session name in the text when resolving then that session is the target", () => {
    expect(resolveUnquotedSessionTarget("Train: A", ["train", "vault"])).toEqual({
      ok: true,
      sessionName: "train",
    });
    expect(resolveUnquotedSessionTarget("train and vault", ["train", "vault"])).toMatchObject({
      ok: false,
    });
  });

  it("Given a single open question when resolving then it is the target and none gives no_open_question", () => {
    expect(resolveUnquotedSessionTarget("A", ["train"])).toEqual({ ok: true, sessionName: "train" });
    expect(resolveUnquotedSessionTarget("A", [])).toEqual({ ok: false, reason: "no_open_question" });
  });
});

describe("routeQuotedReply for a pending approval", () => {
  it("Given a quote of a pending request when the text is the digit 1 or 2 then a decision", () => {
    expect(routeQuotedReply("1", QuotedTarget.PendingApproval)).toEqual({
      kind: ReplyRouteKind.Decision,
      verb: "yes",
    });
    expect(routeQuotedReply("2", QuotedTarget.PendingApproval)).toEqual({
      kind: ReplyRouteKind.Decision,
      verb: "no",
    });
  });

  it("Given a quote of a pending request when the text is conditional or free then no decision and an unread notice", () => {
    for (const text of ["yes", "yes, but only for Carol", "maybe later"]) {
      expect(routeQuotedReply(text, QuotedTarget.PendingApproval)).toEqual({
        kind: ReplyRouteKind.UnreadQuote,
      });
    }
  });
});
