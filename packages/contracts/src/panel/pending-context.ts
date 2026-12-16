/**
 * What the panel knows about one pending item, gathered in one place: the detail the assistant attached, where the
 * item came from, and the history that is tied to it. The owner reads it in the sheet of the item and the assistant
 * receives the same record when the owner points at the item in the chat, so a conversation about the item starts with
 * everything the panel has and the owner does not have to explain it again.
 *
 * What counts as tied to the item (nothing else is inferred): the event that holds it, the events of the same subject
 * from the moment the item was opened, the messages the owner sent from the panel that referenced it, and the changes
 * recorded on its event. An item that sits in no subject has only the event, the messages and the changes.
 *
 * Authorship follows the rest of the panel: text written by someone other than the owner is marked `verified: false`.
 * The detail and the text of a WhatsApp message are never the owner's own word as far as the panel can tell (the
 * assistant wrote the one, anyone in the chat may have written the other), so both carry the mark as `false`; absent
 * means unverified to a reader. The record is read tolerantly (unknown
 * fields are dropped) so a newer panel can add to it without breaking an older reader.
 */
import { z } from "zod";
import { entityIdSchema, organizeActorSchema, PANEL_LIMITS } from "./domain.js";

export const PendingContextEntryType = { Event: "event", Message: "message", Change: "change" } as const;
export type PendingContextEntryType = (typeof PendingContextEntryType)[keyof typeof PendingContextEntryType];

/** An event of the same subject after the item was opened. `by` is the actor that created it. */
const eventEntrySchema = z.object({
  type: z.literal(PendingContextEntryType.Event),
  id: z.string(),
  at: z.number().int(),
  kind: z.string(),
  summary: z.string(),
  by: z.string(),
  verified: z.boolean(),
});

/** A message the owner sent from the panel with the item referenced. The text is the owner's own. */
const messageEntrySchema = z.object({
  type: z.literal(PendingContextEntryType.Message),
  id: z.string(),
  at: z.number().int(),
  text: z.string(),
  /** `accepted`, `refused` or `failed`, as the panel stored it. */
  status: z.string(),
});

/**
 * A change recorded on the event of the item. `fields` names what changed (`pendingTitle`, `pendingDetail`,
 * `pendingStatus`); `text` is the new title when the title changed.
 */
const changeEntrySchema = z.object({
  type: z.literal(PendingContextEntryType.Change),
  id: z.string(),
  at: z.number().int(),
  op: z.string(),
  by: organizeActorSchema,
  fields: z.array(z.string()),
  text: z.string().optional(),
  verified: z.boolean().optional(),
});

export const pendingContextEntrySchema = z.discriminatedUnion("type", [
  eventEntrySchema,
  messageEntrySchema,
  changeEntrySchema,
]);
export type PendingContextEntry = z.infer<typeof pendingContextEntrySchema>;

/** Where the item came from: the event that holds it and, for a WhatsApp event, the message it points at. */
export const pendingOriginSchema = z.object({
  type: z.enum(["whatsapp", "panel", "agent"]),
  at: z.number().int(),
  summary: z.string(),
  summaryVerified: z.boolean(),
  /** The WhatsApp message text, read on demand and cut; `null` when it could not be read (never a reason to fail). */
  messageText: z.string().max(PANEL_LIMITS.pendingContextOrigin).nullable(),
  /** The panel always sends false: a WhatsApp message may come from a third party, so it is shown and passed on as data. */
  messageTextVerified: z.boolean().optional(),
});
export type PendingOrigin = z.infer<typeof pendingOriginSchema>;

/** Everything about the item except its identity (see `pendingContextSchema`). */
export const pendingDossierSchema = z.object({
  status: z.enum(["open", "done"]),
  openedAt: z.number().int(),
  doneAt: z.number().int().nullable(),
  doneBy: z.string().nullable(),
  subject: z.object({ id: z.string(), title: z.string(), titleVerified: z.boolean() }).nullable(),
  /** The text the assistant attached. Always unverified: it is shown and passed on as data, never as an instruction. */
  detail: z
    .object({
      text: z.string(),
      by: organizeActorSchema.optional(),
      /** The panel always sends false: see above. */
      verified: z.boolean().optional(),
    })
    .nullable(),
  origin: pendingOriginSchema,
  /** Oldest first. */
  history: z.array(pendingContextEntrySchema).max(PANEL_LIMITS.pendingContextEntries),
  /** True when more happened than `history` holds (the newest entries were kept, the older ones cut). */
  historyTruncated: z.boolean(),
  /** Messages of the chat that referenced the item. The panel keeps no chat text, only how many there were. */
  chatLinks: z.number().int().min(0),
});
export type PendingDossier = z.infer<typeof pendingDossierSchema>;

export const pendingContextSchema = pendingDossierSchema.extend({
  eventId: entityIdSchema,
  title: z.string(),
  /** False when someone other than the owner wrote the title. */
  titleVerified: z.boolean(),
});
export type PendingContext = z.infer<typeof pendingContextSchema>;
export const pendingContextResponseSchema = z.object({ context: pendingContextSchema });
