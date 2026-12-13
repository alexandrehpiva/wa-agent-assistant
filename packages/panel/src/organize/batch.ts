import {
  type BatchResponse,
  type BatchStep,
  type BatchStepResult,
  BatchStepStatus,
  PREVIEW_ID_PREFIX,
  type StepEffect,
  type StepError,
} from "@wa-agent/contracts";
import { ActionError } from "../contracts/errors.js";
import type { OrganizeData } from "../contracts/organize.js";
import { executeStep } from "./executor.js";
import { Aliases } from "./refs.js";
import { totalsOf } from "./totals.js";
import type { AnyStepRequest, StepEnv, StepOutcome, Touched } from "./types.js";

export interface BatchRunOptions {
  /** A preview: refusals are reported and the run goes on; created ids are shown as `preview:<as>`. */
  dryRun: boolean;
  /** The index to report for the step at each position, when the list is a subset of what the caller showed. */
  indexes?: readonly number[];
}

export interface BatchRun {
  /** `batchId` is left null: only the caller that commits knows whether it is the real one. */
  response: BatchResponse;
  outcomes: StepOutcome[];
}

/** The ids a preview gives to what it created, so a dry run never shows an id that will not exist. */
class PreviewIds {
  private readonly shown = new Map<string, string>();

  constructor(private readonly enabled: boolean) {}

  bind(realId: string, step: BatchStep, index: number): void {
    if (this.enabled) this.shown.set(realId, `${PREVIEW_ID_PREFIX}${step.as ?? `#${index}`}`);
  }

  show = (id: string): string => this.shown.get(id) ?? id;
}

function renderEffect(effect: StepEffect, show: (id: string) => string): StepEffect {
  const { target, createdId, repointed, ...rest } = effect;
  return {
    ...rest,
    ...(target === undefined ? {} : { target: { ...target, id: show(target.id) } }),
    ...(createdId === undefined ? {} : { createdId: show(createdId) }),
    ...(repointed === undefined ? {} : { repointed: repointed.map(show) }),
  };
}

/** The refusal of one step as the preview reports it: the code and the typed details, never the message. */
function errorOf(error: ActionError): StepError {
  // The engine throws only the codes and details of spec section 4, which is what `StepError` describes.
  return {
    code: error.code,
    ...(error.details === undefined ? {} : { details: error.details }),
  } as StepError;
}

/** A failed apply is the error of the failing step with its position (spec section 4). */
function withPosition(error: ActionError, index: number, tool: string): ActionError {
  return new ActionError(error.code, error.message, { ...(error.details ?? {}), stepIndex: index, tool });
}

function requestOf(step: BatchStep, input: Record<string, unknown>): AnyStepRequest {
  // `input` is the step's own input with the `{ ref }` ids replaced, so it still has the shape its tool expects.
  return { tool: step.tool, input, expectedVersion: step.expectedVersion } as AnyStepRequest;
}

/**
 * Runs the steps of a batch in order against the state the previous ones left, inside the transaction `data` is bound
 * to, calling the same executor as a single step. An apply stops at the first refusal and throws it (the caller aborts
 * the transaction: all or nothing). A dry run reports every step instead: a refused step leaves the data as it found
 * it (the handlers validate before they write), so the next steps are evaluated, except those that cite something a
 * refused step was to create, which are `skipped`. The caller aborts the transaction after a dry run.
 */
export async function runBatchSteps(
  data: OrganizeData,
  env: StepEnv,
  steps: readonly BatchStep[],
  options: BatchRunOptions,
): Promise<BatchRun> {
  const aliases = new Aliases();
  const previewIds = new PreviewIds(options.dryRun);
  const results: BatchStepResult[] = [];
  const outcomes: StepOutcome[] = [];
  const touched: Touched = { subjectIds: [], groupIds: [] };
  const applied = options.dryRun ? BatchStepStatus.WouldApply : BatchStepStatus.Applied;

  for (const [position, step] of steps.entries()) {
    const index = options.indexes?.[position] ?? position;
    try {
      const resolved = aliases.resolve(step.input as Record<string, unknown>);
      aliases.declare(step);
      if (resolved.skipped) {
        results.push({ index, tool: step.tool, status: BatchStepStatus.Skipped, effect: null, error: null });
        continue;
      }
      const outcome = await executeStep(data, env, requestOf(step, resolved.input));
      if (outcome.effect.createdId !== undefined) {
        aliases.bind(step, outcome.effect.createdId);
        previewIds.bind(outcome.effect.createdId, step, index);
      }
      outcomes.push(outcome);
      touched.subjectIds.push(...outcome.touched.subjectIds);
      touched.groupIds.push(...outcome.touched.groupIds);
      results.push({
        index,
        tool: step.tool,
        status: applied,
        effect: renderEffect(outcome.effect, previewIds.show),
        error: null,
        ...(options.dryRun ? {} : { changeIds: outcome.changes.map((change) => change.id) }),
      });
    } catch (error) {
      if (!(error instanceof ActionError)) throw error;
      if (!options.dryRun) throw withPosition(error, index, step.tool);
      results.push({
        index,
        tool: step.tool,
        status: BatchStepStatus.Refused,
        effect: null,
        error: errorOf(error),
      });
    }
  }

  const ok = results.every((result) => result.status === applied);
  const totals = await totalsOf(data, touched, previewIds.show);
  return { response: { dryRun: options.dryRun, ok, batchId: null, steps: results, totals }, outcomes };
}
