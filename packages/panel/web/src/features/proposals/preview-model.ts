import { PanelErrorCode } from "@wa-agent/contracts";
import type { BatchResponse, BatchStepResult } from "../../api/types.js";

/** What the preview says about each step, by the index of the step in the suggestion. */
export interface StepVerdict {
  /** The step would be refused for a reason that is not a lock: it cannot be applied as it is. */
  invalid: BatchStepResult | null;
  /** The step touches something locked (the owner may apply it anyway). */
  lockMark: boolean;
}

/**
 * Lines the preview up with the steps of the suggestion. A preview normally lists every step by its `index`; when it
 * lists only the steps that were going to apply (the answer to an apply that left some out) its entries follow the
 * order of the steps that remained, so they are mapped back to the steps' own positions.
 */
export function alignPreview(
  preview: BatchResponse,
  stepCount: number,
  left: ReadonlySet<number>,
): Map<number, BatchStepResult> {
  const byIndex = new Map<number, BatchStepResult>();
  const remaining = Array.from({ length: stepCount }, (_, index) => index).filter(
    (index) => !left.has(index),
  );
  const followsRemaining = preview.steps.length !== stepCount && preview.steps.length === remaining.length;
  preview.steps.forEach((step, position) => {
    byIndex.set(followsRemaining ? (remaining[position] ?? step.index) : step.index, step);
  });
  return byIndex;
}

/**
 * Reads a step's verdict. A refusal for a lock is only a mark: the owner's apply ignores locks. Any other refusal
 * makes the step invalid. A skipped step (it depends on one that was refused) is invalid only in a preview the owner
 * asked for just now (`fresh`), where locks were already ignored; in the one stored with the suggestion the refusal it
 * depends on may have been a lock.
 */
export function verdictOf(step: BatchStepResult | undefined, fresh: boolean): StepVerdict {
  if (!step) return { invalid: null, lockMark: false };
  if (step.status === "refused") {
    return step.error?.code === PanelErrorCode.Locked
      ? { invalid: null, lockMark: true }
      : { invalid: step, lockMark: false };
  }
  if (step.status === "skipped" && fresh) return { invalid: step, lockMark: false };
  return { invalid: null, lockMark: false };
}
