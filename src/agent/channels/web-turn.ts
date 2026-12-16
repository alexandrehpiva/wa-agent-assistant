/**
 * The agent side of the panel chat (`ChatTurnPort`): what the `web-channel` module calls to run an owner request as a
 * turn of the shared pipeline. Same queue, same entry filters, same tools and approvals as WhatsApp; only the way out
 * differs (the web adapter) and the owner answers an approval with a button instead of a code.
 *
 * It also carries the approvals and code requests of a chat turn to the chat: the approval service and the code gate
 * report them, this module delivers the card through the adapter, emits the turn event, and, when the owner has no
 * chat open or does not answer in time, sends the same approval card (same code) to WhatsApp as well.
 *
 * The module `web-channel` never imports `agent`; the daemon hands it `liveWebChannelHost()`.
 */
import { randomUUID } from "node:crypto";
import {
  CHAT_LIMITS,
  ChannelId,
  type ChatApprovalDecision,
  type ChatApprovalState,
  type ChatCommand,
  type ChatGateResult,
  ChatReason,
  type ChatSummary,
  type FileRef,
} from "@wa-agent/contracts";
import type {
  ApprovalCardEvent,
  ApprovalService,
  Clock,
  InboundCandidate,
  TriggerDecision,
} from "../../core/agent-ports.js";
import type {
  ChannelAdapter,
  ChatPipelineState,
  ChatSubmitResult,
  ChatTurnPort,
  ChatTurnRequest,
  ConversationId,
  TurnEvent,
} from "../../core/channel-ports.js";
import type { ConversationStateStore } from "../../core/channel-store.js";
import type { FileStore } from "../../core/file-store.js";
import { WaError } from "../../core/types.js";
import { t } from "../../i18n/index.js";
import { COMMAND_IDS, type CommandId } from "../../i18n/vocabulary.js";
import type { AssistantConfig } from "../../policy/assistant-config-schema.js";
import { cachedSkillCommands } from "./skill-commands.js";
import type { WebTurnFile, WebTurnInput } from "./web-context.js";
import type { GateCardEvent, WebGate } from "./web-gate.js";

const WEB: ConversationId = ChannelId.Web;

/** A browser tab that does not renew its presence for this long is counted as closed. */
export const PRESENCE_STALE_MS = 90_000;
/** How often pending approvals that did not go to WhatsApp yet are checked against the presence. */
const PRESENCE_SWEEP_MS = 15_000;
/** Requests remembered to answer a repeated `messageId` with the same turn. */
const SUBMITTED_MEMORY = 500;

/** What the turn port needs of the pipeline (structural, so this module does not import the pipeline). */
export interface WebTurnPipeline {
  ingest(
    candidate: InboundCandidate,
    options?: { web?: WebTurnInput; audioPath?: string },
  ): { decision: TriggerDecision; done: Promise<void> };
  queuePositionFor(conversationId: ConversationId): number;
  queueDepth(): number;
  webQueue(): { running: string | null; waiting: { turnId: string; position: number }[] };
  webTurnOfRun(runId: string): { conversationId: ConversationId; turnId: string } | null;
  markRunTainted?(runId: string): void;
  usageWaitUntil(): number | null;
  isPaused(): boolean;
  cancelConversation(conversationId: ConversationId): { cancelledRun: boolean; dropped: number };
  newSession(conversationId: ConversationId): void;
  registerChannel(adapter: ChannelAdapter): () => void;
}

export interface WebTurnDeps {
  pipeline: WebTurnPipeline;
  approvals: Pick<ApprovalService, "observeCards" | "decideByButton" | "sendCardToWhatsApp"> | null;
  /** The code request of a chat turn (absent when the daemon has no gate). */
  gate: WebGate | null;
  conversations: ConversationStateStore;
  /** Where the attached files are kept (the turn reads photos from it and transcribes recordings from it). */
  files: FileStore | null;
  clock: Clock;
  config: () => Pick<AssistantConfig, "webChannel" | "trigger" | "continuity">;
  /** Folders whose skills (`<dir>/<skill>/SKILL.md`) the chat offers after a `/`. Absent = none. */
  skillDirs?: () => readonly string[];
}

