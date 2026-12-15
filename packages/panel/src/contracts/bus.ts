/**
 * In-process change bus. Every write goes through the panel's own process, so the live stream (SSE) only needs
 * to hear about changes made here (ADR 0002).
 */
export type Change =
  | { type: "subject"; subjectId: string }
  | { type: "event"; eventId: string; subjectId: string | null }
  | { type: "view"; viewId: string; subjectId: string | null }
  | { type: "ingest" }
  | { type: "group"; groupId: string }
  | { type: "organize"; batchId: string }
  | { type: "organize"; changeId: string }
  | { type: "proposal"; proposalId: string }
  | { type: "notification"; notificationId: string };

export interface ChangeBus {
  publish(change: Change): void;
  subscribe(listener: (change: Change) => void): () => void;
}

export function createChangeBus(): ChangeBus {
  const listeners = new Set<(change: Change) => void>();
  return {
    publish(change) {
      for (const listener of listeners) {
        try {
          listener(change);
        } catch {
          // A failing listener (a closed stream) must not stop the others.
        }
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
