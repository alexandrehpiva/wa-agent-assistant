/**
 * Namespace `panelTools`: what the assistant tells the model when the panel refuses a `wa_panel_*` call. The
 * panel's own message is never copied for these codes (it could carry stored text); the structured `code` and
 * `details` travel beside the message so the model decides by code.
 */
export default {
  errors: {
    locked:
      "The {targetKind} {targetId} is locked by the owner, so nothing was changed. Do not try again: suggest the change with wa_panel_propose or ask the owner to unlock it.",
    versionConflict:
      "The {targetKind} {targetId} changed after you read it (expected version {expectedVersion}, now {currentVersion}), so nothing was changed. Read it again and decide again.",
    ruleViolation: {
      tombstoneNotEmpty:
        "A subject can only be turned into a redirect when it has no events and no pending items. Move its events first.",
      destinationInvalid:
        "The destination of a redirect must be an open or closed subject that is not the source and is not itself a redirect.",
      groupNotEmpty:
        "A folder can only be archived when it has no subjects. Move them out first with wa_panel_subject_move.",
      groupArchived:
        "A subject can only be moved into an active folder, and that folder is archived. Only the owner can reactivate it.",
      subjectNotLive:
        "That subject is merged or archived, so its state cannot change. Work on the subject it was merged into.",
      noChange: "The step would change nothing, so it was refused. Check the current value first.",
      unknownReference:
        "A step cites a { ref } to something that no earlier step of the batch creates. Only group_create and subject_create produce references, and the creating step comes first.",
      duplicateAlias: "Two steps of the batch use the same alias. Each alias (as) must be unique.",
      undoOfUndo: "An undo cannot be undone. To redo the change, make it again with the same tool.",
      unlisted: "The panel refused the step by the rule {rule}. Nothing was changed.",
    },
    undoBlocked: {
      one: "This change cannot be undone yet: {count} later change touches the same thing. Undo that one first (details.blockedBy names it), or make a new change instead.",
      other:
        "This change cannot be undone yet: {count} later changes touch the same thing. Undo those first (details.blockedBy names them), or make a new change instead.",
    },
    rateLimited:
      "The panel limit was reached ({limit} per {windowSec} seconds), so nothing was changed. Try again in {retryAfterSec} seconds, or tell the owner what you wanted to do.",
    proposalStale:
      "The proposal no longer fits the current state of the panel. details.preview shows what would be refused now.",
    batchStep: "Step {stepIndex} ({tool}) failed, so no step of the batch was applied. {reason}",
  },
} as const;
