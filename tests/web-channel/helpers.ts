/** Shared setup of the web channel tests: a real SQLite store in a temporary directory and a fake clock. */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatEventBody, ChatStreamLine } from "@wa-agent/contracts";
import { afterEach } from "vitest";
import { SqliteAgentStore } from "../../src/agent/store/index.js";
import { FakeClock } from "../helpers/fake-clock.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

/** A store on a file in a new temporary directory (the real encrypted-driver path), closed after the test. */
export function openStore(clock: FakeClock = new FakeClock(), dir?: string): SqliteAgentStore {
  const folder = dir ?? mkdtempSync(join(tmpdir(), "wa-web-channel-"));
  if (dir === undefined) cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
  const store = new SqliteAgentStore({ path: join(folder, "agent.sqlite"), clock });
  cleanups.push(() => store.close());
  return store;
}

export function tempDir(): string {
  const folder = mkdtempSync(join(tmpdir(), "wa-web-channel-"));
  cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

export const STARTED: ChatEventBody = { type: "turn.started", turnId: "t1" };

/** Collects the lines a subscriber receives. */
export function collector(): { lines: ChatStreamLine[]; push: (line: ChatStreamLine) => void } {
  const lines: ChatStreamLine[] = [];
  return { lines, push: (line) => lines.push(line) };
}

// ---- a scripted pipeline port and the assembled channel -------------------------------------------------

import type { ChatCommand } from "@wa-agent/contracts";
import type {
  ChatPipelineState,
  ChatSubmitResult,
  ChatTurnPort,
  ChatTurnRequest,
  OwnerRequestLookup,
} from "../../src/core/channel-ports.js";
import { WebChannelAdapter } from "../../src/web-channel/adapter.js";
import { FileLinks } from "../../src/web-channel/file-links.js";
import { ChatFileStore } from "../../src/web-channel/files.js";
import { ChatJournal } from "../../src/web-channel/journal.js";
import { WebChannelService } from "../../src/web-channel/service.js";
import type { WebChannelConfig, WebChannelLogger } from "../../src/web-channel/types.js";

export const IDLE_STATE: ChatPipelineState = {
  status: "ready",
  turnId: null,
  queuePosition: null,
  resetAt: null,
  contextPercent: null,
  pendingApprovals: [],
  pendingGate: null,
};

/** A `ChatTurnPort` that records every call and answers what the test scripted. */
export class FakeTurns implements ChatTurnPort {
  submitted: ChatTurnRequest[] = [];
  calls: string[] = [];
  submitResult: ChatSubmitResult | (() => ChatSubmitResult) = {
    accepted: true,
    turnId: "t1",
    queuePosition: 0,
  };
  submitThrows: Error | null = null;
  pipelineState: ChatPipelineState = IDLE_STATE;
  summaryValue: { text: string; at: number; edited: boolean } | null = null;
  cancelResult = { cancelled: true };
  approvalError: Error | null = null;
  gateError: Error | null = null;
  gateCodes: string[] = [];
  onNewConversation: () => void = () => undefined;
  presence: { openTabs: number; at: number }[] = [];

  submit(request: ChatTurnRequest): ChatSubmitResult {
    this.calls.push("submit");
    if (this.submitThrows) throw this.submitThrows;
    this.submitted.push(request);
    return typeof this.submitResult === "function" ? this.submitResult() : this.submitResult;
  }
  cancel() {
    this.calls.push("cancel");
    return this.cancelResult;
  }
  state(): ChatPipelineState {
    this.calls.push("state");
    return this.pipelineState;
  }
  commands(): readonly ChatCommand[] {
    this.calls.push("commands");
    return [{ name: "new", description: "Start from scratch" }];
  }
  async decideApproval(input: { approvalId: string; decision: "approve" | "reject" }) {
    this.calls.push(`decideApproval:${input.approvalId}:${input.decision}`);
    if (this.approvalError) throw this.approvalError;
    return { state: input.decision === "approve" ? ("approved" as const) : ("rejected" as const) };
  }
  async submitGateCode(input: { gateId: string; code: string }) {
    this.calls.push(`submitGateCode:${input.gateId}`);
    this.gateCodes.push(input.code);
    if (this.gateError) throw this.gateError;
    return { result: "accepted" as const, attemptsLeft: 3 };
  }
  newConversation() {
    this.calls.push("newConversation");
    this.onNewConversation();
    return { rotatedAt: 1_800_000_000_500 };
  }
  summary() {
    this.calls.push("summary");
    return this.summaryValue;
  }
  setSummary(text: string) {
    this.calls.push("setSummary");
    return { text, at: 1, edited: true };
  }
  clearSummary(): void {
    this.calls.push("clearSummary");
  }
  setPresence(openTabs: number, at: number): void {
    this.calls.push("setPresence");
    this.presence.push({ openTabs, at });
  }
  /** The runs a quote tool marked as tainted. */
  taintedRuns: string[] = [];
  markRunTainted(runId: string): void {
    this.taintedRuns.push(runId);
  }
  /** The runs the test says belong to a turn of the chat, by run id. */
  webRuns = new Map<string, string>();
  webTurnOfRun(runId: string): { turnId: string } | null {
    const turnId = this.webRuns.get(runId);
    return turnId === undefined ? null : { turnId };
  }
}

/** The settings of the chat the tests start from (the defaults of the product). */
export const DEFAULT_WEB_CONFIG: WebChannelConfig = {
  enabled: true,
  maxImageMb: 10,
  maxDocumentMb: 25,
  fileQuotaGb: 5,
  fileWarnPercent: 80,
};

export interface Assembled {
  clock: FakeClock;
  store: ReturnType<typeof openStore>;
  journal: ChatJournal;
  adapter: WebChannelAdapter;
  service: WebChannelService;
  turns: FakeTurns;
  config: WebChannelConfig;
  files: ChatFileStore;
  links: FileLinks;
  outboxDir: string;
  stateDir: string;
  logged: { level: string; obj: object }[];
}

/** The module's own pieces, wired as the runtime wires them, over a real database. */
export function assemble(
  options: {
    enabled?: boolean;
    dir?: string;
    config?: Partial<WebChannelConfig>;
    ownerRequests?: OwnerRequestLookup;
  } = {},
): Assembled {
  const clock = new FakeClock();
  const store = openStore(clock, options.dir);
  const stateDir = tempDir();
  const outboxDir = join(stateDir, "outbox");
  mkdirSync(outboxDir, { recursive: true });
  const journal = new ChatJournal({ events: store.channelEvents, clock });
  const logged: { level: string; obj: object }[] = [];
  const logger: WebChannelLogger = {
    warn: (obj) => logged.push({ level: "warn", obj: typeof obj === "string" ? { msg: obj } : obj }),
    error: (obj) => logged.push({ level: "error", obj: typeof obj === "string" ? { msg: obj } : obj }),
  };
  const adapter = new WebChannelAdapter({ stores: store, journal, clock, logger });
  const turns = new FakeTurns();
  const config: WebChannelConfig = {
    ...DEFAULT_WEB_CONFIG,
    ...options.config,
    enabled: options.enabled ?? options.config?.enabled ?? true,
  };
  const files = new ChatFileStore({
    root: join(stateDir, "files"),
    stores: store,
    clock,
    settings: () => config,
    onQuotaWarning: (usage) => service.quotaWarning(usage.percent),
  });
  const links = new FileLinks(() => clock.now());
  const service: WebChannelService = new WebChannelService({
    files,
    links,
    outboxDir,
    stores: store,
    turns,
    adapter,
    journal,
    ...(options.ownerRequests ? { ownerRequests: options.ownerRequests } : {}),
    config: () => config,
    clock,
    logger,
  });
  return {
    clock,
    store,
    journal,
    adapter,
    service,
    turns,
    config,
    files,
    links,
    outboxDir,
    stateDir,
    logged,
  };
}