type ApprovalWarnings = { thirdPartyContext?: true; delegatedSession?: true; strictRoute?: true };

interface ApprovalRecord {
  approvalId: string;
  turnId: string;
  summary: string;
  destination: string | null;
  expiresAt: number;
  /** The warnings of the request, so the state and the event carry what the card carries. */
  warnings: ApprovalWarnings;
  /** The id the chat gave the card message, once delivered. */
  messageId: string | null;
  sentToWhatsApp: boolean;
  cancelFallback: () => void;
}

interface GateRecord {
  gateId: string;
  turnId: string;
  reason: string;
  attemptsLeft: number;
  expiresAt: number;
  messageId: string | null;
}

const COMMAND_DESCRIPTIONS: Readonly<Record<Exclude<CommandId, "yes" | "no">, () => string>> = {
  pause: () => t("agentRuntime.webTurn.commands.pause"),
  resume: () => t("agentRuntime.webTurn.commands.resume"),
  cancel: () => t("agentRuntime.webTurn.commands.cancel"),
  status: () => t("agentRuntime.webTurn.commands.status"),
  retry: () => t("agentRuntime.webTurn.commands.retry"),
  new: () => t("agentRuntime.webTurn.commands.new"),
  usage: () => t("agentRuntime.webTurn.commands.usage"),
  help: () => t("agentRuntime.webTurn.commands.help"),
  lang: () => t("agentRuntime.webTurn.commands.lang"),
};

/** `yes` and `no` answer an approval by its code; the chat answers with the button, so they are not suggested. */
function isSuggested(id: CommandId): id is Exclude<CommandId, "yes" | "no"> {
  return id !== "yes" && id !== "no";
}

function refused(reason: Extract<ChatSubmitResult, { accepted: false }>["reason"]): ChatSubmitResult {
  return { accepted: false, reason };
}

export class WebTurn implements ChatTurnPort {
  private adapter: ChannelAdapter | null = null;
  private presence: { openTabs: number; at: number } | null = null;
  private readonly submitted = new Map<string, ChatSubmitResult>();
  private readonly approvalRecords = new Map<string, ApprovalRecord>();
  private gateRecord: GateRecord | null = null;
  /** Card events are handled one after another, so a resolution never overtakes its request. */
  private chain: Promise<void> = Promise.resolve();
  private cancelSweep: (() => void) | null = null;

  private readonly skills: () => readonly ChatCommand[];

  constructor(private readonly deps: WebTurnDeps) {
    const dirs = deps.skillDirs;
    this.skills = dirs
      ? cachedSkillCommands(dirs, t("agentRuntime.webTurn.skillOrigin"), () => deps.clock.now())
      : () => [];
  }

  // ---- the channel ---------------------------------------------------------------------------

  /** Makes the web adapter known to the pipeline and starts carrying approvals and code requests to it. */
  registerChannel(adapter: ChannelAdapter): () => void {
    const { approvals, gate } = this.deps;
    this.adapter = adapter;
    const unregister = this.deps.pipeline.registerChannel(adapter);
    const stopCards = approvals?.observeCards?.((event) => this.enqueueApprovalCard(event)) ?? null;
    gate?.start();
    return () => {
      stopCards?.();
      gate?.stop();
      unregister();
      // Nobody is left to see the cards: the owner gets them on WhatsApp instead of the request timing out unseen.
      for (const record of [...this.approvalRecords.values()]) this.sendToWhatsApp(record);
      this.adapter = null;
    };
  }

  // ---- submit --------------------------------------------------------------------------------

