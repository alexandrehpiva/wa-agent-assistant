import { MergeDialog } from "../merge/MergeDialog.js";
import { ArchiveFolderDialog } from "./ArchiveFolderDialog.js";
import { EditSubjectDialog } from "./EditSubjectDialog.js";
import { FolderFormDialog } from "./FolderFormDialog.js";
import { HistoryDialog } from "./HistoryDialog.js";
import { MoveDialog } from "./MoveDialog.js";
import type { OrganizeRequest } from "./requests.js";

/** The window for the request, or nothing when there is none. */
export function OrganizeDialog({
  request,
  onClose,
}: {
  request: OrganizeRequest | null;
  onClose: () => void;
}) {
  if (!request) return null;
  switch (request.kind) {
    case "move":
      return <MoveDialog subjects={request.subjects} onMoved={request.onMoved} onClose={onClose} />;
    case "merge":
      return <MergeDialog source={request.subject} onClose={onClose} />;
    case "edit-subject":
      return <EditSubjectDialog subject={request.subject} onClose={onClose} />;
    case "subject-history":
      return (
        <HistoryDialog
          scope={{ kind: "subject", id: request.subject.id }}
          name={request.subject.title}
          onClose={onClose}
        />
      );
    case "folder-form":
      return <FolderFormDialog group={request.group} onClose={onClose} />;
    case "archive-folder":
      return <ArchiveFolderDialog group={request.group} onClose={onClose} />;
    case "folder-history":
      return (
        <HistoryDialog
          scope={{ kind: "group", id: request.group.id }}
          name={request.group.title}
          onClose={onClose}
        />
      );
    case "batch-history":
      return (
        <HistoryDialog scope={{ kind: "batch", id: request.batchId }} name={request.name} onClose={onClose} />
      );
  }
}
