/**
 * What the assistant reads of a record's author. The contract's tolerant read schemas carry `titleBy` (who last wrote
 * the title) and a folder's `createdBy`; an older panel that lacks them reads as "creator only".
 *
 * Trust: a title is the owner's only when the last writer was the owner. `titleBy` (an organization actor) wins over
 * `createdBy` (a record actor); without either, the title is not trusted. Both enums name the owner the same way,
 * and the decision never looks at the words.
 */

import {
  OrganizeActor,
  PanelActor,
  type PanelEvent,
  type PanelGroup,
  type PanelSubject,
  panelEventSchema,
  panelGroupSchema,
  panelSubjectSchema,
  subjectDetailSchema,
} from "@wa-agent/contracts";
import { z } from "zod";

export const subjectReadSchema = panelSubjectSchema;
export type SubjectRead = PanelSubject;

export const eventReadSchema = panelEventSchema;
export type EventRead = PanelEvent;

export const groupReadSchema = panelGroupSchema;
export type GroupRead = PanelGroup;

export const subjectsReadSchema = z.object({ subjects: z.array(subjectReadSchema) });
export const subjectReadResponseSchema = z.object({ subject: subjectReadSchema });
export const eventsReadSchema = z.object({
  events: z.array(eventReadSchema),
  subject: subjectReadSchema.optional(),
  redirectedFrom: z.string().min(1).max(128).optional(),
});
export const groupsReadSchema = z.object({ groups: z.array(groupReadSchema) });
export const subjectDetailReadSchema = subjectDetailSchema;
export type SubjectDetailRead = z.infer<typeof subjectDetailReadSchema>;

/** True when the owner wrote the title last: `titleBy`, else the creator. */
export function ownerWroteTitle(createdBy: string | undefined, lastTitleBy: string | undefined): boolean {
  if (lastTitleBy !== undefined) return lastTitleBy === OrganizeActor.Owner;
  return createdBy === PanelActor.Owner;
}
