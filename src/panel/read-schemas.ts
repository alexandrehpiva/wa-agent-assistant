/**
 * What the assistant reads of a record's author. The contract's tolerant read schemas strip `titleBy` (who last wrote
 * the title) and a folder's `createdBy`, so this module extends them locally; the rest of each schema is the
 * contract's, unchanged. A newer panel that adds a field is still read, and an older one that lacks these two fields
 * reads as "creator only".
 *
 * Trust: a title is the owner's only when the last writer was the owner. `titleBy` (an organization actor) wins over
 * `createdBy` (a record actor); without either, the title is not trusted. Both enums name the owner the same way,
 * and the decision never looks at the words.
 */

import {
  OrganizeActor,
  organizeActorSchema,
  PanelActor,
  panelEventSchema,
  panelGroupSchema,
  panelSubjectSchema,
  subjectDetailSchema,
} from "@wa-agent/contracts";
import { z } from "zod";

const titleBy = organizeActorSchema.optional();

export const subjectReadSchema = panelSubjectSchema.extend({ titleBy });
export type SubjectRead = z.infer<typeof subjectReadSchema>;

export const eventReadSchema = panelEventSchema.extend({
  pending: panelEventSchema.shape.pending.unwrap().extend({ titleBy }).nullable(),
});
export type EventRead = z.infer<typeof eventReadSchema>;

export const groupReadSchema = panelGroupSchema.extend({
  createdBy: organizeActorSchema.optional(),
  titleBy,
});
export type GroupRead = z.infer<typeof groupReadSchema>;

export const subjectsReadSchema = z.object({ subjects: z.array(subjectReadSchema) });
export const subjectReadResponseSchema = z.object({ subject: subjectReadSchema });
export const eventsReadSchema = z.object({
  events: z.array(eventReadSchema),
  subject: subjectReadSchema.optional(),
  redirectedFrom: z.string().min(1).max(128).optional(),
});
export const groupsReadSchema = z.object({ groups: z.array(groupReadSchema) });
export const subjectDetailReadSchema = subjectDetailSchema.extend({ subject: subjectReadSchema });
export type SubjectDetailRead = z.infer<typeof subjectDetailReadSchema>;

/** True when the owner wrote the title last: `titleBy`, else the creator. */
export function ownerWroteTitle(createdBy: string | undefined, lastTitleBy: string | undefined): boolean {
  if (lastTitleBy !== undefined) return lastTitleBy === OrganizeActor.Owner;
  return createdBy === PanelActor.Owner;
}
