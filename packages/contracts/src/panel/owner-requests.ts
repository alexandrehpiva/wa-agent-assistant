/**
 * What the owner sees and does about a request the daemon asked him (a yes, the authenticator code, a question of a
 * work session, a card): the full context of the request, the buttons he may press and the answer to them, and the
 * reference that takes the request to the assistant for an adjustment.
 *
 * The daemon builds every field from its own record of the request (the real tool input, the real card), never from
 * what a model said about it. `text` fields that hold content somebody else wrote (the text to send, a session's
 * question) are marked `untrusted` so the panel shows them as quoted data.
 *
 * The routes are daemon RPC calls (`POST /rpc/<method>`); the panel calls them as the command-line actor, and the
 * authenticator code of a decision goes through `ownerRequestDecide` only: it is checked at once and forgotten.
 */
import { z } from "zod";
import { chatIdSchema, epochMsSchema } from "../chat/constants.js";
import { gateCodeSchema } from "../chat/rpc.js";
import { OWNER_REQUEST_KINDS, ownerRequestKeySchema } from "./notifications.js";

export const OWNER_REQUEST_RPC = {
  /** The full context of an open request (or one that ended a moment ago), `null` when the daemon does not know it. */
  detail: "ownerRequestDetail",
  /** Approve or deny an open request through the same gate its answer on WhatsApp goes through. */
  decide: "ownerRequestDecide",
  /** Assistant only: cancel the request the owner asked to adjust in this turn (see `ownerRequestKey` of `chatSend`). */
  cancelForAdjust: "ownerRequestCancelForAdjust",
} as const;
export type OwnerRequestRpcMethod = (typeof OWNER_REQUEST_RPC)[keyof typeof OWNER_REQUEST_RPC];

export const OWNER_REQUEST_DETAIL_LIMITS = {
  title: 200,
  /** The exact content (the text that will be sent, the question): never cut by the daemon below this. */
  content: 20_000,
  line: 600,
  attachments: 10,
  warnings: 6,
} as const;

/** A file that goes with the request: what the owner needs to know to approve it. `sizeBytes` is `null` when unknown. */
export const ownerRequestAttachmentSchema = z.object({
  name: z.string().min(1).max(200),
  /** `image`, `video`, `audio`, `document`, `file`, `location`, `contact`, `poll`. */
  kind: z.string().min(1).max(32),
  sizeBytes: z.number().int().nonnegative().nullable(),
});
export type OwnerRequestAttachment = z.infer<typeof ownerRequestAttachmentSchema>;

/**
 * What the owner may do with the request in the panel. `approve` and `deny` are set only for a kind the daemon can
 * decide through the gate of its answer on WhatsApp; `code` says the approval also needs the authenticator code;
 * `adjust` says the assistant can take the request and redo it; `answerOn` names where it can only be answered
 * (`whatsapp`) when the panel cannot decide it.
 */
export const ownerRequestActionsSchema = z.object({
  approve: z.boolean(),
  deny: z.boolean(),
  code: z.boolean(),
  adjust: z.boolean(),
  answerOn: z.enum(["whatsapp"]).nullable(),
});
export type OwnerRequestActions = z.infer<typeof ownerRequestActionsSchema>;

export const ownerRequestDetailSchema = z.object({
  key: ownerRequestKeySchema,
  kind: z.enum(OWNER_REQUEST_KINDS),
  /** `open` while it waits; `ended` for one that left the list a moment ago (the context stays readable). */
  state: z.enum(["open", "ended"]),
  expiresAt: epochMsSchema,
  /** What this is, in one line (the daemon's wording). */
  title: z.string().min(1).max(OWNER_REQUEST_DETAIL_LIMITS.title),
  /** Where it came from: who or what asked (the assistant, a work session by its name, a tool, a gate). One line. */
  origin: z.string().min(1).max(OWNER_REQUEST_DETAIL_LIMITS.line),
  /** To whom or where the action goes (a group, a chat), or `null`. */
  destination: z.string().max(OWNER_REQUEST_DETAIL_LIMITS.line).nullable(),
  /** The exact text that will be sent or done, or the question of a session; `null` when the request has none. */
  content: z
    .object({
      text: z.string().min(1).max(OWNER_REQUEST_DETAIL_LIMITS.content),
      untrusted: z.boolean(),
    })
    .nullable(),
  /** Options a session question offered, when it did. */
  options: z.array(z.string().min(1).max(OWNER_REQUEST_DETAIL_LIMITS.line)).max(10).default([]),
  attachments: z.array(ownerRequestAttachmentSchema).max(OWNER_REQUEST_DETAIL_LIMITS.attachments).default([]),
  /** What happens if he approves / denies, in plain words. */
  ifApprove: z.string().max(OWNER_REQUEST_DETAIL_LIMITS.line),
  ifDeny: z.string().max(OWNER_REQUEST_DETAIL_LIMITS.line),
  /** What the daemon does not know about it, or `null`. */
  unknown: z.string().max(OWNER_REQUEST_DETAIL_LIMITS.line).nullable(),
  /** Notes the daemon adds (the text came from third-party content, the request came from a session, a redaction). */
  warnings: z
    .array(z.string().min(1).max(OWNER_REQUEST_DETAIL_LIMITS.line))
    .max(OWNER_REQUEST_DETAIL_LIMITS.warnings),
  /** The request came from a run that read third-party content, or from a session. */
  tainted: z.boolean(),
  actions: ownerRequestActionsSchema,
});
export type OwnerRequestDetail = z.infer<typeof ownerRequestDetailSchema>;