  submit(request: ChatTurnRequest): ChatSubmitResult {
    const prior = this.submitted.get(request.messageId);
    if (prior) return prior;
    const config = this.deps.config();
    if (!config.webChannel.enabled) return refused("disabled");
    const attached = this.resolveAttachments(request.attachments);
    if (attached === null) return refused("empty");
    // A recording made in the panel is the request itself (its transcript); the other files, audio files included,
    // travel next to the text.
    const recording = attached.recording;
    const text =
      request.text.trim() === "" && attached.files.length > 0 && recording === null
        ? t("agentRuntime.webTurn.attached.filesOnly")
        : request.text;
    if (text.trim() === "" && recording === null) return refused("empty");
    if (text.length > CHAT_LIMITS.textMax) return refused("too_large");
    const { pipeline } = this.deps;
    // A slash command also works while paused or waiting for the usage limit, and needs no room in the queue.
    const isCommand = text.trimStart().startsWith("/");
    if (!isCommand) {
      if (pipeline.isPaused()) return refused("paused");
      if (pipeline.usageWaitUntil() !== null) return refused("usage_wait");
      if (pipeline.queueDepth() >= config.trigger.maxQueue) return refused("rate_limited");
    }
    const now = this.deps.clock.now();
    const turnId = randomUUID();
    const queuePosition = pipeline.queuePositionFor(WEB);
    const candidate: InboundCandidate = {
      messageId: request.messageId,
      chatJid: "web",
      seq: 0,
      timestamp: Math.min(request.receivedAt, now),
      receivedAt: now,
      fromMe: true,
      kind: recording ? "voice" : "text",
      text: request.text.trim() === "" && recording ? null : text,
      forwarded: false,
      quotedMessageId: null,
      media: recording
        ? {
            mimetype: recording.ref.mime,
            fileName: recording.ref.name,
            sizeBytes: recording.ref.size,
            durationSeconds: null,
            localPath: recording.path,
          }
        : null,
      source: "web",
      conversationId: WEB,
    };
    const { decision, done } = pipeline.ingest(candidate, {
      web: {
        turnId,
        subjectId: request.subjectId,
        quotes: request.quotes,
        pendingRefs: request.pendingRefs,
        ...(request.ownerRequest ? { ownerRequest: request.ownerRequest } : {}),
        files: attached.files,
      },
      ...(recording ? { audioPath: recording.path } : {}),
    });
    done.catch(() => undefined);
    if (!decision.trigger) {
      // A command or a lone code is handled without a turn: it is accepted, and its answer is a message.
      if (decision.reason === "command_handled" || decision.reason === "lone_code") {
        return this.remember(request.messageId, { accepted: true, turnId, queuePosition: 0 });
      }
      return refused(refusalOf(decision.reason));
    }
    return this.remember(request.messageId, { accepted: true, turnId, queuePosition });
  }

  /**
   * The attached files as the turn uses them: the first recording (read from the store for transcription) and the
   * other files with their paths. `null` when a file is not there (removed meanwhile): the request does not run on a ghost.
   */
  private resolveAttachments(
    attachments: readonly FileRef[],
  ): { recording: { ref: FileRef; path: string } | null; files: WebTurnFile[] } | null {
    const store = this.deps.files;
    let recording: { ref: FileRef; path: string } | null = null;
    const files: WebTurnFile[] = [];
    for (const ref of attachments) {
      const path = store?.pathOf(ref.id) ?? null;
      if (path === null) return null;
      // Only a recording the owner made with the panel's microphone is his speech. An audio file he attached (a clip
      // someone sent him, a download) is content of unknown authorship: it travels as a file, never as his request.
      if (ref.kind === "audio" && ref.recorded === true && recording === null) {
        recording = { ref, path };
        continue;
      }
      files.push({ id: ref.id, name: ref.name, kind: ref.kind, mime: ref.mime, size: ref.size, path });
    }
    return { recording, files };
  }

  /** The web turn a run answers while it runs, so the file tool delivers into the right turn. */
  webTurnOfRun(runId: string): { turnId: string } | null {
    const turn = this.deps.pipeline.webTurnOfRun(runId);
    return turn !== null && turn.conversationId === WEB ? { turnId: turn.turnId } : null;
  }

  markRunTainted(runId: string): void {
    this.deps.pipeline.markRunTainted?.(runId);
  }

  private remember(messageId: string, result: ChatSubmitResult): ChatSubmitResult {
    this.submitted.set(messageId, result);
    if (this.submitted.size > SUBMITTED_MEMORY) {
      const oldest = this.submitted.keys().next().value;
      if (oldest !== undefined) this.submitted.delete(oldest);
    }
    return result;
  }

  cancel(): { cancelled: boolean } {
    const outcome = this.deps.pipeline.cancelConversation(WEB);
    return { cancelled: outcome.cancelledRun || outcome.dropped > 0 };
  }

