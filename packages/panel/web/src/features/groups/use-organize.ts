import { StepName } from "@wa-agent/contracts";
import { useCallback, useMemo, useState } from "react";
import type { GroupCreateBody, SubjectPatchBody, UndoTarget } from "../../api/client.js";
import type { BatchBody, GroupPatchBody, GroupView, Subject } from "../../api/types.js";
import { useApi, useCache, useToastStore } from "../../data/context.js";
import { isOrganizationQuery } from "../../data/keys.js";
import { useUndoToastSeconds } from "../../data/organize-settings.js";
import { t } from "../../i18n/pt-BR.js";
import { type Direction, reorderPatches } from "./group-order.js";
import { leavesScreenStale, organizeErrorMessage, undoErrorMessage } from "./organize-errors.js";

export type OrganizeResult = { ok: true } | { ok: false; message: string };

export type MoveTarget = { kind: "folder"; groupId: string | null } | { kind: "new-folder"; title: string };

export interface FolderInput {
  title: string;
  description: string;
  color: GroupView["color"];
}

export interface SubjectInput {
  title: string;
  status: string;
  description: string;
}

/** Name the batch gives to a folder it creates, so the moves after it can point at it. */
const NEW_FOLDER_ALIAS = "new-folder";

type Step = BatchBody["steps"][number];

/** True when any of the given folders or subjects is locked: the owner may change it, and is told so. */
export const touchesLocked = (...items: ReadonlyArray<{ locked: boolean } | null | undefined>): boolean =>
  items.some((item) => item?.locked === true);

/**
 * Every write of the organization screen, as functions that answer `{ ok }` or the message to show. A write never
 * throws into the component: the message is already product text. After each write (and after a refusal that
 * leaves the screen stale) the screen reads the affected lists again.
 */
