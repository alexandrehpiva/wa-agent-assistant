/**
 * Common setup of the approval tests: fake clock, fake own-chat sender, in-memory store and simulated
 * runs. Nothing touches the network, the disk or the daemon.
 */
import {
  type ApprovalAuditEvent,
  type ApprovalRunLookup,
  type ApprovalServiceOptions,
  type ChatResolver,
  createApprovalService,
  createTierPolicy,
  type DefaultApprovalService,
} from "../../../src/agent/approvals/index.js";
import type { AgentStore, ApprovalRecord } from "../../../src/core/agent-ports.js";
import { FakeClock } from "../../helpers/fake-clock.js";
import { FakeLedger, FakeSelfSender } from "../../helpers/fake-self-sender.js";

export const SELF_JID = "5511900000000@s.whatsapp.net";
export const ALICE_JID = "5511911112222@s.whatsapp.net";

export class MemoryApprovalStore implements Pick<AgentStore, "approvals"> {
  readonly rows = new Map<string, { record: ApprovalRecord; codeHash: string }>();
  readonly approvals = {
    insert: (record: ApprovalRecord, codeHash: string) => {
      this.rows.set(record.id, { record: { ...record }, codeHash });
    },
    update: (id: string, patch: Partial<ApprovalRecord>) => {
      const row = this.rows.get(id);
      if (row) row.record = { ...row.record, ...patch };
    },
    get: (id: string) => this.rows.get(id)?.record ?? null,
    listPending: () => [...this.rows.values()].map((r) => r.record).filter((r) => r.status === "pending"),
    list: () => [...this.rows.values()].map((r) => r.record),
  };
}

export class FakeRuns implements ApprovalRunLookup {
  readonly runs = new Map<string, { active: boolean; tainted: boolean }>();
  readonly toolUses = new Map<string, { name: string; input: unknown }>();

  start(runId: string, tainted = false): void {
    this.runs.set(runId, { active: true, tainted });
  }
  end(runId: string): void {
    const run = this.runs.get(runId);
    if (run) run.active = false;
  }
  /** O runner viu este `tool_use` no stream do run. */
  see(runId: string, toolUseId: string, name: string, input: unknown): void {
    this.toolUses.set(`${runId}:${toolUseId}`, { name, input });
  }
  getRun(runId: string) {
    return this.runs.get(runId) ?? null;
  }
  findToolUse(runId: string, toolUseId: string) {
    return this.toolUses.get(`${runId}:${toolUseId}`) ?? null;
  }
}

export class FakeChats implements ChatResolver {
  readonly table = new Map<string, { jid: string; name: string | null }>([
    ["Alice", { jid: ALICE_JID, name: "Alice" }],
    ["me", { jid: SELF_JID, name: null }],
    [SELF_JID, { jid: SELF_JID, name: null }],
  ]);
  async resolve(chat: string) {
    return this.table.get(chat) ?? null;
  }
}

export function makeTiers() {
  return createTierPolicy({
    stateDir: "/home/owner/.wa-agent",
    home: "/home/owner",
    workspaceDir: "/home/owner/.wa-agent/workspace",
  });
}

export interface Harness {
  clock: FakeClock;
  sender: FakeSelfSender;
  ledger: FakeLedger;
  store: MemoryApprovalStore;
  runs: FakeRuns;
  chats: FakeChats;
  audit: ApprovalAuditEvent[];
  paused: string[];
  service: DefaultApprovalService;
}

export function makeHarness(overrides: Partial<ApprovalServiceOptions> = {}): Harness {
  const clock = new FakeClock();
  const events: string[] = [];
  const ledger = new FakeLedger(events);
  const sender = new FakeSelfSender(ledger, events);
  sender.jid = SELF_JID;
  const store = new MemoryApprovalStore();
  const runs = new FakeRuns();
  const chats = new FakeChats();
  const audit: ApprovalAuditEvent[] = [];
  const paused: string[] = [];
  let counter = 0;
  const codes = ["A7K2", "B3K9", "C4M5", "D5N6", "E6P7", "F7Q8", "G8R9", "H9S2"];
  const service = createApprovalService({
    store,
    sender,
    clock,
    runs,
    chats,
    tiers: makeTiers(),
    ledger,
    audit: (e) => audit.push(e),
    pause: (reason) => paused.push(reason),
    generateCode: () => codes[counter++ % codes.length] as string,
    ...overrides,
  });
  runs.start("run-1");
  return { clock, sender, ledger, store, runs, chats, audit, paused, service };
}

/** Records the `tool_use` in the stream and asks for approval with the same input. */
export function askFor(
  h: Harness,
  toolName: string,
  input: Record<string, unknown>,
  toolUseId = "tu-1",
  runId = "run-1",
) {
  h.runs.see(runId, toolUseId, toolName, input);
  return h.service.request({ runId, toolUseId, toolName, input });
}

/** Lets pending promises (destination resolution, send) advance. */
export async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}