  // ---- state ---------------------------------------------------------------------------------

  state(): ChatPipelineState {
    const { pipeline, conversations } = this.deps;
    const queue = pipeline.webQueue();
    const waiting = queue.waiting[0] ?? null;
    const usageWaitUntil = pipeline.usageWaitUntil();
    const base = { resetAt: null as number | null, turnId: null as string | null };
    let status: ChatPipelineState["status"] = "ready";
    let queuePosition: number | null = null;
    if (pipeline.isPaused()) status = "paused";
    else if (queue.running !== null) {
      status = "working";
      base.turnId = queue.running;
    } else if (waiting) {
      status = "queued";
      base.turnId = waiting.turnId;
      queuePosition = waiting.position;
    } else if (usageWaitUntil !== null) {
      status = "usage_wait";
      base.resetAt = usageWaitUntil;
    }
    const gate = this.gateRecord;
    return {
      status,
      turnId: base.turnId,
      queuePosition,
      resetAt: base.resetAt,
      contextPercent: conversations.get(WEB)?.contextPercent ?? null,
      pendingApprovals: [...this.approvalRecords.values()].flatMap((record) =>
        record.messageId === null
          ? []
          : [
              {
                approvalId: record.approvalId,
                summary: record.summary,
                destination: record.destination,
                expiresAt: record.expiresAt,
                messageId: record.messageId,
                ...record.warnings,
              },
            ],
      ),
      pendingGate:
        gate && gate.messageId !== null
          ? {
              gateId: gate.gateId,
              reason: gate.reason,
              attemptsLeft: this.deps.gate?.pending()?.attemptsLeft ?? gate.attemptsLeft,
              expiresAt: gate.expiresAt,
              messageId: gate.messageId,
            }
          : null,
    };
  }

  commands(): readonly ChatCommand[] {
    const own = COMMAND_IDS.filter(isSuggested).map((id) => ({
      name: id,
      description: COMMAND_DESCRIPTIONS[id](),
    }));
    const taken = new Set<string>(own.map((command) => command.name));
    return [...own, ...this.skills().filter((skill) => !taken.has(skill.name))];
  }

  newConversation(): { rotatedAt: number } {
    this.deps.pipeline.newSession(WEB);
    return { rotatedAt: this.deps.clock.now() };
  }

  // ---- summary -------------------------------------------------------------------------------

  summary(): ChatSummary | null {
    const row = this.deps.conversations.get(WEB);
    if (!row || row.summaryText === null || row.summaryAt === null) return null;
    return { text: row.summaryText, at: row.summaryAt, edited: row.summaryEdited };
  }

  setSummary(text: string): ChatSummary {
    // The owner's correction is bounded by the same setting that cuts the generated summary.
    const limit = Math.min(CHAT_LIMITS.summaryMax, this.deps.config().continuity.maxSummaryChars);
    if (text.trim() === "" || text.length > limit) {
      throw new WaError("INVALID_INPUT", "The summary is empty or longer than the limit.", {
        reason: ChatReason.InvalidInput,
        limit,
      });
    }
    const at = this.deps.clock.now();
    this.deps.conversations.ensure(WEB);
    this.deps.conversations.patch(WEB, { summaryText: text, summaryAt: at, summaryEdited: true });
    return { text, at, edited: true };
  }

  clearSummary(): void {
    this.deps.conversations.ensure(WEB);
    this.deps.conversations.patch(WEB, { summaryText: null, summaryAt: null, summaryEdited: false });
  }

  // ---- presence and approvals ------------------------------------------------------------------

  setPresence(openTabs: number, at: number): void {
    this.presence = { openTabs, at: Math.min(at, this.deps.clock.now()) };
    if (openTabs === 0) {
      for (const record of [...this.approvalRecords.values()]) this.sendToWhatsApp(record);
    }
  }

  private presenceIsZero(): boolean {
    const presence = this.presence;
    return (
      presence === null || presence.openTabs === 0 || this.deps.clock.now() - presence.at > PRESENCE_STALE_MS
    );
  }

