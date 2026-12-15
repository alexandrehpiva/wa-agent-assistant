/**
 * AC-C-60 (contract side): every chat schema round-trips with realistic data, the limits of the spec hold, the event
 * union covers all the types of the spec, and the new error codes are wired (status, variant, reason).
 */
import { describe, expect, it } from "vitest";
import {
  approvalCardSchema,
  approvalRequestedEventSchema,
  CHAT_EVENT_TYPES,
  CHAT_FLAGS,
  CHAT_LIMITS,
  CHAT_REASON_TO_ERROR,
  CHAT_REASONS,
  CHAT_ROUTES,
  CHAT_RPC,
  CHAT_RPC_INPUT_SCHEMAS,
  CHAT_RPC_METHODS,
  CHAT_RPC_OUTPUT_SCHEMAS,
  CHAT_UNSTORED_EVENT_TYPES,
  ChatEventType,
  ChatFlag,
  chatApprovalDecisionBodySchema,
  chatCardSchema,
  chatConnectionEventSchema,
  chatEventSchema,
  chatEventsStreamQuerySchema,
  chatFilePutQuerySchema,
  chatFlaggedQuerySchema,
  chatFlagInputSchema,
  chatFlagParamsSchema,
  chatFlagSchema,
  chatGateCodeBodySchema,
  chatHistoryInputSchema,
  chatMessageSchema,
  chatMessagesPostBodySchema,
  chatMessagesQuerySchema,
  chatPendingRefSchema,
  chatSearchInputSchema,
  chatSendInputSchema,
  chatSseDataSchema,
  chatStateOutputSchema,
  chatStreamLineSchema,
  fileRefSchema,
  PANEL_ERROR_CODES,
  PANEL_ERROR_STATUS,
  PanelErrorCode,
  pendingApprovalSchema,
  RULE_CODES,
  RuleCode,
  typedApiErrorSchema,
} from "../src/index.js";
import {
  assistantMessage,
  chatEvents,
  chatState,
  fileRef,
  ownerMessage,
  whatsappFileRef,
} from "./chat-fixtures.js";
import { roundTrip } from "./round-trip.js";

const sendBody = { clientId: "client-1", text: "hello" };

describe("chat messages", () => {
  it("Given an owner message and an assistant message with every card, When sent through JSON, Then they come back equal", () => {
    expect(roundTrip(chatMessageSchema, ownerMessage)).toEqual(ownerMessage);
    expect(roundTrip(chatMessageSchema, assistantMessage)).toEqual(assistantMessage);
  });

  it("Given each card kind, When parsed, Then it is read by its kind and an unknown kind is refused", () => {
    for (const card of assistantMessage.cards) expect(roundTrip(chatCardSchema, card)).toEqual(card);
    expect(chatCardSchema.safeParse({ kind: "poll", question: "x" }).success).toBe(false);
  });

  it("Given a file of the owner and WhatsApp media, When parsed, Then the hash is a sha256 or null and nothing else", () => {
    expect(roundTrip(fileRefSchema, fileRef)).toEqual(fileRef);
    expect(roundTrip(fileRefSchema, whatsappFileRef)).toEqual(whatsappFileRef);
    expect(fileRefSchema.safeParse({ ...fileRef, hash: "not-a-hash" }).success).toBe(false);
    // `recorded` is optional: a reference without it still parses, and it must be a boolean when present.
    expect(fileRefSchema.safeParse({ ...fileRef, recorded: true }).success).toBe(true);
    expect(fileRefSchema.safeParse({ ...fileRef, recorded: "yes" }).success).toBe(false);
    expect(chatFilePutQuerySchema.safeParse({ name: "voice.ogg", recorded: "1" }).success).toBe(true);
    expect(chatFilePutQuerySchema.safeParse({ name: "voice.ogg", recorded: "0" }).success).toBe(false);
    expect(fileRefSchema.safeParse({ ...fileRef, kind: "video" }).success).toBe(false);
  });

  it("Given a newer assistant that adds a field, When the panel parses, Then the field is dropped and the rest is kept", () => {
    const parsed = chatMessageSchema.parse({ ...assistantMessage, reactions: ["+1"] });
    expect(parsed).toEqual(assistantMessage);
  });

  it("Given a message without pendingRefs, When parsed, Then it is refused (the assistant always sends the list)", () => {
    const { pendingRefs: _omitted, ...rest } = ownerMessage;
    expect(chatMessageSchema.safeParse(rest).success).toBe(false);
  });
});

