import {
  createNotifyService,
  DEFAULT_NOTIFY_CONFIG,
  MemoryNotifyStore,
  type NotifyAuditEvent,
  type NotifyBinding,
  type NotifyConfig,
  NotifyTokenRegistry,
} from "../../../src/sessions/notify/index.js";
import { FakeClock } from "../../helpers/fake-clock.js";

/** Synthetic token: shows up only if some channel leaks (never a real secret). */
export const CANARY_TOKEN = "wn_CANARY-0000-synthetic-notify-token-0000";

export const BINDING: NotifyBinding = {
  delegationId: "dlg-1",
  sessionId: "sess-1111-2222",
  sessionName: "Radar reports",
  sessionCode: "a3f9c21e",
  assistantRunId: "run-77",
  depth: 1,
};

export function makeNotifyHarness(overrides: Partial<NotifyConfig> = {}, generate?: () => string) {
  const clock = new FakeClock();
  const config: NotifyConfig = { ...DEFAULT_NOTIFY_CONFIG, ...overrides };
  const tokens = new NotifyTokenRegistry({
    now: () => clock.now(),
    maxCalls: config.maxCallsPerToken,
    graceMs: config.tokenGraceMs,
    ...(generate ? { generate } : {}),
  });
  const store = new MemoryNotifyStore();
  const audit: NotifyAuditEvent[] = [];
  const logs: string[] = [];
  const ingested: { notificationId: string; kind: string }[] = [];
  let seq = 0;
  const service = createNotifyService({
    tokens,
    store,
    observer: { audit: (e) => audit.push(e), log: (l) => logs.push(l) },
    ingest: async (e) => {
      ingested.push({ notificationId: e.notificationId, kind: e.kind });
    },
    config: () => config,
    now: () => clock.now(),
    newId: () => `ntf:${++seq}`,
  });
  return { clock, config, tokens, store, audit, logs, ingested, service };
}
