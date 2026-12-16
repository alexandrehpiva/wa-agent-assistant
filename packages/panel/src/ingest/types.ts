import type { ChangeBus } from "../contracts/bus.js";
import type { ClassifierPort, ClassifierWriter, DaemonPort, Repositories } from "../contracts/ports.js";

/** Minimal logger. Callers pass counts and ids, never message text. */
export interface IngestLogger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface IngestConfig {
  /** Language of generated titles, statuses and summaries (e.g. `pt-BR`). */
  language: string;
  /** Most messages sent to the classifier in one call. */
  batchSize: number;
  /** How long a partial batch waits for more messages, counted from its first message, in ms. */
  debounceMs: number;
  /** Long-poll timeout towards the daemon, in ms. */
  pollTimeoutMs: number;
  /** First run: how far back to read, in hours. */
  backfillHours: number;
  /** First run: most messages to read. */
  backfillMax: number;
  /** A review of all open pending items runs at most this often, in ms. */
  reviewIntervalMs: number;
  /** A review also runs after this long without messages, when a batch came in since the last review, in ms. */
  reviewIdleMs: number;
  /** First retry delay after a failure, in ms; doubles on each failure. */
  retryBaseMs: number;
  /** Longest retry delay, in ms. */
  retryMaxMs: number;
}

export interface IngestDeps {
  daemon: DaemonPort;
  classifier: ClassifierPort;
  repos: Repositories;
  /** The classifier's organization writes (subjects, statuses, pending items), through the engine. */
  writer: ClassifierWriter;
  bus: ChangeBus;
  clock?: () => number;
  logger: IngestLogger;
  config: IngestConfig;
}

export interface IngestHandle {
  stop(): Promise<void>;
}

/** Dependencies with the defaults filled in. */
export interface IngestContext extends Omit<IngestDeps, "clock"> {
  clock: () => number;
}
