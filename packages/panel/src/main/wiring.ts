import pino from "pino";
import { ClaudeCliClassifier } from "../classifier/index.js";
import { SocketChatClient, SocketDaemonClient } from "../daemon/index.js";
import { type IngestLogger, startIngest } from "../ingest/index.js";
import { createClassifierWriter } from "../organize/classifier-writer.js";
import type { ServeOptions } from "./compose.js";

/** Ingest logs carry counts, seqs and ids only (never message text), so they can go to the process log. */
function ingestLogger(): IngestLogger {
  const log = pino({ name: "ingest" });
  return {
    info: (message, fields) => log.info(fields ?? {}, message),
    warn: (message, fields) => log.warn(fields ?? {}, message),
    error: (message, fields) => log.error(fields ?? {}, message),
  };
}

/** The real daemon client and the ingest, plugged into `wa-panel serve`. */
export const wiring: Pick<ServeOptions, "createDaemon" | "createChatDaemon" | "startIngest"> = {
  createDaemon({ socketPath, config }) {
    return new SocketDaemonClient({ socketPath, language: config.language });
  },
  createChatDaemon({ socketPath }) {
    return new SocketChatClient({ socketPath });
  },
  startIngest({ repos, organize, daemon, bus, config }) {
    const classifier = new ClaudeCliClassifier({
      command: config.classifier.command,
      model: config.classifier.model,
      timeoutMs: config.classifier.timeoutMs,
      language: config.language,
    });
    return startIngest({
      daemon,
      classifier,
      repos,
      writer: createClassifierWriter(organize),
      bus,
      logger: ingestLogger(),
      config: {
        language: config.language,
        batchSize: config.classifier.batchSize,
        debounceMs: config.classifier.debounceMs,
        pollTimeoutMs: config.ingest.pollTimeoutMs,
        backfillHours: config.ingest.backfillHours,
        backfillMax: config.ingest.backfillMax,
        reviewIntervalMs: config.ingest.reviewIntervalMs,
        reviewIdleMs: config.ingest.reviewIdleMs,
        retryBaseMs: config.ingest.retryBaseMs,
        retryMaxMs: config.ingest.retryMaxMs,
      },
    });
  },
};