  async decideApproval(input: {
    approvalId: string;
    decision: ChatApprovalDecision;
  }): Promise<{ state: ChatApprovalState }> {
    const result = this.deps.approvals?.decideByButton?.({
      approvalId: input.approvalId,
      approve: input.decision === "approve",
    });
    if (!result || result.outcome === "not_found") {
      throw new WaError("NOT_FOUND", "That approval is not open.", { reason: ChatReason.NotFound });
    }
    if (result.outcome === "already_resolved") {
      throw new WaError("INVALID_INPUT", "That approval was already resolved.", {
        reason: ChatReason.AlreadyResolved,
        state: result.state,
      });
    }
    return { state: result.state };
  }

  async submitGateCode(input: {
    gateId: string;
    code: string;
  }): Promise<{ result: ChatGateResult; attemptsLeft: number }> {
    const gate = this.deps.gate;
    if (!gate)
      throw new WaError("NOT_FOUND", "That code request is not open.", { reason: ChatReason.NotFound });
    return gate.submitCode(input);
  }

  // ---- cards of the approval service and the code gate ------------------------------------------

  private emit(event: TurnEvent): void {
    try {
      this.adapter?.onTurnEvent?.(event);
    } catch {
      // The chat must not break the turn it reports.
    }
  }

  private enqueue(step: () => Promise<void>): void {
    this.chain = this.chain.then(step).catch(() => undefined);
  }

  private enqueueApprovalCard(event: ApprovalCardEvent): void {
    if (event.conversationId !== WEB) return;
    this.enqueue(() => this.handleApprovalCard(event));
  }

  /** Called by the composition for each code request of a chat turn (see `WebGate`). */
  enqueueGateCard(event: GateCardEvent): void {
    this.enqueue(() => this.handleGateCard(event));
  }

  private async handleApprovalCard(event: ApprovalCardEvent): Promise<void> {
    const approvals = this.deps.approvals;
    if (event.phase === "resolved") {
      const record = this.approvalRecords.get(event.approvalId);
      record?.cancelFallback();
      this.approvalRecords.delete(event.approvalId);
      this.emit({
        kind: "approval",
        turnId: record?.turnId ?? "",
        approvalId: event.approvalId,
        phase: "resolved",
        summary: record?.summary ?? "",
        destination: record?.destination ?? null,
        expiresAt: record?.expiresAt ?? 0,
        state: event.state,
        via: event.via,
      });
      return;
    }
    const turnId = this.deps.pipeline.webTurnOfRun(event.runId)?.turnId ?? null;
    const adapter = this.adapter;
    if (turnId === null || adapter === null) {
      // The turn is gone or the chat is: the owner must still see the request.
      void approvals?.sendCardToWhatsApp?.(event.approvalId);
      return;
    }
    const record: ApprovalRecord = {
      approvalId: event.approvalId,
      turnId,
      summary: event.summary,
      destination: event.destination,
      expiresAt: event.expiresAt,
      warnings: warningsOf(event),
      messageId: null,
      sentToWhatsApp: false,
      cancelFallback: () => undefined,
    };
    this.approvalRecords.set(event.approvalId, record);
    try {
      const receipt = await adapter.deliver({
        kind: "card",
        turnId,
        card: {
          kind: "approval",
          approvalId: event.approvalId,
          summary: event.summary,
          destination: event.destination,
          expiresAt: event.expiresAt,
          state: "pending",
          via: null,
          ...warningsOf(event),
        },
      });
      record.messageId = receipt.messageId;
    } catch {
      this.sendToWhatsApp(record);
    }
    // It may have been resolved while the card was being delivered.
    if (!this.approvalRecords.has(event.approvalId)) return;
    this.emit({
      kind: "approval",
      turnId,
      approvalId: event.approvalId,
      phase: "requested",
      summary: event.summary,
      destination: event.destination,
      expiresAt: event.expiresAt,
      state: "pending",
      via: null,
      ...warningsOf(event),
    });
    this.scheduleFallback(record);
  }

  /** The card also goes to WhatsApp when no chat is open, or when nobody answers within the configured time. */
  private scheduleFallback(record: ApprovalRecord): void {
    if (record.sentToWhatsApp) return;
    if (this.presenceIsZero()) {
      this.sendToWhatsApp(record);
      return;
    }
    const seconds = this.deps.config().webChannel.approvalFallbackSec;
    if (seconds !== null) {
      record.cancelFallback = this.deps.clock.setTimer(() => this.sendToWhatsApp(record), seconds * 1000);
    }
    this.ensureSweep();
  }