describe("message flags (a closed list the owner puts on a message)", () => {
  it("Given the flag list, When read, Then it holds the five preconfigured ones with stable ids", () => {
    expect(CHAT_FLAGS).toEqual(["important", "follow_up", "decision", "track", "resolved"]);
    expect(ChatFlag.FollowUp).toBe("follow_up");
  });

  it("Given a value outside the list, When used as a flag, Then every entry point refuses it", () => {
    expect(chatFlagSchema.safeParse("urgent").success).toBe(false);
    expect(chatFlagInputSchema.safeParse({ messageId: "msg-1", flag: "urgent" }).success).toBe(false);
    expect(chatFlagParamsSchema.safeParse({ id: "msg-1", flag: "urgent" }).success).toBe(false);
    expect(chatFlaggedQuerySchema.safeParse({ flag: "urgent" }).success).toBe(false);
    expect(chatMessageSchema.safeParse({ ...ownerMessage, flags: ["urgent"] }).success).toBe(false);
  });

  it("Given a flag of the list, When used, Then the route params, the query and the RPC input accept it", () => {
    expect(chatFlagParamsSchema.parse({ id: "msg-1", flag: "decision" }).flag).toBe("decision");
    expect(chatFlaggedQuerySchema.parse({ flag: "resolved", limit: "5" }).limit).toBe(5);
    expect(chatFlagInputSchema.safeParse({ messageId: "msg-1", flag: "track" }).success).toBe(true);
  });

  it("Given a message from an older assistant without flags, When parsed, Then it has none", () => {
    const { flags: _omitted, ...rest } = ownerMessage;
    expect(chatMessageSchema.parse(rest).flags).toEqual([]);
  });
});

describe("pending references (the owner points at a pending item while typing)", () => {
  it("Given up to five references, When sent, Then they are accepted by the send input and the HTTP body", () => {
    const refs = Array.from({ length: CHAT_LIMITS.pendingRefsMax }, (_, i) => ({
      eventId: `event-${i}`,
      title: `Item ${i}`,
    }));
    expect(roundTrip(chatSendInputSchema, { ...sendBody, pendingRefs: refs }).pendingRefs).toEqual(refs);
    expect(chatMessagesPostBodySchema.safeParse({ ...sendBody, pendingRefs: refs }).success).toBe(true);
  });

  it("Given six references or an empty title, When sent, Then they are refused", () => {
    const refs = Array.from({ length: CHAT_LIMITS.pendingRefsMax + 1 }, (_, i) => ({
      eventId: `event-${i}`,
      title: "Item",
    }));
    expect(chatSendInputSchema.safeParse({ ...sendBody, pendingRefs: refs }).success).toBe(false);
    expect(chatPendingRefSchema.safeParse({ eventId: "event-1", title: "" }).success).toBe(false);
  });

  it("Given 20 or 21 quoted ids, When sent, Then 20 are accepted in order and 21 are refused; the older single id still parses", () => {
    const ids = Array.from({ length: CHAT_LIMITS.quotesMax + 1 }, (_, i) => `msg-${i}`);
    const twenty = chatSendInputSchema.parse({ ...sendBody, replyToIds: ids.slice(0, 20) });
    expect(twenty.replyToIds).toEqual(ids.slice(0, 20));
    expect(chatSendInputSchema.safeParse({ ...sendBody, replyToIds: ids }).success).toBe(false);
    expect(chatSendInputSchema.parse({ ...sendBody, replyToId: "msg-0" }).replyToId).toBe("msg-0");
  });
});

describe("the authorship mark of a referenced title", () => {
  it("Given a reference with and without the mark, When parsed, Then both are read and the mark is kept", () => {
    const marked = { eventId: "event-1", title: "Answer Ana", titleVerified: false };
    expect(roundTrip(chatPendingRefSchema, marked)).toEqual(marked);
    expect(chatPendingRefSchema.parse({ eventId: "event-1", title: "Answer Ana" })).toEqual({
      eventId: "event-1",
      title: "Answer Ana",
    });
    expect(chatPendingRefSchema.safeParse({ ...marked, titleVerified: "no" }).success).toBe(false);
  });
});