export function useOrganize() {
  const api = useApi();
  const cache = useCache();
  const toasts = useToastStore();
  const toastSeconds = useUndoToastSeconds();
  const [pending, setPending] = useState(0);

  const refresh = useCallback(() => cache.invalidate(isOrganizationQuery), [cache]);

  const run = useCallback(
    async (
      locked: boolean,
      work: () => Promise<unknown>,
      describeFailure?: (cause: unknown) => string | undefined,
    ): Promise<OrganizeResult> => {
      setPending((count) => count + 1);
      try {
        await work();
        refresh();
        if (locked) toasts.push({ text: t.organization.lockedNotice.touched, seconds: toastSeconds() });
        return { ok: true };
      } catch (cause) {
        if (leavesScreenStale(cause)) refresh();
        return { ok: false, message: describeFailure?.(cause) ?? organizeErrorMessage(cause) };
      } finally {
        setPending((count) => count - 1);
      }
    },
    [refresh, toasts, toastSeconds],
  );

  const actions = useMemo(() => {
    const patchGroups = async (group: GroupView, patches: GroupPatchBody[]) => {
      // Only the first write carries the version the owner was looking at: each write bumps it.
      for (const [index, patch] of patches.entries()) {
        await api.patchGroup(group.id, index === 0 ? { ...patch, expectedVersion: group.version } : patch);
      }
    };

    const moveStep = (subject: Subject, groupId: string | { ref: string } | null): Step => ({
      tool: StepName.SubjectMove,
      input: { subjectId: subject.id, groupId },
      expectedVersion: subject.version,
    });

    return {
      createFolder: (input: Partial<FolderInput> & { title: string }) => {
        const body: GroupCreateBody = { title: input.title };
        if (input.description) body.description = input.description;
        if (input.color) body.color = input.color;
        return run(false, () => api.createGroup(body));
      },

      editFolder: (group: GroupView, input: FolderInput) => {
        const patches: GroupPatchBody[] = [];
        if (input.title !== group.title) patches.push({ field: "title", value: input.title });
        const description = input.description === "" ? null : input.description;
        if (description !== group.description) patches.push({ field: "description", value: description });
        if (input.color !== group.color) patches.push({ field: "color", value: input.color });
        if (patches.length === 0) return Promise.resolve<OrganizeResult>({ ok: true });
        return run(touchesLocked(group), () => patchGroups(group, patches));
      },

      setFolderLocked: (group: GroupView, locked: boolean) =>
        run(false, () => patchGroups(group, [{ field: "locked", value: locked }])),

      setFolderArchived: (group: GroupView, archived: boolean) =>
        run(touchesLocked(group), () =>
          patchGroups(group, [{ field: "state", value: archived ? "archived" : "active" }]),
        ),

      /** Takes the subjects out of the folder and archives it, all in one batch (one undo brings it all back). */
      archiveFolderWithSubjects: (group: GroupView, subjects: readonly Subject[]) =>
        run(touchesLocked(group, ...subjects), () =>
          api.organizeBatch({
            steps: [
              ...subjects.map((subject) => moveStep(subject, null)),
              { tool: StepName.GroupArchive, input: { groupId: group.id } },
            ],
          }),
        ),

      reorderFolder: (sorted: readonly GroupView[], group: GroupView, direction: Direction) => {
        const patches = reorderPatches(sorted, group.id, direction);
        if (!patches) return Promise.resolve<OrganizeResult>({ ok: true });
        return run(touchesLocked(group), async () => {
          for (const patch of patches) {
            const target = sorted.find((candidate) => candidate.id === patch.id) ?? group;
            await patchGroups(target, [{ field: "order", value: patch.order }]);
          }
        });
      },

      editSubject: (subject: Subject, input: SubjectInput) =>
        run(touchesLocked(subject), async () => {
          const patch: SubjectPatchBody = {};
          if (input.title !== subject.title) patch.title = input.title;
          if (input.status !== subject.status) patch.status = input.status;
          const description = input.description === "" ? null : input.description;
          if (description !== subject.description) patch.description = description;
          if (Object.keys(patch).length === 0) return;
          await api.patchSubject(subject.id, { ...patch, expectedVersion: subject.version });
        }),

      setSubjectLocked: (subject: Subject, locked: boolean) =>
        run(false, () => api.patchSubject(subject.id, { locked, expectedVersion: subject.version })),

      setSubjectState: (subject: Subject, state: "open" | "closed") =>
        run(touchesLocked(subject), () =>
          api.patchSubject(subject.id, { state, expectedVersion: subject.version }),
        ),

      /**
       * Puts subjects in a folder (or takes them out), or in a folder created on the way. One subject going into an
       * existing folder is a plain edit of the subject; anything else is one batch, so one undo reverts it all.
       */
      moveSubjects: (
        subjects: readonly Subject[],
        target: MoveTarget,
        folders: { from: ReadonlyArray<GroupView | undefined>; to: GroupView | null },
      ) => {
        const locked = touchesLocked(...subjects, ...folders.from, folders.to);
        const [only] = subjects;
        if (target.kind === "folder" && only && subjects.length === 1) {
          return run(locked, () =>
            api.patchSubject(only.id, { groupId: target.groupId, expectedVersion: only.version }),
          );
        }
        const steps: Step[] = [];
        let destination: string | { ref: string } | null = null;
        if (target.kind === "new-folder") {
          steps.push({ tool: StepName.GroupCreate, input: { title: target.title }, as: NEW_FOLDER_ALIAS });
          destination = { ref: NEW_FOLDER_ALIAS };
        } else {
          destination = target.groupId;
        }
        for (const subject of subjects) {
          if (target.kind === "folder" && subject.groupId === target.groupId) continue;
          steps.push(moveStep(subject, destination));
        }
        if (steps.length === 0) return Promise.resolve<OrganizeResult>({ ok: true });
        return run(locked, () => api.organizeBatch({ steps }));
      },

      undo: (target: UndoTarget) => run(false, () => api.undo(target), undoErrorMessage),
    };
  }, [api, run]);

  /** Shows the message of a failed write as a notice, for actions that have no form of their own. */
  const report = useCallback(
    (result: OrganizeResult) => {
      if (!result.ok) toasts.push({ text: result.message, tone: "error", seconds: toastSeconds() });
    },
    [toasts, toastSeconds],
  );

  return { busy: pending > 0, ...actions, report };
}

export type Organize = ReturnType<typeof useOrganize>;