  /** While a card waits, a chat tab that went away (or stopped reporting) sends it to WhatsApp. */
  private ensureSweep(): void {
    if (this.cancelSweep) return;
    this.cancelSweep = this.deps.clock.setTimer(() => {
      this.cancelSweep = null;
      const waiting = [...this.approvalRecords.values()].filter((record) => !record.sentToWhatsApp);
      if (waiting.length === 0) return;
      if (this.presenceIsZero()) for (const record of waiting) this.sendToWhatsApp(record);
      else this.ensureSweep();
    }, PRESENCE_SWEEP_MS);
  }

  private sendToWhatsApp(record: ApprovalRecord): void {
    if (record.sentToWhatsApp) return;
    record.sentToWhatsApp = true;
    record.cancelFallback();
    void this.deps.approvals?.sendCardToWhatsApp?.(record.approvalId)?.catch(() => undefined);
  }

  private async handleGateCard(event: GateCardEvent): Promise<void> {
    if (event.phase === "resolved") {
      this.gateRecord = null;
      this.emit({
        kind: "gate",
        turnId: event.turnId,
        gateId: event.gateId,
        phase: "resolved",
        reason: "",
        attemptsLeft: 0,
        expiresAt: 0,
        state: event.state,
      });
      return;
    }
    const adapter = this.adapter;
    if (adapter === null) return;
    const record: GateRecord = {
      gateId: event.gateId,
      turnId: event.turnId,
      reason: event.reason,
      attemptsLeft: event.attemptsLeft,
      expiresAt: event.expiresAt,
      messageId: null,
    };
    this.gateRecord = record;
    try {
      const receipt = await adapter.deliver({
        kind: "card",
        turnId: event.turnId,
        card: {
          kind: "gate",
          gateId: event.gateId,
          reason: event.reason,
          attemptsLeft: event.attemptsLeft,
          expiresAt: event.expiresAt,
          state: "pending",
        },
      });
      record.messageId = receipt.messageId;
    } catch {
      // The request also reached the owner on WhatsApp (its owner module asks there); the chat just has no card.
      if (this.gateRecord === record) this.gateRecord = null;
      return;
    }
    if (this.gateRecord !== record) return;
    this.emit({
      kind: "gate",
      turnId: event.turnId,
      gateId: event.gateId,
      phase: "requested",
      reason: event.reason,
      attemptsLeft: event.attemptsLeft,
      expiresAt: event.expiresAt,
      state: "pending",
    });
  }
}

/** The refusal a decision of the trigger policy becomes; what the chat has no word for is `disabled`. */
function refusalOf(
  reason: Extract<TriggerDecision, { trigger: false }>["reason"],
): Extract<ChatSubmitResult, { accepted: false }>["reason"] {
  switch (reason) {
    case "paused":
    case "disabled":
    case "too_large":
    case "empty":
    case "rate_limited":
      return reason;
    default:
      return "disabled";
  }
}

// ---- the host the daemon hands to the web channel ----------------------------------------------

/** What the web channel module reaches: the turn port and the way to register its adapter. */
export interface WebChannelHost {
  turn: ChatTurnPort;
  registerChannel(adapter: ChannelAdapter): () => void;
}

let bound: WebChannelHost | null = null;

/** Called by the runtime when the assistant starts. */
export function bindWebChannelHost(host: WebChannelHost | null): void {
  bound = host;
}

/** The host of the running assistant, or `null` while it is not running (the web channel then refuses). */
export function liveWebChannelHost(): WebChannelHost | null {
  return bound;
}

/** The warnings of an approval card, only those that are on (an absent field reads as off). */
function warningsOf(event: {
  thirdPartyContext?: boolean;
  delegatedSession?: boolean;
  strictRoute?: boolean;
}): ApprovalWarnings {
  return {
    ...(event.thirdPartyContext ? { thirdPartyContext: true as const } : {}),
    ...(event.delegatedSession ? { delegatedSession: true as const } : {}),
    ...(event.strictRoute ? { strictRoute: true as const } : {}),
  };
}
