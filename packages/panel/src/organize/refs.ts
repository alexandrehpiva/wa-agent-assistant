import type { BatchStep } from "@wa-agent/contracts";
import { RuleCode, StepName } from "../contracts/domain.js";
import { ruleViolation } from "./errors.js";

/** What a `{ ref }` stands for: the folder or the subject an earlier step of the batch creates. */
export type RefKind = "group" | "subject";

/** Only these steps create something a later step can cite (spec section 5.4). */
const CREATED_KIND: Partial<Record<StepName, RefKind>> = {
  [StepName.GroupCreate]: "group",
  [StepName.SubjectCreate]: "subject",
};

/** The input keys that hold a folder id, and those that hold a subject id: a `{ ref }` takes the kind of its key. */
const GROUP_KEYS: ReadonlySet<string> = new Set(["groupId"]);
const SUBJECT_KEYS: ReadonlySet<string> = new Set(["subjectId", "toSubjectId", "fromSubjectId"]);

/** An alias a step gave with `as`. `id` is null while the step that makes it did not create it (it was refused). */
interface Alias {
  kind: RefKind | null;
  id: string | null;
}

export type Resolved =
  | { skipped: false; input: Record<string, unknown> }
  /** An alias this step cites was never created, because the step that makes it was refused. */
  | { skipped: true };

function isRef(value: unknown): value is { ref: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    "ref" in value &&
    typeof (value as { ref: unknown }).ref === "string"
  );
}

/** The aliases a step's input cites with `{ ref }`, in the order of its keys. */
export function citedAliases(input: Record<string, unknown>): string[] {
  return Object.values(input).flatMap((value) => (isRef(value) ? [value.ref] : []));
}

/** The aliases of a batch, in the order its steps are evaluated. */
export class Aliases {
  private readonly known = new Map<string, Alias>();

  /** S-08: an `as` is unique in the batch (any step may carry one, even one that creates nothing). */
  declare(step: BatchStep): void {
    if (step.as === undefined) return;
    if (this.known.has(step.as)) throw ruleViolation(RuleCode.DuplicateAlias);
    this.known.set(step.as, { kind: CREATED_KIND[step.tool] ?? null, id: null });
  }

  /** The step created `id`: from here on `{ ref }` resolves to it. */
  bind(step: BatchStep, id: string): void {
    const alias = step.as === undefined ? undefined : this.known.get(step.as);
    if (alias !== undefined) alias.id = id;
  }

  /** Replaces every `{ ref }` of the input with the id it stands for. */
  resolve(input: Record<string, unknown>): Resolved {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input)) {
      if (!isRef(value)) {
        out[key] = value;
        continue;
      }
      const wanted: RefKind | null = GROUP_KEYS.has(key) ? "group" : SUBJECT_KEYS.has(key) ? "subject" : null;
      const alias = this.known.get(value.ref);
      // Unknown, declared by a later step, a step that creates nothing, or a folder where a subject is wanted.
      if (wanted === null || alias === undefined || alias.kind !== wanted) {
        throw ruleViolation(RuleCode.UnknownReference);
      }
      if (alias.id === null) return { skipped: true };
      out[key] = alias.id;
    }
    return { skipped: false, input: out };
  }
}