export const ownerRequestDetailInputSchema = z.strictObject({ key: ownerRequestKeySchema });
export const ownerRequestDetailOutputSchema = z.object({ detail: ownerRequestDetailSchema.nullable() });
export type OwnerRequestDetailOutput = z.infer<typeof ownerRequestDetailOutputSchema>;

export const OWNER_REQUEST_DECISIONS = ["approve", "deny"] as const;
export type OwnerRequestDecision = (typeof OWNER_REQUEST_DECISIONS)[number];

/**
 * `code` is required exactly when the request's `actions.code` is true and the decision is `approve`; it is six digits,
 * never stored, logged, notified or pushed. A decision names the request by its key, never by a position or a text.
 */
export const ownerRequestDecideInputSchema = z.strictObject({
  key: ownerRequestKeySchema,
  decision: z.enum(OWNER_REQUEST_DECISIONS),
  code: gateCodeSchema.optional(),
});
export type OwnerRequestDecideInput = z.infer<typeof ownerRequestDecideInputSchema>;

/**
 * The state the request is in after the call. A request that is not open, expired, or not decidable here is a refusal
 * (`already_resolved`, `not_found`, `invalid_input`), a wrong code is `gate_denied` with `details.attemptsLeft` and a
 * locked gate is `gate_locked`: the same reasons as `ChatReason`.
 */
export const ownerRequestDecideOutputSchema = z.object({ state: z.enum(["approved", "denied"]) });
export type OwnerRequestDecideOutput = z.infer<typeof ownerRequestDecideOutputSchema>;

/** The reference a chat message carries to a request the owner is adjusting (checked by the daemon against its records). */
export const ownerRequestRefSchema = z.object({
  key: ownerRequestKeySchema,
  /** The title of the request, for the chip on the message. */
  title: z.string().min(1).max(OWNER_REQUEST_DETAIL_LIMITS.title),
});
export type OwnerRequestRef = z.infer<typeof ownerRequestRefSchema>;

export const ownerRequestCancelInputSchema = z.strictObject({ key: ownerRequestKeySchema });
/** `cancelled`: the request was open and is now ended for the requester; `not_open`: it already ended. */
export const ownerRequestCancelOutputSchema = z.object({
  result: z.enum(["cancelled", "not_open"]),
  messageId: chatIdSchema.optional(),
});
export type OwnerRequestCancelOutput = z.infer<typeof ownerRequestCancelOutputSchema>;

export const OWNER_REQUEST_RPC_INPUT_SCHEMAS = {
  [OWNER_REQUEST_RPC.detail]: ownerRequestDetailInputSchema,
  [OWNER_REQUEST_RPC.decide]: ownerRequestDecideInputSchema,
  [OWNER_REQUEST_RPC.cancelForAdjust]: ownerRequestCancelInputSchema,
} as const;
export const OWNER_REQUEST_RPC_OUTPUT_SCHEMAS = {
  [OWNER_REQUEST_RPC.detail]: ownerRequestDetailOutputSchema,
  [OWNER_REQUEST_RPC.decide]: ownerRequestDecideOutputSchema,
  [OWNER_REQUEST_RPC.cancelForAdjust]: ownerRequestCancelOutputSchema,
} as const;
