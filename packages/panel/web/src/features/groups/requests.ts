import type { GroupView, Subject } from "../../api/types.js";

/** A window the organization screen can open. The list and the subject header share it. */
export type OrganizeRequest =
  | { kind: "move"; subjects: readonly Subject[]; onMoved?: () => void }
  | { kind: "merge"; subject: Subject }
  | { kind: "edit-subject"; subject: Subject }
  | { kind: "subject-history"; subject: Subject }
  | { kind: "folder-form"; group: GroupView | null }
  | { kind: "archive-folder"; group: GroupView }
  | { kind: "folder-history"; group: GroupView }
  /** What one set of changes did (a suggestion that was applied): the history of that batch. */
  | { kind: "batch-history"; batchId: string; name: string };
