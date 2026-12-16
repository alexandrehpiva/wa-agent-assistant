import {
  type ChangeTargetKind,
  type Group,
  OrganizeActor,
  type Actor as StoredActorType,
  type Subject,
} from "../contracts/domain.js";
import { locked, versionConflict } from "./errors.js";

/** Who wrote a stored record: the assistant and sessions are both the agent there. */
export function storedActorOf(actor: OrganizeActor): StoredActorType {
  if (actor === OrganizeActor.Owner) return "owner";
  if (actor === OrganizeActor.Classifier) return "classifier";
  return "agent";
}

export const isAgentActor = (actor: OrganizeActor): boolean =>
  actor === OrganizeActor.Assistant || actor === OrganizeActor.Session;

/** S-06: a locked target refuses everyone but the owner. */
export function assertUnlocked(
  actor: OrganizeActor,
  kind: ChangeTargetKind,
  entity: Pick<Subject | Group, "id" | "locked">,
): void {
  if (actor !== OrganizeActor.Owner && entity.locked) throw locked(kind, entity.id);
}

/** S-07: when the caller gave `expectedVersion`, it must be the current version of the target. */
export function assertExpectedVersion(
  kind: ChangeTargetKind,
  entity: Pick<Subject | Group, "id" | "version">,
  expectedVersion: number | undefined,
): void {
  if (expectedVersion !== undefined && expectedVersion !== entity.version) {
    throw versionConflict(kind, entity.id, expectedVersion, entity.version);
  }
}

/**
 * Who wrote the title a record has now: `titleBy`, or the creator when the record predates `titleBy` (the readers
 * treat a title written by anyone but the owner as unverified, and the agent is the assistant for that purpose).
 */
export function titleAuthorOf(entity: {
  titleBy?: OrganizeActor | undefined;
  createdBy: StoredActorType | OrganizeActor;
}): OrganizeActor {
  if (entity.titleBy !== undefined) return entity.titleBy;
  if (entity.createdBy === "agent") return OrganizeActor.Assistant;
  return entity.createdBy;
}