describe("the connection event of the panel", () => {
  it("Given the panel connection event, When parsed with the SSE data schema, Then it is read next to assistant events", () => {
    const down = { type: "chat.connection", at: 1_700_000_000_000, connected: false, reason: "unavailable" };
    const up = { type: "chat.connection", at: 1_700_000_000_000, connected: true, reason: null };
    expect(roundTrip(chatConnectionEventSchema, down)).toEqual(down);
    expect(chatSseDataSchema.parse(up)).toEqual(up);
    for (const ev of chatEvents) expect(chatSseDataSchema.parse(JSON.parse(JSON.stringify(ev)))).toEqual(ev);
    expect(chatEventSchema.safeParse(up).success).toBe(false);
    expect(chatConnectionEventSchema.safeParse({ ...down, reason: "tired" }).success).toBe(false);
  });
});

describe("chat events", () => {
  it("Given the fixture list, When compared with the types of the spec, Then there is one event of every type", () => {
    expect(new Set(chatEvents.map((e) => e.type))).toEqual(new Set(CHAT_EVENT_TYPES));
    expect(CHAT_EVENT_TYPES).toHaveLength(22);
  });

  it.each(chatEvents.map((e) => [e.type, e] as const))(
    "Given a %s event, When sent through JSON on the SSE and on the daemon stream, Then both schemas read it equal",
    (_type, ev) => {
      expect(roundTrip(chatEventSchema, ev)).toEqual(ev);
      expect(roundTrip(chatStreamLineSchema, ev)).toEqual(ev);
    },
  );

  it("Given the keep-alive line, When read by the daemon stream schema, Then it is accepted there and refused as an SSE event", () => {
    expect(chatStreamLineSchema.parse({ type: "ping" })).toEqual({ type: "ping" });
    expect(chatEventSchema.safeParse({ type: "ping" }).success).toBe(false);
  });

  it("Given an event of another conversation or without the envelope, When parsed, Then it is refused", () => {
    const first = chatEvents[0];
    expect(chatEventSchema.safeParse({ ...first, conversationId: "whatsapp" }).success).toBe(false);
    const { id: _id, ...noId } = first as Record<string, unknown>;
    expect(chatEventSchema.safeParse(noId).success).toBe(false);
  });

  it("Given a delta with a negative offset or a failed turn with an unknown reason, When parsed, Then they are refused", () => {
    const delta = chatEvents.find((e) => e.type === ChatEventType.AssistantDelta);
    const failed = chatEvents.find((e) => e.type === ChatEventType.TurnFailed);
    expect(chatEventSchema.safeParse({ ...delta, offset: -1 }).success).toBe(false);
    expect(chatEventSchema.safeParse({ ...failed, reason: "crashed" }).success).toBe(false);
  });

  it("Given an approval nobody decided, When it expires, Then `via` is null and the event is valid", () => {
    const expired = {
      ...chatEvents.find((e) => e.type === ChatEventType.ApprovalResolved),
      decision: "expired",
      via: null,
    };
    expect(chatEventSchema.safeParse(expired).success).toBe(true);
  });

  it("Given the types the journal does not store one by one, When listed, Then they are the text ones", () => {
    expect([...CHAT_UNSTORED_EVENT_TYPES].sort()).toEqual(["assistant.delta", "assistant.snapshot"]);
  });
});

