/**
 * The duty measurement of the classifier (assistant ADR 0007, spec section 9): when a batch holds the assistant's reply
 * to a turn and the classifier, while processing it, resolves or opens a pending item or changes a status, that is
 * something the assistant could have done in the turn. Each such effect is recorded once, with the time window of the
 * batch, and the health screen reads them against the turns the assistant reports.
 *
 * Only structure decides: the kind the classifier gave each item (`assistant_reply`), the pending changes it applied
 * and the status updates it made. No message text is read, kept or logged here, and a failure to record never stops the
 * ingest: the numbers are indicative and block nothing.
 */
import { type ClassifierCorrection, ClassifierCorrectionKind } from "@wa-agent/contracts";
import { EventKind, type PanelEvent, PendingStatus, type SelfChatMessage } from "../contracts/domain.js";
import type { ClassifierOutput, Repositories } from "../contracts/ports.js";

type Correction = Omit<ClassifierCorrection, "at">;

/** What apply did in one batch, collected as it goes; `flush` turns it into records. */
export class CorrectionTracker {
  private readonly found: { kind: Correction["kind"]; subjectId: string }[] = [];

  /** A pending item was opened in the batch, on this subject (`null`: not placed in any subject). */
  opened(subjectId: string | null): void {
    if (subjectId !== null) this.found.push({ kind: ClassifierCorrectionKind.PendingOpened, subjectId });
  }

  /** The pending changes of the batch: those that left an item done are resolutions. */
  settled(events: readonly PanelEvent[]): void {
    for (const event of events) {
      if (event.subjectId !== null && event.pending?.status === PendingStatus.Done) {
        this.found.push({ kind: ClassifierCorrectionKind.PendingResolved, subjectId: event.subjectId });
      }
    }
  }

  /** The classifier changed the status of this subject. */
  statusChanged(subjectId: string): void {
    this.found.push({ kind: ClassifierCorrectionKind.StatusChanged, subjectId });
  }

  /**
   * Records what was found when the batch holds an assistant reply, with the batch window. Returns how many were
   * recorded. A storage failure goes to `warn` and is not rethrown.
   */
  async flush(
    deps: {
      repos: Pick<Repositories, "corrections">;
      clock?: () => number;
      warn?: (message: string, fields?: Record<string, unknown>) => void;
    },
    batch: readonly SelfChatMessage[],
    items: ClassifierOutput["items"],
  ): Promise<number> {
    if (this.found.length === 0 || batch.length === 0) return 0;
    const seqs = new Set(batch.map((message) => message.seq));
    const holdsAssistantReply = items.some(
      (item) => seqs.has(item.seq) && item.kind === EventKind.AssistantReply,
    );
    if (!holdsAssistantReply) return 0;
    const turnWindow = {
      from: Math.min(...batch.map((message) => message.at)),
      to: Math.max(...batch.map((message) => message.at)),
    };
    try {
      await deps.repos.corrections.record(
        this.found.map((entry) => ({ ...entry, turnWindow })),
        (deps.clock ?? Date.now)(),
      );
      return this.found.length;
    } catch (error) {
      // The measurement is indicative: losing a record must not undo or repeat a batch that was already applied.
      deps.warn?.("classifier corrections were not recorded", {
        reason: error instanceof Error ? error.name : "unknown",
      });
      return 0;
    }
  }
}
