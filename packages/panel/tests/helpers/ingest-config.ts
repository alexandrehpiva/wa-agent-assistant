import type { IngestConfig } from "../../src/ingest/types.js";

export function testConfig(overrides: Partial<IngestConfig> = {}): IngestConfig {
  return {
    language: "pt-BR",
    batchSize: 10,
    debounceMs: 30,
    pollTimeoutMs: 40,
    backfillHours: 24,
    backfillMax: 100,
    reviewIntervalMs: 3_600_000,
    reviewIdleMs: 3_600_000,
    retryBaseMs: 5,
    retryMaxMs: 20,
    ...overrides,
  };
}