describe("chat routes of the assistant", () => {
  it("Given the method table, When compared with the spec, Then it has the 21 methods and each has an input and an output schema", () => {
    expect(CHAT_RPC_METHODS).toHaveLength(21);
    expect(new Set(CHAT_RPC_METHODS).size).toBe(21);
    expect(Object.keys(CHAT_RPC_INPUT_SCHEMAS).sort()).toEqual([...CHAT_RPC_METHODS].sort());
    expect(Object.keys(CHAT_RPC_OUTPUT_SCHEMAS).sort()).toEqual([...CHAT_RPC_METHODS].sort());
    expect(CHAT_RPC.send).toBe("chatSend");
  });

  it("Given a state with a pinned message, a pending approval and a queue position, When sent through JSON, Then it comes back equal", () => {
    expect(roundTrip(chatStateOutputSchema, chatState)).toEqual(chatState);
  });

  it("Given a send input, When a limit is crossed (text, client id, attachments), Then it is refused; at the limit it is accepted", () => {
    expect(
      chatSendInputSchema.safeParse({ ...sendBody, text: "x".repeat(CHAT_LIMITS.textMax) }).success,
    ).toBe(true);
    expect(
      chatSendInputSchema.safeParse({ ...sendBody, text: "x".repeat(CHAT_LIMITS.textMax + 1) }).success,
    ).toBe(false);
    expect(
      chatSendInputSchema.safeParse({ ...sendBody, clientId: "c".repeat(CHAT_LIMITS.clientIdMax) }).success,
    ).toBe(true);
    expect(
      chatSendInputSchema.safeParse({ ...sendBody, clientId: "c".repeat(CHAT_LIMITS.clientIdMax + 1) })
        .success,
    ).toBe(false);
    expect(chatSendInputSchema.safeParse({ ...sendBody, clientId: "" }).success).toBe(false);
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `file-${i}`);
    expect(chatSendInputSchema.safeParse({ ...sendBody, attachmentIds: ids(10) }).success).toBe(true);
    expect(chatSendInputSchema.safeParse({ ...sendBody, attachmentIds: ids(11) }).success).toBe(false);
    expect(chatSendInputSchema.safeParse({ ...sendBody, extra: true }).success).toBe(false);
  });

  it("Given the history and search inputs, When the page size leaves its range, Then it is refused", () => {
    expect(chatHistoryInputSchema.safeParse({ limit: 100 }).success).toBe(true);
    expect(chatHistoryInputSchema.safeParse({ limit: 101 }).success).toBe(false);
    expect(chatHistoryInputSchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(chatSearchInputSchema.safeParse({ q: "kitchen", limit: 50 }).success).toBe(true);
    expect(chatSearchInputSchema.safeParse({ q: "kitchen", limit: 51 }).success).toBe(false);
    expect(chatSearchInputSchema.safeParse({ q: "" }).success).toBe(false);
    expect(chatSearchInputSchema.safeParse({ q: "q".repeat(201) }).success).toBe(false);
  });

  it("Given the authenticator code, When it is not exactly six digits, Then it is refused in the body and in the RPC input", () => {
    const rpc = CHAT_RPC_INPUT_SCHEMAS[CHAT_RPC.gateSubmit];
    for (const code of ["12345", "1234567", "12345a", "", " 12345"]) {
      expect(chatGateCodeBodySchema.safeParse({ code }).success, code).toBe(false);
      expect(rpc.safeParse({ gateId: "gate-1", code }).success, code).toBe(false);
    }
    expect(rpc.safeParse({ gateId: "gate-1", code: "012345" }).success).toBe(true);
  });

  it("Given an approval decision, When it is neither approve nor reject, Then it is refused", () => {
    expect(chatApprovalDecisionBodySchema.safeParse({ decision: "approve" }).success).toBe(true);
    expect(chatApprovalDecisionBodySchema.safeParse({ decision: "approved" }).success).toBe(false);
  });

  it("Given the daemon stream queries, When parsed, Then the cursor is a number and the upload is for the web conversation only", () => {
    expect(chatEventsStreamQuerySchema.parse({ after: "12" })).toEqual({ after: 12 });
    expect(chatEventsStreamQuerySchema.safeParse({ after: "-1" }).success).toBe(false);
    expect(chatFilePutQuerySchema.parse({ name: "a.pdf" })).toEqual({ name: "a.pdf", conversation: "web" });
    expect(chatFilePutQuerySchema.safeParse({ name: "a.pdf", conversation: "whatsapp" }).success).toBe(false);
  });
});

