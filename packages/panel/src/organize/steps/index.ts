import { StepName } from "../../contracts/domain.js";
import type { OwnerStepName, StepHandler } from "../types.js";
import { eventsMove } from "./events-move.js";
import { groupArchive } from "./group-archive.js";
import { groupCreate } from "./group-create.js";
import { groupEdit } from "./group-edit.js";
import { groupLock, groupReactivate, subjectLock } from "./owner-only.js";
import { pendingRename } from "./pending-rename.js";
import { sessionLink } from "./session-link.js";
import { sessionUnlink } from "./session-unlink.js";
import { subjectCreate } from "./subject-create.js";
import { subjectEdit } from "./subject-edit.js";
import { subjectMove } from "./subject-move.js";
import { subjectRedirect } from "./subject-redirect.js";
import { subjectRename } from "./subject-rename.js";
import { subjectState } from "./subject-state.js";

/**
 * The handler of each step, by name. The executor looks a handler up by `request.tool`; the type of each input is
 * tied to its name by `StepRequest`, and the lookup is cast once, there.
 */
export const STEP_HANDLERS: Record<StepName | OwnerStepName, StepHandler<never>> = {
  [StepName.GroupCreate]: groupCreate,
  [StepName.GroupEdit]: groupEdit,
  [StepName.GroupArchive]: groupArchive,
  [StepName.SubjectCreate]: subjectCreate,
  [StepName.SubjectRename]: subjectRename,
  [StepName.SubjectEdit]: subjectEdit,
  [StepName.SubjectMove]: subjectMove,
  [StepName.SubjectState]: subjectState,
  [StepName.EventsMove]: eventsMove,
  [StepName.PendingRename]: pendingRename,
  [StepName.SessionLink]: sessionLink,
  [StepName.SessionUnlink]: sessionUnlink,
  [StepName.SubjectRedirect]: subjectRedirect,
  subject_lock: subjectLock,
  group_lock: groupLock,
  group_reactivate: groupReactivate,
} as Record<StepName | OwnerStepName, StepHandler<never>>;
