import { PANEL_LIMITS, StepName } from "@wa-agent/contracts";
import type { BatchResponse, BatchStep, PanelEvent, Subject } from "../../api/types.js";

export interface MergeInput {
  source: Subject;
  destination: Subject;
  /** Every event of the source. */
  events: readonly PanelEvent[];
  /** Events the owner unchecked: they stay in the source. */
  excluded: ReadonlySet<string>;
  /** The status the destination should have afterwards; the same as now means no edit. */
  status: string;
}

export interface MergePlan {
  steps: BatchStep[];
  /** The ids that move, newest first as listed. */
  movedIds: string[];
  /** Open pending items among the events that move. */
  movedOpenPending: number;
  /** How many events stay in the source because the owner unchecked them. */
  keptCount: number;
  /** True when nothing stays behind: the source becomes a tombstone. */
  redirects: boolean;
  /** Sessions of the source that the destination does not have yet. */
  sessionsToLink: Subject["sessions"];
  /** True when the final status differs from the destination's now. */
  editsStatus: boolean;
  /** More steps than a batch holds: the screen cannot do it in one go. */
  tooMany: boolean;
}

const chunk = <T>(items: readonly T[], size: number): T[][] => {
  const parts: T[][] = [];
  for (let at = 0; at < items.length; at += size) parts.push(items.slice(at, at + size));
  return parts;
};

/**
 * The steps that merge a subject into another, as the screen builds them: move the events (all, or the ones the owner
 * left checked), link the sessions the destination lacks, edit the status, and redirect the source. The redirect only
 * comes when no event stays behind: a tombstone must be empty, and an unchecked event means the owner wants the source
 * to go on. A partial merge also leaves the sessions where they are. No step carries `expectedVersion`: the steps run
 * one after another on the same subject, and each one raises its version.
 */
export function buildMergePlan({ source, destination, events, excluded, status }: MergeInput): MergePlan {
  const moved = events.filter((event) => !excluded.has(event.id));
  const movedIds = moved.map((event) => event.id);
  const keptCount = events.length - moved.length;
  const redirects = keptCount === 0;
  const known = new Set(destination.sessions.map((session) => session.code));
  const sessionsToLink = redirects ? source.sessions.filter((session) => !known.has(session.code)) : [];
  const editsStatus = redirects && status.trim() !== "" && status.trim() !== destination.status;

  const steps: BatchStep[] = chunk(movedIds, PANEL_LIMITS.eventsPerMove).map((eventIds) => ({
    tool: StepName.EventsMove,
    input: { eventIds, toSubjectId: destination.id },
  }));
  for (const session of sessionsToLink) {
    steps.push({
      tool: StepName.SessionLink,
      input: {
        subjectId: destination.id,
        code: session.code,
        ...(session.name ? { name: session.name } : {}),
      },
    });
  }
  if (editsStatus) {
    steps.push({
      tool: StepName.SubjectEdit,
      input: { subjectId: destination.id, field: "status", value: status.trim() },
    });
  }
  if (redirects) {
    steps.push({
      tool: StepName.SubjectRedirect,
      input: { fromSubjectId: source.id, toSubjectId: destination.id },
    });
  }

  return {
    steps: steps.length > PANEL_LIMITS.batchSteps ? [] : steps,
    movedIds,
    movedOpenPending: moved.filter((event) => event.pending?.status === "open").length,
    keptCount,
    redirects,
    sessionsToLink,
    editsStatus,
    tooMany: steps.length > PANEL_LIMITS.batchSteps,
  };
}

/** What the preview of the server says the destination will hold afterwards, when it says so. */
export function destinationAfter(
  preview: BatchResponse | null,
  destinationId: string,
): { events: number; pending: number } | null {
  const totals = preview?.totals.subjects.find((subject) => subject.id === destinationId);
  return totals ? { events: totals.eventCount, pending: totals.openPendingCount } : null;
}

/** The refused steps of a preview, in order: the owner reads why before applying. */
export function refusedSteps(preview: BatchResponse | null) {
  return (preview?.steps ?? []).filter((step) => step.status === "refused" && step.error !== null);
}