describe("chat routes of the panel", () => {
  it("Given the route table, When read, Then every path is under /api and a method and path appear once", () => {
    const keys = Object.values(CHAT_ROUTES).map((r) => `${r.method} ${r.path}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const route of Object.values(CHAT_ROUTES)) expect(route.path.startsWith("/api/")).toBe(true);
  });

  it("Given a query string, When parsed, Then numbers are read as numbers and the page size keeps its range", () => {
    expect(chatMessagesQuerySchema.parse({ before: "30", limit: "50" })).toEqual({ before: 30, limit: 50 });
    expect(chatMessagesQuerySchema.safeParse({ limit: "101" }).success).toBe(false);
    expect(chatMessagesQuerySchema.safeParse({ before: "0" }).success).toBe(false);
  });
});

describe("chat error codes", () => {
  const NEW_CODES: [PanelErrorCode, number][] = [
    [PanelErrorCode.ChannelDisabled, 409],
    [PanelErrorCode.AlreadyResolved, 409],
    [PanelErrorCode.TooManyPins, 409],
    [PanelErrorCode.MessageNotFound, 404],
    [PanelErrorCode.UnsupportedType, 415],
    [PanelErrorCode.FileTooLarge, 413],
    [PanelErrorCode.QuotaExceeded, 507],
    [PanelErrorCode.LinkExpired, 410],
    [PanelErrorCode.InvalidSignature, 403],
  ];

  it.each(NEW_CODES)(
    "Given the code %s, When its status is read, Then it is %i and the envelope accepts it",
    (code, status) => {
      expect(PANEL_ERROR_CODES).toContain(code);
      expect(PANEL_ERROR_STATUS[code]).toBe(status);
      expect(typedApiErrorSchema.safeParse({ error: { code, message: "x" } }).success).toBe(true);
    },
  );

  it("Given every error code, When read, Then each has a status and an envelope variant", () => {
    for (const code of PANEL_ERROR_CODES) expect(PANEL_ERROR_STATUS[code], code).toBeGreaterThanOrEqual(400);
  });

  it("Given a quote of another conversation, When refused, Then it is a rule violation with the new rule", () => {
    expect(RULE_CODES).toContain(RuleCode.ReplyOtherConversation);
    const parsed = typedApiErrorSchema.safeParse({
      error: { code: "rule_violation", message: "x", details: { rule: "reply_other_conversation" } },
    });
    expect(parsed.success).toBe(true);
  });

  it("Given every reason the assistant gives, When mapped, Then it has a panel code and the status of that code", () => {
    expect(Object.keys(CHAT_REASON_TO_ERROR).sort()).toEqual([...CHAT_REASONS].sort());
    for (const reason of CHAT_REASONS) {
      const mapped = CHAT_REASON_TO_ERROR[reason];
      expect(PANEL_ERROR_CODES).toContain(mapped.code);
      if (mapped.code === PanelErrorCode.RuleViolation) expect(RULE_CODES).toContain(mapped.rule);
    }
  });
});

describe("the warning flags of an approval card", () => {
  const base = {
    kind: "approval",
    approvalId: "ap1",
    summary: "Send the quote",
    destination: "Ana",
    expiresAt: 1,
    state: "pending",
    via: null,
  };

  it("Given a card without flags, Then it is valid (older assistants never send them)", () => {
    expect(approvalCardSchema.safeParse(base).success).toBe(true);
  });

  it("Given boolean flags, Then they survive parsing", () => {
    const parsed = approvalCardSchema.parse({ ...base, thirdPartyContext: true, strictRoute: false });
    expect(parsed.thirdPartyContext).toBe(true);
    expect(parsed.strictRoute).toBe(false);
  });

  it("Given a flag that is not a boolean, Then it is refused", () => {
    expect(approvalCardSchema.safeParse({ ...base, strictRoute: "yes" }).success).toBe(false);
  });

  it("Given the same flags on approval.requested and on a pending approval, Then both keep them and both stay valid without them", () => {
    const requested = {
      id: 8,
      at: 1,
      conversationId: "web",
      type: "approval.requested",
      approvalId: "ap1",
      summary: "Send the quote",
      destination: null,
      expiresAt: 1,
      messageId: "m1",
    };
    const flags = { thirdPartyContext: true, delegatedSession: true, strictRoute: false };
    expect(approvalRequestedEventSchema.parse(requested)).not.toHaveProperty("thirdPartyContext");
    expect(approvalRequestedEventSchema.parse({ ...requested, ...flags })).toMatchObject(flags);
    expect(approvalRequestedEventSchema.safeParse({ ...requested, strictRoute: 1 }).success).toBe(false);

    const { type: _type, id: _id, at: _at, conversationId: _conversation, ...pending } = requested;
    expect(pendingApprovalSchema.parse(pending)).not.toHaveProperty("strictRoute");
    expect(pendingApprovalSchema.parse({ ...pending, ...flags })).toMatchObject(flags);
    expect(pendingApprovalSchema.safeParse({ ...pending, delegatedSession: "yes" }).success).toBe(false);
  });
});
