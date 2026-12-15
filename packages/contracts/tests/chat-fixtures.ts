import type { ChatEvent, ChatMessage, ChatStateOutput, FileRef, PendingApproval } from "../src/index.js";

/** Fictional data only. */
export const fileRef: FileRef = {
  id: "file-1",
  hash: "b".repeat(64),
  name: "quote-comparison.pdf",
  mime: "application/pdf",
  size: 48_213,
  kind: "document",
  origin: "owner",
  available: true,
};

export const whatsappFileRef: FileRef = {
  id: "wa:3EB0A1",
  hash: null,
  name: "photo.jpg",
  mime: "image/jpeg",
  size: 120_345,
  kind: "image",
  origin: "whatsapp",
  available: true,
};

export const ownerMessage: ChatMessage = {
  id: "msg-1",
  seq: 1,
  role: "owner",
  text: "Which quote is cheaper?",
  replyTo: { id: "msg-0", excerpt: "Here are the three quotes." },
  replyTos: [{ id: "msg-0", excerpt: "Here are the three quotes." }],
  pinnedAt: null,
  flags: [],
  subjectId: "subject-1",
  clientId: "client-1",
  turnId: null,
  cards: [],
  attachments: [fileRef],
  pendingRefs: [{ eventId: "event-1", title: "Answer Ana" }],
  at: 1_700_000_000_000,
};

export const assistantMessage: ChatMessage = {
  id: "msg-2",
  seq: 2,
  role: "assistant",
  text: "The second one, by **12%**.\n\n| Quote | Total |\n| --- | --- |\n| A | 10 |",
  replyTo: null,
  replyTos: [],
  pinnedAt: 1_700_000_100_000,
  flags: ["important", "decision"],
  subjectId: null,
  clientId: null,
  turnId: "turn-1",
  cards: [
    {
      kind: "approval",
      approvalId: "approval-1",
      summary: "Send the quote to Ana",
      destination: "Ana",
      expiresAt: 1_700_003_600_000,
      state: "pending",
      via: null,
      thirdPartyContext: true,
      delegatedSession: false,
      strictRoute: true,
    },
    {
      kind: "gate",
      gateId: "gate-1",
      reason: "settings_change",
      attemptsLeft: 3,
      expiresAt: 1_700_000_600_000,
      state: "pending",
    },
    { kind: "view", viewId: "view-1", title: "Quote comparison" },
    { kind: "file", file: fileRef },
    { kind: "notice", code: "context_rotated", text: "Conversation summarized at 10:00" },
  ],
  attachments: [],
  pendingRefs: [],
  at: 1_700_000_050_000,
};

const envelope = { at: 1_700_000_000_000, conversationId: "web" } as const;

/** One event of every type, with the ids in order. */
export const chatEvents: ChatEvent[] = [
  { ...envelope, id: 1, type: "message.accepted", message: ownerMessage, clientId: "client-1" },
  { ...envelope, id: 2, type: "message.updated", messageId: "msg-1", fields: { transcript: "hello there" } },
  { ...envelope, id: 3, type: "turn.queued", turnId: "turn-1", position: 1 },
  { ...envelope, id: 4, type: "turn.started", turnId: "turn-1" },
  { ...envelope, id: 4, type: "assistant.delta", turnId: "turn-1", offset: 0, text: "The second" },
  { ...envelope, id: 4, type: "assistant.snapshot", turnId: "turn-1", text: "The second one" },
  { ...envelope, id: 5, type: "assistant.message", turnId: "turn-1", message: assistantMessage },
  {
    ...envelope,
    id: 6,
    type: "tool.started",
    turnId: "turn-1",
    toolCallId: "call-1",
    tool: "wa_panel_get",
    label: "Reading the subject",
  },
  {
    ...envelope,
    id: 7,
    type: "tool.finished",
    turnId: "turn-1",
    toolCallId: "call-1",
    ok: true,
    durationMs: 420,
  },
  {
    ...envelope,
    id: 8,
    type: "approval.requested",
    approvalId: "approval-1",
    summary: "Send the quote to Ana",
    destination: "Ana",
    expiresAt: 1_700_003_600_000,
    messageId: "msg-2",
  },
  {
    ...envelope,
    id: 9,
    type: "approval.resolved",
    approvalId: "approval-1",
    decision: "approved",
    via: "web",
  },
  {
    ...envelope,
    id: 10,
    type: "gate.requested",
    gateId: "gate-1",
    reason: "settings_change",
    attemptsLeft: 3,
    expiresAt: 1_700_000_600_000,
  },
  { ...envelope, id: 11, type: "gate.resolved", gateId: "gate-1", result: "accepted" },
  { ...envelope, id: 12, type: "file.ready", messageId: "msg-2", file: fileRef },
  { ...envelope, id: 13, type: "notice", code: "usage_wait", text: "Waiting for the usage limit" },
  { ...envelope, id: 14, type: "turn.finished", turnId: "turn-1", durationMs: 8_200 },
  { ...envelope, id: 15, type: "turn.failed", turnId: "turn-2", reason: "cancelled" },
  { ...envelope, id: 16, type: "context.rotated", summaryAt: 1_700_000_200_000 },
  { ...envelope, id: 17, type: "message.pinned", messageId: "msg-2" },
  { ...envelope, id: 18, type: "message.unpinned", messageId: "msg-2" },
  { ...envelope, id: 19, type: "summary.updated", at: 1_700_000_300_000 },
  { ...envelope, id: 20, type: "message.flagged", messageId: "msg-2", flags: ["important", "decision"] },
];

export const pendingApproval: PendingApproval = {
  approvalId: "approval-1",
  summary: "Send the quote to Ana",
  destination: null,
  expiresAt: 1_700_003_600_000,
  messageId: "msg-2",
};

export const chatState: ChatStateOutput = {
  lastEventId: 19,
  status: "queued",
  queuePosition: 1,
  turnId: "turn-3",
  pins: [
    { messageId: "msg-2", seq: 2, role: "assistant", excerpt: "The second one", pinnedAt: 1_700_000_100_000 },
  ],
  pendingApprovals: [pendingApproval],
  pendingGate: null,
  contextPercent: 41.5,
  summary: { at: 1_700_000_200_000, edited: false },
  resetAt: null,
};
