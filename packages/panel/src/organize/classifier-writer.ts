import { OrganizeActor, RuleCode, StepName, SubjectState } from "../contracts/domain.js";
import { ActionError } from "../contracts/errors.js";
import type { OrganizeStore } from "../contracts/organize.js";
import { ClassifierWriteResult, type ClassifierWriter } from "../contracts/ports.js";
import { retitleWriteVerdict, statusWriteVerdict } from "./classifier-rules.js";
import { notFound } from "./errors.js";
import { executeStep } from "./executor.js";
import { requirePendingItem, requireSubject } from "./load.js";
import { setPendingStatus } from "./pending.js";
import { followTombstone } from "./redirects.js";
import type { AnyStepRequest, StepEnv } from "./types.js";

/** The rules that mean "nothing to write now": the value is already there, or the subject stopped being live. */
const NOTHING_TO_WRITE: ReadonlySet<unknown> = new Set([RuleCode.NoChange, RuleCode.SubjectNotLive]);

/** What the classifier takes as a skip and not as a failure: a lock, or nothing left to write. */
function skipOf(error: unknown): ClassifierWriteResult | null {
  if (!(error instanceof ActionError)) return null;
  if (error.code === "locked") return ClassifierWriteResult.Locked;
  if (error.code === "rule_violation" && NOTHING_TO_WRITE.has(error.details?.rule)) {
    return ClassifierWriteResult.Unchanged;
  }
  return null;
}

/**
 * The classifier's writes, through the same executor as every other author (actor `classifier`): a lock refuses them
 * (skipped, no row), every write that happens leaves a change row, and none counts for the hourly limit. Each write is
 * its own transaction.
 */
export function createClassifierWriter(store: OrganizeStore, now: () => number = Date.now): ClassifierWriter {
  const envOf = (occurredAt?: number): StepEnv => ({
    actor: OrganizeActor.Classifier,
    reason: null,
    batchId: null,
    proposalId: null,
    now,
    ...(occurredAt === undefined ? {} : { occurredAt }),
  });

  async function step(request: AnyStepRequest, occurredAt?: number) {
    return store.transaction((data) => executeStep(data, envOf(occurredAt), request));
  }

  return {
    async createSubject({ title, status, at }) {
      const outcome = await store.transaction(async (data) => {
        const done = await executeStep(data, envOf(at), {
          tool: StepName.SubjectCreate,
          input: { title, status },
        });
        return { done, subject: await requireSubject(data, done.effect.createdId ?? "") };
      });
      const change = outcome.done.changes[0];
      if (change === undefined) throw new Error("subject_create must write a change");
      return { subject: outcome.subject, changeId: change.id };
    },

    async placeable(subjectId) {
      try {
        const { subject } = await followTombstone(store.read, subjectId);
        return subject.state === SubjectState.Open || subject.state === SubjectState.Closed ? subject : null;
      } catch (error) {
        if (error instanceof ActionError && error.code === "not_found") return null;
        throw error;
      }
    },

    async setStatus(subjectId, status) {
      const verdict = statusWriteVerdict(await requireSubject(store.read, subjectId), status);
      if (verdict !== ClassifierWriteResult.Applied) return { result: verdict, changeId: null };
      try {
        const outcome = await step({
          tool: StepName.SubjectEdit,
          input: { subjectId, field: "status", value: status },
        });
        return { result: ClassifierWriteResult.Applied, changeId: outcome.changes[0]?.id ?? null };
      } catch (error) {
        const skipped = skipOf(error);
        if (skipped === null) throw error;
        return { result: skipped, changeId: null };
      }
    },

    async setPending(eventId, status, at) {
      const { event, change } = await store.transaction((data) =>
        setPendingStatus(data, envOf(at), eventId, status),
      );
      return { event, changeId: change?.id ?? null };
    },

    async retitlePending(eventId, title) {
      const event = await store.read.events.get(eventId);
      if (event === null) throw notFound("event", eventId);
      requirePendingItem(event);
      const holder = event.subjectId === null ? null : await store.read.subjects.get(event.subjectId);
      const verdict = retitleWriteVerdict(event, holder, title);
      if (verdict !== ClassifierWriteResult.Applied) return { result: verdict, event: null, changeId: null };
      try {
        const outcome = await step({ tool: StepName.PendingRename, input: { eventId, title } });
        const event = await store.read.events.get(eventId);
        return { result: ClassifierWriteResult.Applied, event, changeId: outcome.changes[0]?.id ?? null };
      } catch (error) {
        const skipped = skipOf(error);
        if (skipped === null) throw error;
        return { result: skipped, event: null, changeId: null };
      }
    },
  };
}
