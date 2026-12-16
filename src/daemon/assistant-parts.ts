/**
 * Real assistant parts: wires the runtime (`createAssistantRuntimeFactory`) to the implementations from the
 * other packages: reply sender, tiered approvals, audio, sessions, runner and run registry.
 * Each `bindModules` call starts a fresh cycle (the assistant can be switched off and on again live).
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ChannelId } from "@wa-agent/contracts";
import {
  APPROVAL_AUDIT_OUTCOME,
  type ApprovalAuditEvent,
  type ApprovalAuditKind,
  approvalTtlMsOf,
  type ChatResolver,
  DefaultApprovalService,
} from "../agent/approvals/approval-service.js";
import { createLateReplyNotifier, newSelfMessageId } from "../agent/approvals/late-reply-notice.js";
import { bindApprovals, unbindApprovals } from "../agent/approvals/module.js";
import { createOwnerVoice, PromptSituation } from "../agent/approvals/prompts.js";
import { sweepPendingAtBoot } from "../agent/approvals/restart-notice.js";
import { createRevival, createSqliteRevivalStore } from "../agent/approvals/revival.js";
import type { LaunchInfo } from "../agent/approvals/summary.js";
import { createTierPolicy, TIER_TABLE, WA_TOOL_PREFIX } from "../agent/approvals/tiers.js";
import { type AccountAdvisor, CcaCliAdvisor } from "../agent/backends/account-advisor.js";
import {
  defaultAccountRegistryFiles,
  FileAccountIdentityProbe,
  FileAccountRegistryReader,
} from "../agent/backends/account-registry.js";
import { createClaudeCliRouter } from "../agent/backends/index.js";
import {
  buildCardPrompt,
  type CardBrief,
  type CardChoice,
  parseCardVerdict,
} from "../agent/cards/interpreter.js";
import { type WebGateHost, WebGateReason } from "../agent/channels/web-gate.js";
import { bindAliasTool } from "../agent/conversation/alias-tool.js";
import { type QuoteHop, walkQuoteChain } from "../agent/conversation/quote-chain.js";
import type { RelayContext } from "../agent/conversation/service.js";
import { matchSessions, unnamedSessionName } from "../agent/conversation/session-match.js";
import type { TargetHow } from "../agent/conversation/store.js";
import { formatLocal } from "../agent/daemon-state.js";
import { GroupSendCards } from "../agent/group-send/group-send-cards.js";
import { onGateDenial } from "../agent/human-gate/denial-feed.js";
import type { ConfigHumanGate } from "../agent/human-gate/human-gate.js";
import { LateCards, LateChoice } from "../agent/inbox/late-cards.js";
import {
  buildOwnerMessagesBlock,
  fillOwnerVoiceGaps,
  INBOX_LOOKBACK_ROWS,
  type OwnerMessageRefusal,
  type OwnerMessageSources,
  ownerRelayBody,
  recentOwnerMessages,
  recentOwnerVoiceGaps,
} from "../agent/inbox/owner-messages.js";
import { createReplyRouter, replyForMatch } from "../agent/inbox/reply-router.js";
import { WEB_INBOX_CHAT, webOwnerMessageAsOwn } from "../agent/inbox/web-owner-messages.js";
import { bindMessageReader } from "../agent/media-read/module.js";
import { MessageReader, type MessageReaderPorts } from "../agent/media-read/reader.js";
import { OwnerMessageDeleter } from "../agent/owner-delete/deleter.js";
import { bindOwnerMessageDeleter } from "../agent/owner-delete/module.js";
import { defaultRedactor } from "../agent/reply/redactor.js";
import { createReplySender, type ReplySenderHandle } from "../agent/reply/reply-sender.js";
import { createSelfMessageTextReader } from "../agent/reply/self-message-text.js";
import { RunRegistry } from "../agent/run-registry.js";
import {
  buildDelegatedProfile as buildSharedDelegatedProfile,
  type McpServerSpec,
} from "../agent/runner/index.js";
import { scrubEnv } from "../agent/runner/launch-profile.js";
import type { AssistantParts, PartsContext } from "../agent/runtime.js";
import type { AgentStoreEx } from "../agent/store/agent-store.js";
import { panelWriteCallsMigration } from "../agent/store/migrations.js";
import { bindAudioPipeline, createTranscriber, FfmpegConverter } from "../audio/index.js";
import { AudioPipeline } from "../audio/pipeline.js";
import {
  type BrowserSetup,
  createRealBrowserSetupDeps,
  type McpLauncher,
  resolveBrowserSetup,
  sweepBrowserOutput,
} from "../browser/index.js";
import { bindClaudeContinuity } from "../claude-continuity/descriptor.js";
import { ClaudeContinuityService } from "../claude-continuity/service.js";
import type {
  AudioConverter,
  ClaudeRunner,
  HumanGate,
  NotifyKind,
  RunTriggerKind,
  SessionsModule,
  Transcriber,
  TranscriberResult,
} from "../core/agent-ports.js";
import { systemClock, TTS_TMP_DIRNAME } from "../core/agent-ports.js";
import type { WaDriver } from "../core/driver.js";
import { platformKind } from "../core/platform.js";
import { sanitizeOutboundText } from "../core/sanitize-outbound.js";
import type { SqlDatabase } from "../core/sql.js";
import type { Store } from "../core/store.js";
import { systemdUnitFile, systemdUnitNameFor, userUnitsDirFor } from "../core/systemd.js";
import { isoLocal } from "../core/text.js";
import { type Message, WaError } from "../core/types.js";
import { bindCursorSessions } from "../cursor-sessions/descriptor.js";
import { CursorSessionsService } from "../cursor-sessions/service.js";
import { bindDiary } from "../diary/module.js";
import { type DiaryKind, type DiaryTier, diaryMigration, SqliteDiaryStore } from "../diary/store.js";
import { pruneDiary } from "../diary/summary.js";
import { bindEditorQuit } from "../editor-control/descriptor.js";
import { groupAssistantMigration } from "../group-assistant/index.js";
import { t } from "../i18n/index.js";
import { attachmentsContextText, type SavedAttachment, saveOwnerImage } from "../inbox/attachments.js";
import { planBoxWake } from "../inbox/box-wake-plan.js";
import { commandRequestContext } from "../inbox/command-request.js";
import {
  assistantQuestionContext,
  mergeDaemonContexts,
  modelContext,
  noticeContext,
  type QuotedHopForSession,
  questionContext,
  quoteContext,
  quotedChainContextText,
} from "../inbox/context.js";
import { type DeliveryActivity, editorOpenNotice, inboxDeliveryNote } from "../inbox/delivery-note.js";
import { isOpenListed, openSessionInEditor, realEditorOpenPorts } from "../inbox/editor-open.js";
import { clampTtlHours, ensureKeyFile, HOUR_MS, MAX_BODY_CHARS, writeHookPolicy } from "../inbox/envelope.js";
import { consumeInbox, renderInjection, spoolFullTextWriter } from "../inbox/hook-cli.js";
import { sessionSettingsFiles, transcriptProjectFolder } from "../inbox/hook-scope.js";
import { INBOX_HOOK_MARKER } from "../inbox/install-plan.js";
import {
  bindInboxMove,
  bindInboxOwner,
  bindInboxSend,
  bindInboxStatus,
  type InboxMoveResult,
  type InboxSendResult,
  type InboxStatusItem,
} from "../inbox/module.js";
import { moveNote } from "../inbox/move.js";
import { resolveHookNodePath } from "../inbox/node-path.js";
import { OpenAddCards, type OpenAddOffer } from "../inbox/open-add-card.js";
import { buildOwnerOriginProof, buildOwnerTerminalProof, isOwnerVerbatim } from "../inbox/owner-origin.js";
import { panelQuoteContext } from "../inbox/panel-quote-context.js";
import { panelQuoteHops } from "../inbox/panel-quote-hops.js";
import { boxesToRing, PendingRingTracker, waitingBoxes } from "../inbox/pending-rings.js";
import { InboxReadMonitor, noteState, type ReadWatch } from "../inbox/read-monitor.js";
import {
  type NoticeItem,
  REJECTED_NOTICE_MAX_ITEMS,
  type RejectedNote,
  RejectedNoticeTracker,
  rejectedNoticeText,
  scanRejected,
  whenText,
} from "../inbox/rejected.js";
import { bodyKey, ownerMessagesKey, RelayDedup } from "../inbox/relay-dedup.js";
import { findRejected, type ResendResult, resendRejected } from "../inbox/resend.js";
import { ResendCards } from "../inbox/resend-card.js";
import {
  findSessionInbox,
  type WakeOutcome as InboxWakeOutcome,
  SessionWaker,
  type WakeReport,
} from "../inbox/session-wake.js";
import { InboxSpoolWriter, sessionDir, sweepSpool } from "../inbox/spool-writer.js";
import { prepareWorkDir } from "../inbox/work-dir.js";
import { PERM_TTL_ENV } from "../mcp/perm-server.js";
import { DAEMON_RESTART_REQUEST_PREFIX, DaemonRestartService } from "../ops/daemon-restart.js";
import { bindDaemonRestart, bindTotpStatus } from "../ops/module.js";
import type { OwnerChannel } from "../owner-channel/channel.js";
import { createPanelBlockSource } from "../panel/block.js";
import { bindViewPublished } from "../panel/descriptor.js";
import { OwnerRequestHub } from "../panel/owner-request-hub.js";
import { OwnerRequestMirror, type OwnerRequestSink } from "../panel/owner-request-mirror.js";
import { bindOwnerRequestHub } from "../panel/owner-request-module.js";
import { ownerRequestViews } from "../panel/owner-request-sources.js";
import {
  accountConfigDirs,
  assistantWorkspaceDir,
  defaultSessionsWorkDir,
  sessionsWorkDir,
  ttsConfigOf,
} from "../policy/index.js";
import {
  bindRoutines,
  createAmeshRoutinesPort,
  RoutinesService,
  resolveAmeshCommand,
} from "../routines/index.js";
import type { SeedKeychain } from "../secrets/keychain.js";
import { OwnerChannelSecretScreen } from "../secrets/owner-channel-screen.js";
import { createNineRouterKeyStore, secretBackendOptions } from "../secrets/secret-backends.js";
import { type CodeIntakeEvent, isLoneCode, TotpSecretScreen } from "../secrets/secret-screen.js";
import { MAX_FAILED_ATTEMPTS, SqliteTotpStateStore, TotpGate } from "../secrets/totp-gate.js";
import { chainSecretScreens, VaultSecretScreen } from "../secrets/vault-code-screen.js";
import type { Logger } from "../service/ports.js";
import type { WaService } from "../service/wa-service.js";
import {
  type DelegationEvent,
  type ProcessProbe,
  systemProcessProbe,
} from "../sessions/delegation-manager.js";
import {
  applySessionsSchema,
  bindSessions,
  createSessionsService,
  type DelegatedMode,
  effectiveDelegated,
  SESSIONS_SCHEMA_SQL,
  SessionsError,
  SqliteDelegationLog,
  SqliteSessionArchiveStore,
  SqliteSessionFlagsStore,
  SqliteSessionIndexStore,
} from "../sessions/index.js";
import { createSessionIngest, type WakeRunner } from "../sessions/ingest.js";
import { readSessionActivity } from "../sessions/liveness.js";
import {
  bindLocalNotify,
  bindNotify,
  bindSecretLinkNotify,
  createAttachmentStager,
  createExternalNotify,
  createNotifyService,
  createSecretLinkService,
  DEFAULT_NOTIFY_CONFIG,
  DEFAULT_SECRET_LINK_CONFIG,
  deliverAttachments,
  type NotifyConfig,
  NotifyTokenRegistry,
  notifyAuditDetail,
  type SecretLinkConfig,
  SqliteNotifyStore,
  secretLinkAuditDetail,
} from "../sessions/notify/index.js";
import { bindTts } from "../tts/module.js";
import { sweepTtsTmp } from "../tts/pipeline.js";
import { createTtsPipeline, ttsVoiceChoices } from "../tts/synthesizer-factory.js";
import {
  BYPASS_SETTINGS_FILE,
  BypassSettingsLedger,
  fingerprintSettings,
  settingsFilesFor,
} from "../unlock/bypass-settings.js";
import { type ChatGrantService, createChatGrantService, type ResolvedSession } from "../unlock/chat-grant.js";
import { bindUnlockOwner } from "../unlock/module.js";
import { withOpenCodeNote } from "../unlock/open-code-note.js";
import { createDelegationProcessLookup } from "../unlock/process-lookup.js";
import { createUnlockService, type ProcessKiller, type ProcessLookup } from "../unlock/service.js";
import { SqliteUnlockStore } from "../unlock/store.js";
import { bindUnlockChat } from "../unlock/unlock-tools.js";
import { watchMigration, watchTeamsMigration, watchV2Migration } from "../watch/index.js";
import { watchTeamsReplyMigration } from "../watch/teams/reply-store.js";
import {
  ChatFileStore,
  createWebChannel,
  type WebChannel,
  webChannelInstructions,
} from "../web-channel/index.js";
import { createDaemonStateSource } from "./daemon-state-source.js";
import { GATE_REQUEST_PREFIX, type GateCodeBridge } from "./gate-code.js";
import {
  bindGroupAssistant,
  createGroupAssistantParts,
  type GroupAssistantParts,
} from "./group-assistant-parts.js";
import { currentLanguage, readLanguage, saveLanguage } from "./language-config.js";
import { approvalsPort, codePort, groupSendsPort } from "./owner-request-ports.js";
import type { VaultBridge } from "./vault-bridge.js";
import { createWatchForwardDelivery, type WatchForwardDelivery } from "./watch-forward.js";
import { createWatchParts, type WatchParts } from "./watch-parts.js";

export interface AssistantPartsOptions {
  wa: WaService;
  driver: WaDriver;
  store: Store;
  stateDir: string;
  mediaDir: string;
  home: string;
  parentEnv: NodeJS.ProcessEnv;
  /** How to launch `wa-mcp` (the runtime appends `--profile assistant`; `wa-perm` uses `--perm`). */
  mcpLaunch: { command: string; args: string[] };
  logger: Logger;
  /** Human gate (dialog on the Mac): granting a bypass with `wa unlock grant` requires it. */
  humanGate?: HumanGate;
  /** TOTP seed (default: macOS Keychain); tests inject a fake. */
  keychain?: SeedKeychain;
  /** Signals the process group of an unlocked run (default: `process.kill(-pid)`); tests inject a fake. */
  processKiller?: ProcessKiller;
  /** Tests: process liveness probe (default: `ps`). */
  processProbe?: ProcessProbe;
  /** Runs the restart argv detached and without a shell (default: `spawn`); tests inject a fake. */
  spawnDetached?: (argv: readonly string[]) => void;
  /** Interval for re-sending `completed_not_relayed` results (ms). */
  retryNotRelayedMs?: number;
  /** Bridge for the human gate's authenticator code over WhatsApp; connected while the assistant runs. */
  gateCode?: GateCodeBridge;
  /** Bridge for the credential vault (agent-vault) over WhatsApp; connected while the assistant runs. */
  vaultBridge?: VaultBridge;
  /**
   * Where what waits for the owner is also told (the panel: an urgent notification for each request that expires, since
   * WhatsApp does not notify a message he sent to himself). The daemon gives the real panel; absent, nothing is mirrored.
   */
  ownerRequestSink?: OwnerRequestSink;
  /** Owner channel: a local socket for the owner's own programs to ask for a code over WhatsApp; connected while the assistant runs. */
  ownerChannel?: OwnerChannel;
  /** Tests: how to launch the sessions' browser server (default: local install or a pinned `npx`). */
  browserLauncher?: () => Promise<McpLauncher | null>;
  /**
   * Sessions the daemon may open in VSCode, read live (default: the one in the assistant config), and the
   * addition the owner asks for on the card (asks for the authenticator code on WhatsApp; throws if not approved).
   */
  openList?: { current(): string[]; add(sessionId: string): Promise<void> };
  /**
   * Sends a temporary unredacted message to the own chat and arms its deletion (`wa notify --kind secret_link`).
   * Built by the daemon with the ledger and the reaper; absent (a test, a store without the ledger) = unavailable.
   */
  secretLinkSender?: (input: { text: string; ttlMs: number; sessionId: string }) => Promise<{
    messageId: string;
    expiresAt: number;
    outcome: "sent" | "dry_run";
  }>;
}

export interface AssistantComposition {
  parts: AssistantParts;
  /** Approval service of the current cycle (local decision, cancellation); `null` without an assistant. */
  approvals(): DefaultApprovalService | null;
  /** Marks an assistant run as tainted (server routes that return third-party data). */
  markRunTainted(runId: string): void;
  /** The account manager's advice (plan usage per account); the Settings area reads it for `accountUsage`. */
  accountAdvisor: AccountAdvisor;
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** First executable with this name on the PATH (or in the extra directories). */
export async function findExecutable(
  name: string,
  env: NodeJS.ProcessEnv,
  extraDirs: readonly string[] = [],
): Promise<string | null> {
  const dirs = [...(env.PATH ?? "").split(delimiter), ...extraDirs];
  for (const dir of dirs) {
    if (dir && (await isExecutable(join(dir, name)))) return join(dir, name);
  }
  return null;
}

/** Pre-approved tools: only unconditional T0 tools of the `wa` server (the rest goes through the permission tool). */
export function unconditionalT0Tools(): string[] {
  const names: string[] = [];
  for (const [name, rule] of Object.entries(TIER_TABLE)) {
    if (!name.startsWith("wa_")) continue;
    if (rule.tier === "T0" && rule.condition === undefined) names.push(`${WA_TOOL_PREFIX}${name}`);
  }
  return names;
}

/** Short wait for the `tool_use` in the stream before judging a request (the request can arrive before the event). */
const TOOL_USE_WAIT_MS = 3_000;

/** How often the list of session names used by the voice transcript correction is reloaded. */
const SESSION_TITLES_REFRESH_MS = 10 * 60 * 1000;

export function createAssistantComposition(options: AssistantPartsOptions): AssistantComposition {
  const { wa, driver, store, stateDir, home, parentEnv, mcpLaunch, logger } = options;

  let registry: RunRegistry | null = null;
  let runner: ClaudeRunner | null = null;
  let approvals: DefaultApprovalService | null = null;
  let cleanups: (() => void)[] = [];
  // Watches: built with the modules, started once the pipeline is up.
  let watchParts: WatchParts | null = null;
  // Group assistant: only exists with `assistant.groups` in the configuration.
  let groupParts: GroupAssistantParts | null = null;
  let audioRef: AudioPipeline | null = null;
  // The panel chat: its file store (also read by `wa_read_message`) and the channel the quota warning goes through.
  let chatFilesRef: ChatFileStore | null = null;
  let webChannelRef: WebChannel | null = null;
  const outboxDir = join(stateDir, "outbox");
  let pipelineOf: PartsContext["pipeline"] | null = null;
  // Names the owner gave to their sessions (only the own title, never the generated one): vocabulary for the correction.
  let sessionTitlesRef: (() => Promise<string[]>) | null = null;
  let sessionTitlesCache: string[] = [];
  let sessionTitlesAt = 0;
  let sessionTitlesLoading = false;
  const refreshSessionTitles = (): void => {
    const load = sessionTitlesRef;
    if (!load || sessionTitlesLoading) return;
    sessionTitlesLoading = true;
    load()
      .then((titles) => {
        sessionTitlesCache = titles;
        sessionTitlesAt = Date.now();
      })
      .catch((error) => logger.warn({ err: String(error) }, "transcript vocabulary: could not list sessions"))
      .finally(() => {
        sessionTitlesLoading = false;
      });
  };
  // Parts of the current cycle that the runtime asks for after `bindModules` (reset on every cycle).
  let openQuestionsBlockOf: () => string | null = () => null;
  let daemonStateOf: () => string | null | Promise<string | null> = () => null;
  let notifyStoreRef: SqliteNotifyStore | null = null;
  let notifyIngestTtlMs = DEFAULT_NOTIFY_CONFIG.questionTtlMs;
  let inboxWriter: InboxSpoolWriter | null = null;
  let inboxSweepRoot: string | null = null;
  // Rejected-note notices, resend card and waiting-inbox bell (`null` without an inbox).
  let inboxUpkeep: { notifyRejected(): Promise<void>; ringWaiting(): Promise<void> } | null = null;
  let resendCardsRef: ResendCards | null = null;
  // Late-messages card (`ask` mode): lives with the daemon, not with the assistant cycle.
  const lateCards = new LateCards(() => Date.now());
  // Card "reply 1 to add the closed session to the list" and what to do with the yes.
  let openAddCardsRef: OpenAddCards | null = null;
  /** The block with the messages the owner quoted (set together with the inbox). */
  let ownerQuoteContextRef: ((ids: readonly string[]) => Promise<RelayContext | null>) | null = null;
  let openAddByCardRef: ((offer: OpenAddOffer) => string) | null = null;
  let resendByKeyRef: ((key: string, messageId: string) => Promise<string>) | null = null;
  // Inbox bell (rings the idle session after the note is written); `null` without an inbox.
  let ringInbox: ((sessionId: string, envelopeId: string, hookOk: boolean) => Promise<WakeReport>) | null =
    null;
  // Effective mode and bypass of a session request's target, for the approval card (set in `bindModules`).
  let totpGateRef: TotpGate | null = null;
  // The code gate as the panel chat uses it: the gate, the dispatch of an outcome to the module that owns the request,
  // and the machine reason of a request (set in `bindModules`, cleared with the cycle).
  let webGateSource: WebGateHost | null = null;
  let sessionLaunchOf: ((toolName: string, input: unknown) => LaunchInfo | null) | null = null;
  let routineCardOf: ((toolName: string, input: unknown) => Promise<LaunchInfo | null>) | null = null;
  let ownerDeleteCardOf: ((toolName: string, input: unknown) => LaunchInfo | null) | null = null;
  let answerQuestion: (
    question: { questionId: string; sessionName: string },
    text: string,
    sourceMessageId?: string,
  ) => Promise<boolean> = async () => false;
  let cancelHook: () => void = () => undefined;
  let chatGrantRef: ChatGrantService | null = null;
  // Group-send confirmation cards (tied to the `WaService` while the assistant runs).
  let groupCardsRef: GroupSendCards | null = null;
  /** The hub of owner requests, built with the assistant; the panel chat reads it when a message adjusts a request. */
  let ownerRequestHubRef: OwnerRequestHub | null = null;

  const chats: ChatResolver = {
    resolve: async (chat) => {
      try {
        const found = await wa.getChat(chat);
        return { jid: found.jid, name: found.alias ?? found.name };
      } catch {
        return null;
      }
    },
  };

  // Known name of a session by id (set when the catalog comes up); used by the quoted delivery under a limit.
  let sessionNameById: (id: string) => string | null = () => null;

  // Same deadline as the `ApprovalService` (`approvals.ttlSec`, read live): the `wa-perm` client never gives up before
  // the owner can answer. A config change takes effect on the next cycle (the MCP server is launched per run).
  const permTtlMs = (ctx: { config: { approvals: { ttlSec: number } } }): number =>
    approvalTtlMsOf(ctx.config.approvals);
  const permissionServer: McpServerSpec = {
    command: mcpLaunch.command,
    args: [...mcpLaunch.args, "--perm"],
    env: { WA_AGENT_HOME: stateDir },
  };

  // Read-only account registry of the `claude-accounts` CLI and folder identity; their absence changes nothing.
  const accountRegistryLogger = {
    warn: (fields: Record<string, unknown>, message: string) => logger.warn(fields, message),
  };
  const accountRegistry = new FileAccountRegistryReader({
    ...defaultAccountRegistryFiles(home),
    clock: systemClock,
    logger: accountRegistryLogger,
  });
  const accountIdentity = new FileAccountIdentityProbe({
    home,
    clock: systemClock,
    logger: accountRegistryLogger,
  });

  // The account manager measures plan usage and swaps the slot; the assistant only asks it (`cca status --json`).
  const accountAdvisor = new CcaCliAdvisor({
    command: () => findExecutable("cca", parentEnv, [join(home, ".local", "bin")]),
    clock: systemClock,
    logger: accountRegistryLogger,
  });

  // The account switcher's MCP server (`cca mcp`): found at start and again after the first miss on the next start.
  let ccaCommand: string | null = null;
  const claudeCommandOf = (configured: string | null): Promise<string | null> =>
    configured !== null
      ? Promise.resolve(configured)
      : findExecutable("claude", parentEnv, [join(home, ".local", "bin")]);

  const runnerOf = async (ctx: PartsContext): Promise<ClaudeRunner> => {
    if (runner) return runner;
    const configured = ctx.config.runner.command;
    const command = await claudeCommandOf(configured);
    if (command === null) {
      throw new WaError(
        "INVALID_INPUT",
        "Cannot find `claude`. Set assistant.runner.command to its absolute path (wa install resolves it).",
      );
    }
    const agentConfigured = ctx.config.runner.agentCommand;
    const agentCommand =
      agentConfigured ??
      (await findExecutable("agent", parentEnv, [join(home, ".local", "bin")])) ??
      (await findExecutable("cursor-agent", parentEnv, [join(home, ".local", "bin")]));
    // Backend queue; dev sessions always stay on the Claude Code `~/.claude` account.
    runner = createClaudeCliRouter({
      specs: () => ctx.config.backends,
      state: ctx.store.backends,
      clock: ctx.deps.clock,
      runner: { command, clock: ctx.deps.clock, permissionServer, runtimeDir: join(stateDir, "runtime") },
      agentCommand,
      registry: accountRegistry,
      identity: accountIdentity,
      advisor: accountAdvisor,
      // Claude Code settings for each 9router, with no login at all.
      providersDir: join(stateDir, "providers"),
    });
    return runner;
  };

  // Delivery of the owner's literal words to a session's inbox, built when the inbox is enabled.
  let deliverOwnerWordsRef: DeliverOwnerWords | null = null;
  // Delivery of a Teams watch's work request to the session's inbox (set together with the inbox).
  let watchForwardRef: WatchForwardDelivery | null = null;
  // Schedules the read check of a note (set when the inbox is enabled).
  let watchReadRef:
    | ((input: {
        noteId: string;
        sessionId: string;
        sessionName: string;
        activity: DeliveryActivity;
        wake: InboxWakeOutcome | undefined;
        hookOk: boolean;
      }) => string)
    | null = null;
  // ---- daemon cards ---------------------------------------------------------------------------
  /** Cards that are not approvals: watch, broad unlock, resend. There is no note-target card anymore. */
  const otherCardCount = (): number =>
    (watchParts?.pendingCard() ? 1 : 0) +
    (chatGrantRef?.pendingConfirmCard() ? 1 : 0) +
    (resendCardsRef?.card() ? 1 : 0) +
    (lateCards.card() ? 1 : 0) +
    (openAddCardsRef?.card() ? 1 : 0) +
    (groupCardsRef?.count() ?? 0) +
    (watchParts?.teamsReplies?.count() ?? 0);
  /**
   * Open cards, with only what the daemon knows (id, kind, number of options). When the message of an approval
   * request is quoted, only that card counts.
   */
  const openCoreCards = (quotedMessageId: string | null = null): CardBrief[] => {
    const cards: CardBrief[] = [];
    for (const a of approvals?.openCardBriefs() ?? []) {
      cards.push({
        id: a.id,
        kind: a.kind,
        ...(quotedMessageId !== null && a.requestMessageId === quotedMessageId ? { quoted: true } : {}),
      });
    }
    // Group-send cards; when one's message is quoted, only that one counts.
    for (const g of groupCardsRef?.briefs() ?? []) {
      cards.push({
        id: g.id,
        kind: "group_send",
        ...(quotedMessageId !== null && g.messageId === quotedMessageId ? { quoted: true } : {}),
      });
    }
    // Teams reply cards; when one's message is quoted, only that one counts.
    for (const t of watchParts?.teamsReplies?.briefs() ?? []) {
      cards.push({
        id: t.id,
        kind: "teams_reply",
        ...(quotedMessageId !== null && t.messageId === quotedMessageId ? { quoted: true } : {}),
      });
    }
    const quoted = cards.filter((c) => c.quoted);
    if (quoted.length > 0) return quoted;
    const watch = watchParts?.pendingCard();
    if (watch) cards.push({ id: watch.id, kind: watch.kind, optionsPerTarget: watch.optionsPerTarget });
    const unlock = chatGrantRef?.pendingConfirmCard();
    if (unlock) cards.push({ id: unlock.id, kind: "unlock_confirm" });
    const resend = resendCardsRef?.card();
    if (resend) cards.push({ id: resend.id, kind: "resend", optionsPerTarget: [resend.options] });
    const late = lateCards.card();
    if (late) cards.push({ id: late.id, kind: "late_messages", optionsPerTarget: [late.options] });
    return cards;
  };
  /**
   * The cards above plus the ones for undoing a schedule change made by the group assistant. These only enter the
   * card interpreter's list: the structural replies (a digit) and the other cards' guards keep looking at
   * `openCoreCards`, so an open undo card never changes what already worked.
   */
  const openCards = (quotedMessageId: string | null = null): CardBrief[] => {
    const cards = openCoreCards(quotedMessageId);
    if (cards.some((c) => c.quoted)) return cards;
    for (const u of groupParts?.undoCards.briefs() ?? [])
      cards.push({ id: u.id, kind: "schedule_undo", label: u.routine });
    return cards;
  };
  /** Undoes the schedule change of the card (the engine returns the sentence for the owner). */
  const answerScheduleUndo = async (id: string): Promise<string> =>
    groupParts ? groupParts.engine.undoSchedule(id) : t("daemon.assistantParts.cards.noLongerOpen");
  /**
   * Applies the owner's choice on the late-messages card: 1 runs all of them (recovery turn), 2 only lists them
   * and asks which, 3 discards. What runs are the owner's own stored messages, never text from the card.
   */
  const answerLateCard = async (id: string, option: number): Promise<string> => {
    const taken = lateCards.take(id, option);
    const pipeline = pipelineOf?.() ?? null;
    if (!taken || !pipeline) return t("daemon.assistantParts.cards.noLongerOpen");
    if (taken.choice === LateChoice.Discard) {
      const count = pipeline.discardLate(taken.ids);
      return count > 0
        ? t("daemon.assistantParts.cards.lateDiscarded")
        : t("daemon.assistantParts.cards.lateNothingLeft");
    }
    const choose = taken.choice === LateChoice.Choose;
    void pipeline.recoverLate({ ids: taken.ids, choose }).catch((error) => {
      logger.warn({ err: String(error) }, "late message recovery failed");
    });
    return choose
      ? t("daemon.assistantParts.cards.lateListing")
      : t("daemon.assistantParts.cards.lateHandling");
  };
  /** Applies the interpreted owner choice to each card, with that card's guards. */
  const applyCardAnswer = async (
    card: CardBrief,
    choice: CardChoice,
    input: { text: string; messageId: string; timestamp: number; quotedMessageId: string | null },
  ): Promise<{ handled: boolean; reply: string | null }> => {
    if (card.kind === "group_send") {
      const cards = groupCardsRef;
      if (!cards || choice.kind === "picks") return { handled: false, reply: null };
      // Without quoting the card, the same guard as a bare digit applies (only item waiting, last message sent by
      // the daemon, sent before the owner's message, run without third-party content); otherwise ask for the quote.
      if (!cards.isCardMessage(card.id, input.quotedMessageId)) {
        const others = otherCardCount() - cards.count() + (approvals?.listPending().length ?? 0);
        const refusal = cards.unquotedRefusal(card.id, others, {
          messageId: input.messageId,
          timestamp: input.timestamp,
        });
        if (refusal !== null)
          return { handled: true, reply: cards.quoteHint(refusal, cards.count() + others) };
      }
      // The adjustment is the owner's words, whole: whoever asked for the send rewrites it and opens another card.
      const answer =
        choice.kind === "adjust"
          ? { kind: "adjust" as const, instruction: input.text }
          : { kind: choice.kind };
      return { handled: true, reply: cards.answer(card.id, answer) };
    }
    // Teams reply. The module checks the quote or the order (only item, last message sent) and only a `yes`
    // reaches `teams send`.
    if (card.kind === "teams_reply") {
      const teams = watchParts?.teamsReplies;
      if (!teams || choice.kind === "picks") return { handled: false, reply: null };
      const others = otherCardCount() - teams.count() + (approvals?.listPending().length ?? 0);
      return { handled: true, reply: await teams.answerInterpreted(card.id, choice, input, others) };
    }
    // `adjust` only applies to the group card and the Teams card (the interpreter already refuses it on the others).
    if (choice.kind === "adjust") return { handled: false, reply: null };
    if (card.kind === "approval" || card.kind === "revival") {
      if (!approvals || choice.kind === "picks") return { handled: false, reply: null };
      const match = approvals.decideInterpreted({ approvalId: card.id, verb: choice.kind, ...input });
      if (!match.matched) return { handled: false, reply: null };
      return { handled: true, reply: replyForMatch(createOwnerVoice(), input.messageId, match) };
    }
    if (card.kind === "watch_create" || card.kind === "watch_edit") {
      if (!watchParts) return { handled: false, reply: null };
      const answer =
        choice.kind === "picks"
          ? { kind: "confirm" as const, picks: choice.picks }
          : { kind: "cancel" as const };
      if (choice.kind === "yes") return { handled: false, reply: null };
      return { handled: true, reply: watchParts.answerCard(card.id, answer).text };
    }
    if (card.kind === "schedule_undo") {
      if (choice.kind === "picks") return { handled: false, reply: null };
      if (choice.kind === "yes") return { handled: true, reply: await answerScheduleUndo(card.id) };
      const kept = groupParts?.undoCards.take(card.id);
      return {
        handled: true,
        reply: kept
          ? t("daemon.assistantParts.cards.keptSchedule")
          : t("daemon.assistantParts.cards.noLongerOpen"),
      };
    }
    if (card.kind === "late_messages") {
      // A `yes` (a "yes" to three options) is already returned by the interpreter as "unclear"; only picks and `no` get here.
      const option = choice.kind === "picks" ? (choice.picks[0] ?? 0) : LateChoice.Discard;
      return { handled: true, reply: await answerLateCard(card.id, option) };
    }
    if (card.kind === "resend") {
      const cards = resendCardsRef;
      if (!cards) return { handled: true, reply: t("daemon.assistantParts.cards.noLongerOpen") };
      if (choice.kind === "no") {
        cards.drop(card.id);
        return { handled: true, reply: t("daemon.assistantParts.cards.notResent") };
      }
      const option = choice.kind === "picks" ? (choice.picks[0] ?? 0) : 0;
      const picked = cards.takeOption(card.id, option);
      const resend = resendByKeyRef;
      if (!picked || !resend) return { handled: true, reply: t("daemon.assistantParts.cards.noLongerOpen") };
      return { handled: true, reply: await resend(picked.key, input.messageId) };
    }
    if (!chatGrantRef || choice.kind === "picks") return { handled: false, reply: null };
    return { handled: true, reply: await chatGrantRef.answerConfirmCard(card.id, choice.kind === "yes") };
  };
  // The owner's own chat, known only after the runtime binds the modules (the host holds the connection).
  let ownerChatOf: (() => string | null) | null = null;
  const parts: AssistantParts = {
    // "typing..." in the owner's chat. Goes straight to the driver: presence is not a reply (it does not count
    // toward `repliesPerMinute`) nor an interaction with third parties (it bypasses the policy and the allowlist).
    setTyping: async (state) => {
      const self = ownerChatOf?.() ?? null;
      if (self) await driver.setTyping(self, state);
    },
    nineRouterKeychain: createNineRouterKeyStore(secretBackendOptions(stateDir)),
    language: {
      current: async () => {
        const picked = currentLanguage(await readLanguage({ configPath: join(stateDir, "config.json") }));
        return { locale: picked.locale, from: picked.from };
      },
      save: async (locale) => {
        const configPath = join(stateDir, "config.json");
        await saveLanguage({ configPath }, locale);
        const picked = currentLanguage(await readLanguage({ configPath }));
        return { locale: picked.locale, from: picked.from };
      },
    },
    accountRegistry,
    accountIdentity,
    accountAdvisor,
    claudeCommand: () => claudeCommandOf(null),
    lateCards,
    mcpServer: { command: mcpLaunch.command, args: mcpLaunch.args },
    // `cca mcp` runs `claude -p /usage` and `wa`: both live in `~/.local/bin` or on the daemon's PATH.
    ccaServer: () =>
      ccaCommand === null
        ? null
        : {
            command: ccaCommand,
            args: ["mcp"],
            env: {
              PATH: [join(home, ".local", "bin"), parentEnv.PATH ?? ""].filter(Boolean).join(delimiter),
            },
          },
    permissionServer,
    permissionEnv: (config) => ({ [PERM_TTL_ENV]: String(permTtlMs({ config })) }),
    allowedTools: unconditionalT0Tools(),
    home,
    parentEnv,
    extraMigrations: [{ name: "sessions", up: (db) => db.exec(SESSIONS_SCHEMA_SQL) }],
    // The list only grows at the end: the watch comes after the diary.
    laterMigrations: [
      diaryMigration,
      watchMigration,
      watchV2Migration,
      groupAssistantMigration,
      watchTeamsMigration,
      watchTeamsReplyMigration,
      // The duty measurement column of `agent_runs` (ADR 0007).
      panelWriteCallsMigration,
    ],
    createDiary: (ctx) => diaryFor(ctx.store.db),
    afterStart: async () => {
      ccaCommand = await findExecutable("cca", parentEnv, [join(home, ".local", "bin")]);
      await watchParts?.start();
      groupParts?.start();
    },

    bindModules: (ctx) => {
      cleanups = [];
      pipelineOf = ctx.pipeline;
      const { config, deps, store: agentStore } = ctx;
      ownerChatOf = () => deps.host.selfJid();
      const workspaceDir = assistantWorkspaceDir(config, deps.stateDir);
      const workSessionsDir = sessionsWorkDir(config, deps.stateDir);
      const live = new RunRegistry((runId) => ctx.pipeline()?.isRunTainted(runId) ?? true);
      registry = live;
      runner = null;

      // Sessions: the runner and the delegated profile come from the shared parts; the `delegatedMode` limit always
      // applies (the configured ceiling wins over the request).
      applySessionsSchema(agentStore.db);
      const delegationLog = new SqliteDelegationLog(agentStore.db);
      const notifyStore = new SqliteNotifyStore(agentStore.db);
      const notifyCfg = notifyConfigOf(config.notify);
      const tokens = new NotifyTokenRegistry({
        now: () => deps.clock.now(),
        maxCalls: notifyCfg.maxCallsPerToken,
        graceMs: notifyCfg.tokenGraceMs,
      });
      // Only the sessions persisted as the main conversation: neither the latest runs nor the global session list.
      const isMainConversationSession = (sessionId: string): boolean =>
        agentStore.mainSessions.has(sessionId) || agentStore.mainSessions.has(sessionId.toLowerCase());
      // `originSessionId`: the session whose report the text relays. It is recorded on the ledger row as the output's
      // target session (the daemon's own fact), so an owner's reply that quotes it is routed to that session.
      const hostSend = async (
        text: string,
        originSessionId?: string,
      ): Promise<{ messageId: string | null }> => {
        const sent = await deps.host.sendSelfText({ text, messageId: newSelfMessageId(), purpose: "notice" });
        const self = deps.host.selfJid();
        if (originSessionId && self && sent.id)
          ctx.conversation.store.setOutboundTarget(self, sent.id, originSessionId.toLowerCase());
        return { messageId: sent.id };
      };

      // Bypass unlock: the service, the grant from the phone (TOTP) and the processes that a revocation ends.
      const unlockStore = new SqliteUnlockStore(agentStore.db);
      // Hash of the Claude settings at unlock time (only a warning in `wa doctor`, never blocks).
      const bypassLedger = new BypassSettingsLedger(join(deps.stateDir, BYPASS_SETTINGS_FILE));
      let listSessionsForSettings: (() => Promise<{ sessionId: string; cwd: string | null }[]>) | null = null;
      const recordBypassSettings = (event: {
        action: "grant" | "revoke" | "expire";
        unlockId: string;
        targetKind: string;
        targetId: string;
        at: number;
      }): void => {
        void (async () => {
          try {
            if (event.action !== "grant") return await bypassLedger.remove(event.unlockId);
            const rows = event.targetKind === "session" ? ((await listSessionsForSettings?.()) ?? []) : [];
            const projectDir = rows.find((r) => r.sessionId === event.targetId)?.cwd ?? null;
            await bypassLedger.record({
              unlockId: event.unlockId,
              targetKind: event.targetKind,
              targetId: event.targetId,
              recordedAt: event.at,
              fingerprint: await fingerprintSettings(settingsFilesFor({ home, projectDir })),
            });
          } catch {
            // Recording is best effort: the unlock already took effect.
          }
        })();
      };
      const processes: ProcessLookup = createDelegationProcessLookup({
        listStarted: () => delegationLog.listByStates(["started"]),
        probe: options.processProbe ?? systemProcessProbe,
      });
      const killer: ProcessKiller = options.processKiller ?? {
        killGroup: (pid, signal) => {
          try {
            process.kill(-pid, signal);
          } catch {
            try {
              process.kill(pid, signal);
            } catch {
              // It already exited.
            }
          }
        },
      };
      // Session names already seen in the catalog (the lock mark and the state summary show the name, not the id).
      const sessionNames = new Map<string, string>();
      sessionNameById = (id) => sessionNames.get(id.toLowerCase()) ?? null;
      const unlocks = createUnlockService({
        resolveName: (target) =>
          target.kind === "session" ? (sessionNames.get(target.id.toLowerCase()) ?? null) : null,
        // A routine is not launched by this daemon: an unlock for it would have nothing that consults it and no process to cut.
        supportedTargetKinds: ["session", "run_kind"],
        store: unlockStore,
        clock: deps.clock,
        processes,
        killer,
        confirmGrant: async (details) => {
          if (!options.humanGate) {
            throw new WaError("POLICY_DENIED", "No human confirmation is available to grant an unlock.");
          }
          await options.humanGate.require("unlock.grant", details, "cli");
        },
        isMainConversationSession,
        audit: (event) => {
          recordBypassSettings(event);
          appendAuditBestEffort(store, logger, {
            at: event.at,
            action: `unlock_${event.action}`,
            chatJid: null,
            actor: "daemon",
            outcome: "ok",
            detail: `${event.targetKind}:${event.targetId}`,
          });
        },
        logger: { info: (o, m) => deps.logger.info(o, m), warn: (o, m) => deps.logger.warn(o, m) },
      });
      // Isolated browser for `auto` sessions: resolved at startup (detection, 0700 folders, sweep of the output
      // folder) and every 6 hours; never brings the daemon down. Until resolved, the capability stays off.
      const browserCfg = config.sessions.browser;
      let browserSetup: BrowserSetup | null = null;
      const refreshBrowser = async (): Promise<void> => {
        try {
          const real = createRealBrowserSetupDeps({
            settings: browserCfg,
            stateDir: deps.stateDir,
            home,
            pathEnv: parentEnv.PATH ?? "",
          });
          browserSetup = await resolveBrowserSetup(
            options.browserLauncher ? { ...real, resolveLauncher: options.browserLauncher } : real,
          );
          const swept = await sweepBrowserOutput(browserSetup.paths.outDir, {
            retentionDays: browserCfg.retentionDays,
            maxBytes: browserCfg.maxOutputMb * 1024 * 1024,
            now: deps.clock.now(),
          });
          deps.logger.info(
            {
              browser: browserSetup.browser?.name ?? null,
              available: browserSetup.available,
              reason: browserSetup.reason,
              swept: swept.removed,
            },
            "session browser resolved",
          );
        } catch (error) {
          browserSetup = null;
          deps.logger.warn(
            { err: error instanceof Error ? error.message : String(error) },
            "session browser setup failed; the capability stays off",
          );
        }
      };
      let cancelBrowserTimer: (() => void) | null = null;
      const scheduleBrowserRefresh = (): void => {
        cancelBrowserTimer = deps.clock.setTimer(() => {
          void refreshBrowser().finally(scheduleBrowserRefresh);
        }, 6 * 3_600_000);
      };
      void refreshBrowser().finally(scheduleBrowserRefresh);
      cleanups.push(() => {
        cancelBrowserTimer?.();
        cancelBrowserTimer = null;
      });
      const sessions = createSessionsService({
        claudeDir: join(home, ".claude"),
        config: config.sessions,
        browserServer: () => (browserSetup?.available ? browserSetup.server : null),
        runner: lazyRunner(async () => ctx.runner() ?? (await runnerOf(ctx))),
        clock: deps.clock,
        lockDir: join(deps.stateDir, "sessions-locks"),
        index: new SqliteSessionIndexStore(agentStore.db),
        delegations: delegationLog,
        sessionFlags: new SqliteSessionFlagsStore(agentStore.db),
        archive: new SqliteSessionArchiveStore(agentStore.db),
        delegationNotifier: {
          deliver: (event) => deliverDelegationEvent(event),
        },
        notify: {
          registry: tokens,
          config: notifyCfg,
          serverCommand: mcpLaunch.command,
          serverBaseArgs: mcpLaunch.args,
          home: deps.stateDir,
        },
        runTokens: deps.runTokens,
        permissionServer,
        home,
        bypassStillValid: ({ sessionId, origin }) =>
          unlocks.resolveLaunchMode({
            runKind: "delegated",
            sessionId,
            origin: origin as "owner_or_assistant" | "fork" | "notify_wake" | "session_started",
          }).mode === "bypass",
        killRunGroup: (pid) => {
          killer.killGroup(pid, "SIGTERM");
          deps.clock.setTimer(() => killer.killGroup(pid, "SIGKILL"), 2_000);
        },
        assistantCwds: [workspaceDir],
        assistantSessionIds: () => agentStore.mainSessions.list(),
        // Sessions created for the owner run in their own work folder, never in the assistant's.
        workDir: workSessionsDir,
        prepareWorkDir: async (dir) => {
          const ownedByDaemon = dir === defaultSessionsWorkDir(deps.stateDir);
          const done = await prepareWorkDir({
            dir,
            ownedByDaemon,
            hook: config.inbox.enabled
              ? {
                  hookScriptPath: fileURLToPath(new URL("../inbox/hook-cli.js", import.meta.url)),
                  spoolDir: join(deps.stateDir, "inbox"),
                  keyPath: join(deps.stateDir, "inbox.key"),
                  nodePath: resolveHookNodePath(),
                }
              : null,
          });
          if (done.created || done.hookInstalled)
            deps.logger.info(
              { created: done.created, hookInstalled: done.hookInstalled },
              "work sessions folder prepared",
            );
        },
        redact: (text) => {
          const out = defaultRedactor.redact(text);
          return { text: out.text, count: out.redactions };
        },
        env: parentEnv,
        buildProfile: (input) => {
          // Bypass only with an active unlock that matches the exact session or the run kind; everything else is `auto`.
          const decision = unlocks.resolveLaunchMode({
            runKind: "delegated",
            ...(input.sessionId ? { sessionId: input.sessionId } : {}),
            origin: input.origin ?? "owner_or_assistant",
          });
          const profile = buildSharedDelegatedProfile({
            home,
            stateDir: deps.stateDir,
            parentEnv: input.env as NodeJS.ProcessEnv,
            model: config.runner.model,
            effort: config.runner.effort,
            fallbackModel: config.runner.fallbackModel,
            sessionCwd: input.cwd,
            mode: input.mode,
            launchMode: decision.mode,
            accountDirs: accountConfigDirs(ctx.config.backends),
            platform: platformKind(),
            ...(input.browser ? { browser: true } : {}),
          });
          return input.name ? { ...profile, argv: [...profile.argv, "-n", input.name] } : profile;
        },
        logger: deps.logger,
        runObserver: {
          begin: (runId, delegatedSessionId, cwd) => live.begin(runId, delegatedSessionId, cwd),
          event: (runId, event) => live.event(runId, event),
          end: (runId) => live.end(runId),
        },
      });

      // Delivers the delegation events to the owner. The final result of a session that already reported through
      // `wa_agent_notify` is not repeated (a single report).
      const notifiedDelegations = new Set<string>();
      const deliverDelegationEvent = async (event: DelegationEvent): Promise<boolean> => {
        if (event.kind === "run_failed" || event.kind === "delegation_timeout") {
          try {
            diaryFor(agentStore.db).record({ kind: "session_error", at: deps.clock.now() });
          } catch {
            // The diary is best effort.
          }
        }
        if (event.kind === "run_output" && notifiedDelegations.has(event.delegationId)) return true;
        const body =
          event.kind === "run_output" && event.resultText
            ? `${event.ownerText}\n\n${stripUntrustedWrapper(event.resultText)}`
            : event.ownerText;
        try {
          await hostSend(body, event.sessionId);
          void ctx.pipeline()?.mirrorToPanel(body, event.sessionId);
          return true;
        } catch {
          return false;
        }
      };

      // Session notices: a token per delegation, ingestion (tainted wake or a report by the daemon).
      const wakeDepths = new Map<string, number>();
      const wake: WakeRunner = {
        start: (request) => {
          const pipeline = ctx.pipeline();
          if (!pipeline) throw new Error("the assistant pipeline is not running");
          const handle = pipeline.startDetached({
            prompt: request.prompt,
            kind: "notify_wake",
            tainted: true,
          });
          wakeDepths.set(handle.runId, request.depth);
          // The reply of the wake run talks about the session that sent the notice. Recorded as a `notified` target
          // (never confirmed, so it never becomes the "last target"), it becomes the `target_session` of the output:
          // if the owner replies by quoting the report, the target is that session without repeating its name.
          const notifier = request.notifyScopeSessionId;
          ctx.conversation.addTarget(
            handle.runId,
            { id: notifier, name: sessionNames.get(notifier.toLowerCase()) ?? unnamedSessionName(notifier) },
            "notified",
            "unconfirmed",
          );
          const outcome = handle.outcome.then((result) => {
            wakeDepths.delete(handle.runId);
            if (result.status === "replied")
              return { status: "replied" as const, messageId: result.messageId };
            if (result.status === "limit") return { status: "limit" as const };
            return { status: "failed" as const };
          });
          return { outcome, cancel: handle.cancel };
        },
      };
      const attachmentStager = createAttachmentStager({
        stateDir: deps.stateDir,
        home,
        maxBytes: async () => (await wa.getPolicy()).maxMediaBytes,
      });
      const ingest = createSessionIngest({
        store: notifyStore,
        relay: {
          send: async (text, originSessionId) => {
            const sent = await hostSend(text, originSessionId);
            void ctx.pipeline()?.mirrorToPanel(text, originSessionId);
            return sent;
          },
        },
        wake,
        clock: deps.clock,
        observer: {
          audit: (event) => {
            appendAuditBestEffort(store, logger, {
              at: event.at,
              action: event.event,
              chatJid: null,
              actor: "daemon",
              outcome: event.event === "notify_denied" ? "denied" : "ok",
              detail: notifyAuditDetail(event),
            });
          },
        },
        config: () => notifyCfg,
      });
      const notifyService = createNotifyService({
        tokens,
        store: notifyStore,
        observer: {
          audit: (event) => {
            appendAuditBestEffort(store, logger, {
              at: event.at,
              action: event.event,
              chatJid: null,
              actor: "daemon",
              outcome: event.event === "notify_denied" ? "denied" : "ok",
              detail: notifyAuditDetail(event),
            });
          },
        },
        ingest: async (event) => {
          notifiedDelegations.add(event.delegationId);
          try {
            await ingest.ingest(event);
          } finally {
            // The text went out (or failed) first; the attachments follow to the own chat and the copies are deleted.
            const staged = event.attachments ?? [];
            const found = staged.length > 0 ? notifyStore.get(event.notificationId) : null;
            if (staged.length > 0) {
              if (found && deps.host.sendSelfMedia) {
                const sendMedia = deps.host.sendSelfMedia.bind(deps.host);
                await deliverAttachments(
                  {
                    send: sendMedia,
                    discard: attachmentStager.discard,
                    log: (line) => logger.warn(line),
                    mirror: async (item) => {
                      await webChannelRef?.service.mirrorFile(item);
                    },
                  },
                  found,
                  staged,
                );
              } else {
                await attachmentStager.discard(staged);
              }
            }
          }
        },
        attachments: attachmentStager,
        config: () => notifyCfg,
        now: () => deps.clock.now(),
      });
      bindNotify(notifyService);
      // Ordinary owner session (`wa notify --session`): a single-use token per call, depth 1.
      // Local external tool (`wa notify --source <label>`): same service, identity derived from the label.
      const notifyExternal = createExternalNotify({
        tokens,
        service: notifyService,
        isConnected: async () => (await deps.host.status()).state === "connected",
      });
      // Ordinary owner session by its id (the daemon only accepts a session it knows).
      const resolveLocalSession = async (
        session: string,
      ): Promise<{ sessionId: string; sessionName: string; sessionCode: string }> => {
        const rows = await sessions.list({ limit: 1000 });
        const row = rows.find((r) => r.sessionId.toLowerCase() === session.toLowerCase());
        if (!row) throw new WaError("INVALID_INPUT", "unknown session (use its full id)");
        const sessionId = row.sessionId.toLowerCase();
        return {
          sessionId,
          sessionName: stripUntrustedWrapper(row.title ?? row.aiTitle ?? "") || unnamedSessionName(sessionId),
          sessionCode: sessionId.slice(0, 8),
        };
      };
      // Temporary secret link (`wa notify --kind secret_link`): the one unredacted text to the own chat. It bypasses the
      // notification store, the ingestion and the wake on purpose: nothing but the placeholder is stored and no model
      // ever reads the text. The same channel as `wa notify --session`; the text is checked (hosts, size) before sending.
      const secretLinkSender = options.secretLinkSender;
      if (secretLinkSender) {
        const secretLink = createSecretLinkService({
          config: () => secretLinkConfigOf(config.notify),
          send: async (input) => secretLinkSender(input),
          store: notifyStore,
          redact: (text) => defaultRedactor.redact(text),
          audit: (event) => {
            appendAuditBestEffort(store, logger, {
              at: event.at,
              action: event.event,
              chatJid: null,
              actor: "daemon",
              outcome: event.event === "secret_link_denied" ? "denied" : "ok",
              detail: secretLinkAuditDetail(event),
            });
          },
          now: () => deps.clock.now(),
        });
        bindSecretLinkNotify({
          send: async ({ session, text, ttlSec }) =>
            secretLink.send({
              session: await resolveLocalSession(session),
              text,
              ...(ttlSec !== undefined ? { ttlSec } : {}),
            }),
        });
        cleanups.push(() => bindSecretLinkNotify(null));
      }
      bindLocalNotify({
        notify: async ({ kind, text, session, source, attachments }) => {
          if (source !== undefined) return notifyExternal({ kind, text, source, attachments });
          if (session === undefined) throw new WaError("INVALID_INPUT", "session or source is required");
          const { sessionId, sessionName, sessionCode } = await resolveLocalSession(session);
          const token = tokens.issue({
            delegationId: `local:${sessionId}:${randomUUID().slice(0, 8)}`,
            sessionId,
            sessionName,
            sessionCode,
            assistantRunId: "",
            depth: 1,
          });
          return notifyService.handleRaw(
            token,
            { kind, text, session: sessionId, ...(attachments !== undefined ? { attachments } : {}) },
            "tool",
          );
        },
      });
      openQuestionsBlockOf = () => ingest.openQuestionsBlock();
      notifyStoreRef = notifyStore;
      notifyIngestTtlMs = notifyCfg.questionTtlMs;
      answerQuestion = async (question, text, sourceMessageId) => {
        const found = notifyStore.get(question.questionId);
        if (!found) return false;
        // Question from an ordinary owner session: the answer goes back through the hook spool, not through a delegated run.
        if (found.delegationId.startsWith("local:")) {
          if (!inboxWriter || !sourceMessageId) return false;
          // The router already required the own chat and the owner's account; there is no run, so nothing is tainted.
          const proof = buildOwnerOriginProof({
            chatIsOwnerSelfChat: true,
            fromOwnerAccount: true,
            runTainted: false,
            sourceMessageId,
            bodyIsOwnerVerbatim: true,
          });
          const written = inboxWriter.write({
            sessionId: found.sessionId,
            origin: "owner_chat",
            body: text,
            ownerOrigin: proof,
            // The owner answered this question; it goes along as context attached by the daemon.
            contexts: [questionContext(found.text, found.receivedAt)],
          });
          if (written.ok) {
            notifyStore.markAnswered(found.id);
            // The session that asked may be idle waiting for the answer; the bell wakes it.
            void ringInbox?.(found.sessionId, written.id, hookInstalledFor(found.sessionId));
          }
          return written.ok;
        }
        try {
          await sessions.delegations.accept({
            kind: "send",
            sessionId: found.sessionId,
            text,
            mode: "resume",
            delegated: capped(),
            parentDepth: found.depth,
          });
          notifyStore.markAnswered(found.id);
          return true;
        } catch {
          return false;
        }
      };

      const capped = (mode?: DelegatedMode): DelegatedMode =>
        effectiveDelegated(config.sessions.delegatedMode, mode);
      sessionLaunchOf = (toolName, input) => {
        if (/wa_sessions_delete$/.test(toolName)) {
          const wanted =
            typeof (input as { sessionId?: unknown })?.sessionId === "string"
              ? (input as { sessionId: string }).sessionId
              : "";
          try {
            const peek = sessions.peekRetire(wanted);
            return {
              mode: null,
              bypass: false,
              retire: {
                name: peek.name,
                lastActivity:
                  peek.lastActivityMs === null ? null : isoLocal(peek.lastActivityMs, config.timezone),
                busy: peek.busy,
                createdByAssistant: peek.createdByAssistant,
              },
            };
          } catch {
            return null;
          }
        }
        if (!/wa_sessions_(send_message|create)$/.test(toolName)) return null;
        const record = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
        // The model does not choose the mode; the configured ceiling always applies.
        const mode = capped();
        const sessionId = typeof record.sessionId === "string" ? record.sessionId : undefined;
        const decision = unlocks.resolveLaunchMode({
          runKind: "delegated",
          ...(sessionId ? { sessionId } : {}),
          origin: "owner_or_assistant",
        });
        return { mode, bypass: mode !== "readonly" && decision.mode === "bypass" };
      };
      listSessionsForSettings = () => sessions.list({ limit: 1000 });
      sessionTitlesRef = async () =>
        (await sessions.list({ limit: 1000 }))
          .filter((row) => row.kind !== "assistant" && row.title !== null)
          .map((row) => stripUntrustedWrapper(row.title ?? ""))
          .filter((title) => title !== "");
      refreshSessionTitles();
      const module: SessionsModule = {
        list: (q) => sessions.list(q),
        search: (q) => sessions.search(q),
        read: (q) => sessions.read(q),
        status: (q) => sessions.status(q),
        send: (q) => sessions.send({ ...q, delegated: capped(q.delegated) }),
        create: (q) => sessions.create({ ...q, delegated: capped(q.delegated) }),
      };
      // Asynchronous delegations: the descriptor falls back to the old synchronous send without them. Requests born
      // from a wake run inherit the notice's depth (the depth refusal belongs to the manager).
      // Session just created at the owner's request "with bypass": not in the catalog yet, so it stays here until then.
      const recentSessions = new Map<string, string>();
      // Resolves a catalog name or an id to a session (the same rule for unlocking bypass and for the inbox).
      const sessionCwds = new Map<string, string | null>();
      // Last activity (transcript mtime), used to flag a closed session on the card.
      const sessionMtimes = new Map<string, number>();
      const sessionNameOf = (row: {
        sessionId: string;
        title: string | null;
        aiTitle: string | null;
        firstPrompt: string | null;
      }) =>
        stripUntrustedWrapper(row.title ?? row.aiTitle ?? row.firstPrompt ?? "") ||
        unnamedSessionName(row.sessionId);
      const visibleSessions = async (): Promise<{ id: string; name: string }[]> => {
        const all = await module.list({ limit: 1000 });
        const visible = all.filter((row) => row.kind !== "assistant");
        for (const row of visible) {
          sessionNames.set(row.sessionId.toLowerCase(), sessionNameOf(row));
          sessionCwds.set(row.sessionId.toLowerCase(), row.cwd);
          sessionMtimes.set(row.sessionId.toLowerCase(), row.mtimeMs);
        }
        return visible.map((row) => ({ id: row.sessionId, name: sessionNameOf(row) }));
      };
      const resolveSessionRef = async (ref: string): Promise<ResolvedSession> => {
        const refs = await visibleSessions();
        const recent = recentSessions.get(ref.trim().toLowerCase());
        if (recent !== undefined) return found(ref.trim(), recent);
        // Matching ignores accents and case, uses pt-BR phonetic equivalence, tolerates one typo per word and
        // honors nicknames confirmed by the owner; when in doubt, `ambiguous` with up to three candidates.
        const match = matchSessions(ref, refs, (alias) => ctx.conversation.store.sessionsOfAlias(alias));
        if (match.status === "found") return found(match.id, match.name);
        if (match.status === "ambiguous")
          return { status: "ambiguous", names: match.names, candidates: match.candidates };
        return { status: "none" };
      };
      // Inbox by default: how the daemon knows whether the session's inbox is ready and whether the session is idle.
      const claudeSessionsDir = join(home, ".claude", "sessions");
      // Maintenance session (config): a fixed option on every session-choice card and on every name failure.
      const maintenanceSessionRef = (): { id: string; name: string } | null => {
        const wanted = config.inbox.maintenanceSession?.trim();
        if (!wanted) return null;
        const byId = sessionNames.get(wanted.toLowerCase());
        if (byId !== undefined) return { id: wanted.toLowerCase(), name: byId };
        for (const [id, name] of sessionNames) if (name === wanted) return { id, name };
        // Configured id that the catalog has not named yet (the write resolves the id the same way).
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(wanted))
          return { id: wanted.toLowerCase(), name: unnamedSessionName(wanted.toLowerCase()) };
        return null;
      };
      const maintenanceOffer = (problem: string): { message?: string } => {
        const m = maintenanceSessionRef();
        if (!m) return {};
        const shown = m.name.replace(/[<>"]/g, " ").trim();
        return {
          message: `${problem}. Tell the owner plainly, in the language the owner writes in, and offer the fixed option of sending the case to the maintenance session "${shown}" to investigate; if they say yes, call wa_sessions_inbox_send to "${shown}" with ownerWords: true and, in context, what they asked and what failed.`,
        };
      };
      // Claude Code's rule for project settings. The session's primary directory is the transcript's project (the
      // catalog `cwd` may be a subfolder of it); the local file also applies at the git root.
      const hookInstalledFor = (sessionId: string): boolean => {
        const cwd = sessionCwds.get(sessionId.toLowerCase()) ?? null;
        const files = sessionSettingsFiles({
          home,
          cwd,
          projectFolder: cwd ? transcriptProjectFolder(join(home, ".claude", "projects"), sessionId) : null,
        });
        return files.some((file) => {
          try {
            return readFileSync(file, "utf8").includes(INBOX_HOOK_MARKER);
          } catch {
            return false;
          }
        });
      };
      const inboxReadiness = (sessionId: string): { ready: boolean; reason: string } => {
        if (!config.inbox.enabled || !inboxWriter) return { ready: false, reason: "inbox disabled" };
        if (!hookInstalledFor(sessionId))
          return { ready: false, reason: "hook not found in the settings files" };
        return { ready: true, reason: "" };
      };
      const inboxDeliveryState = (sessionId: string, deliveryId: string): string | null => {
        if (!inboxSweepRoot) return null;
        for (const sub of ["pending", "done", "rejected"]) {
          try {
            const dir = sessionDir(inboxSweepRoot, sessionId.toLowerCase(), sub);
            if (existsSync(dir) && readdirSync(dir).some((name) => name.includes(deliveryId))) return sub;
          } catch {
            // keep going
          }
        }
        return null;
      };
      // Routines scheduled from the chat, on top of `amesh routine` (wa does not store routines).
      const routinesService = new RoutinesService({
        port: createAmeshRoutinesPort({
          command: () => resolveAmeshCommand(home, parentEnv.PATH),
        }),
      });
      bindRoutines({
        service: routinesService,
        isOwnerTurn: (runId) => {
          const trigger = ctx.pipeline()?.runContext(runId)?.trigger;
          return trigger !== undefined && isOwnerRunTrigger(trigger);
        },
      });
      // The pause/delete card shows the routine as the mesh stores it (a daemon fact, not the model's).
      routineCardOf = async (toolName, input) => {
        if (!/wa_routines_(set_enabled|delete)$/.test(toolName)) return null;
        const r = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
        try {
          const view = await routinesService.describe({
            ...(typeof r.name === "string" ? { name: r.name } : {}),
            ...(typeof r.id === "string" ? { id: r.id } : {}),
            ...(typeof r.node === "string" ? { node: r.node } : {}),
          });
          return view
            ? { mode: null, bypass: false, routine: { ...view, createdByAssistant: view.createdByAssistant } }
            : null;
        } catch {
          return null;
        }
      };
      cleanups.push(() => {
        bindRoutines(null);
        routineCardOf = null;
      });
      bindAliasTool({
        set: ({ session, alias }, runId) => {
          if (!runId)
            return Promise.resolve({
              ok: false,
              reason: "no_run",
              message: "Only an assistant run can set a nickname.",
            });
          return ctx.conversation.setAlias(runId, session, alias);
        },
      });
      ctx.conversation.attach({
        sessions: async () => visibleSessions(),
        inboxReady: async (sessionId) => inboxReadiness(sessionId),
        activity: (sessionId) => readSessionActivity(claudeSessionsDir, sessionId),
        delegationState: (id) => sessions.delegations?.describe(id)?.record.state ?? null,
        inboxState: inboxDeliveryState,
        lastActivityAt: (id) => sessionMtimes.get(id.toLowerCase()) ?? null,
        maintenance: maintenanceSessionRef,
        // A clean run picks the target from the owner's words; an unknown run counts as tainted.
        runTainted: (runId) => ctx.pipeline()?.runContext(runId)?.tainted ?? true,
        // What the owner quoted in this turn, from the daemon's own records: the origin session registered for each
        // quoted output (WhatsApp ledger or panel chat origin) and the texts the assistant wrote, for a session id in them.
        quotedOf: async (runId) => {
          const ids = agentStore.runs.get(runId)?.inboxIds ?? [];
          const self = deps.host.selfJid();
          const recorded = new Set<string>();
          const assistantTexts: string[] = [];
          for (const id of ids) {
            const quotedId = self ? store.getMessage(self, id)?.quotedMessageId : null;
            if (!self || !quotedId) continue;
            const output = ctx.conversation.store.outbound(self, quotedId);
            if (!output) continue;
            if (output.targetSession) recorded.add(output.targetSession.toLowerCase());
            const text = store.getMessage(self, quotedId)?.text;
            if (text) assistantTexts.push(text);
          }
          const panelIds = ids.filter((id) => agentStore.channelMessages.get(ChannelId.Web, id) !== null);
          for (const hop of panelQuoteHops(panelIds, {
            message: (id) => agentStore.channelMessages.get(ChannelId.Web, id),
            turnTainted: () => null,
          })) {
            // Only what the owner chose (depth 1), and only what he did not write himself.
            if (hop.depth !== 1 || !hop.available || hop.author === "owner") continue;
            const origin = ctx.conversation.store.panelOrigin(hop.id);
            if (origin) recorded.add(origin);
            if (hop.text) assistantTexts.push(hop.text);
          }
          return { recorded: [...recorded], assistantTexts };
        },
      });
      const delegations = {
        ...sessions.delegations,
        accept: async (req: Parameters<typeof sessions.delegations.accept>[0]) => {
          // Owner's request in the chat. Sending to an existing session only runs directly if the owner asked for it
          // explicitly (otherwise the inbox applies) and only for a target the owner confirmed.
          if (req.kind === "send" && req.assistantRunId && req.sessionId) {
            const conv = ctx.conversation;
            if (conv.hasTurn(req.assistantRunId)) {
              const direct = conv.directRunAllowed(req.assistantRunId, req.ownerAskedDirectRun === true);
              if (!direct.allowed) throw new SessionsError("INVALID_REQUEST", direct.message);
              const verdict = await conv.authorizeWrite(req.assistantRunId, req.sessionId);
              if (!verdict.ok) throw new SessionsError("INVALID_REQUEST", verdict.message);
              // The owner quoted a report from another session: a direct run there is not the owner's request.
              if (verdict.redirectedFrom)
                throw new SessionsError("INVALID_REQUEST", t("agentChat.service.quoteOriginConflict"));
              // In a tainted run the model picks the target, but then its text cannot go along: a direct run carries
              // the model's text, so only the inbox (with the owner's words) works for that target.
              if (verdict.basis === "model_choice") {
                conv.recordAction(
                  req.assistantRunId,
                  "did not run directly in a session chosen by the assistant in a turn that read third-party content: the box with the owner's own words is the way",
                );
                throw new SessionsError("INVALID_REQUEST", DIRECT_RUN_TAINTED_CHOICE);
              }
              conv.addTarget(
                req.assistantRunId,
                verdict.session,
                "sent",
                verdict.basis === "untracked" ? "unconfirmed" : verdict.basis,
              );
            }
          }
          const acceptance = await sessions.delegations.accept({
            ...req,
            delegated: capped(req.delegated),
            ...(req.assistantRunId && wakeDepths.has(req.assistantRunId)
              ? { parentDepth: wakeDepths.get(req.assistantRunId) as number }
              : {}),
          });
          if (req.kind === "send" && req.assistantRunId && ctx.conversation.hasTurn(req.assistantRunId)) {
            const session = { id: acceptance.sessionId, name: acceptance.sessionName };
            ctx.conversation.noteDelivery({
              id: acceptance.delegationId,
              runId: req.assistantRunId,
              kind: "delegation",
              session,
              state: acceptance.state,
            });
            ctx.conversation.recordAction(
              req.assistantRunId,
              acceptance.state === "awaiting_handoff"
                ? `asked to run directly in the session "${acceptance.sessionName}", but it is open on the computer: waiting for the owner`
                : `sent a direct run to the session "${acceptance.sessionName}" (state ${acceptance.state})`,
            );
            if (acceptance.state === "awaiting_handoff") {
              ctx.conversation.openHandoffQuestion(req.assistantRunId, acceptance.delegationId, session);
            }
          }
          if (req.kind === "create" && !acceptance.duplicate) {
            // No regex is used to recognize "and grant bypass to it". The session created by this run is remembered
            // (it is not in the catalog yet) and marked as created in the owner's turn: if the model asks for its
            // bypass, the target is structural (the id this run created), even in a tainted turn.
            recentSessions.set(acceptance.sessionId.toLowerCase(), acceptance.sessionName);
            if (req.assistantRunId)
              ctx.conversation.noteCreated(req.assistantRunId, {
                id: acceptance.sessionId,
                name: acceptance.sessionName,
              });
          }
          return acceptance;
        },
      };
      bindSessions(
        { ...module, delegations, retire: sessions.retire, peekRetire: sessions.peekRetire },
        (runId) => ctx.pipeline()?.markRunTainted(runId),
        (event) => {
          // Fact observed by the daemon: a lookup the assistant made during an owner turn.
          if (!ctx.conversation.hasTurn(event.runId)) return;
          const known = event.sessionIds.map((id) => ({
            id,
            name: sessionNames.get(id.toLowerCase()) ?? unnamedSessionName(id),
          }));
          if (event.method === "list" || event.method === "search") {
            void ctx.conversation.noteSearch(event.runId, known);
          } else {
            const id = event.sessionIds[0];
            if (id) void ctx.conversation.noteConsulted(event.runId, id, "consulted");
          }
        },
        // Retiring a session requires the owner's own request in this turn (same rule as relaying a message).
        (runId) => {
          const trigger = ctx.pipeline()?.runContext(runId)?.trigger;
          return trigger !== undefined && isOwnerRunTrigger(trigger);
        },
      );

      // Cursor sessions, Claude continuity (claude-session) and VS Code quit.
      // A binary found on the PATH (`agent` or `cursor-agent`) is only used when the default path does not exist;
      // with `~/.local/bin/agent` installed nothing changes. Resolution happens once, at startup.
      const defaultAgentBin = join(home, ".local", "bin", "agent");
      let discoveredAgentBin: string | null = null;
      const resolveAgentBin = async (): Promise<string> => {
        const configured = ctx.config.cursorSessions.agentCommand ?? ctx.config.runner.agentCommand;
        const found =
          configured ??
          (await findExecutable("agent", parentEnv, [join(home, ".local", "bin")])) ??
          (await findExecutable("cursor-agent", parentEnv, [join(home, ".local", "bin")]));
        if (!found) {
          throw new WaError(
            "INVALID_INPUT",
            "Cannot find `agent`/`cursor-agent`. Set assistant.runner.agentCommand or assistant.cursorSessions.agentCommand.",
          );
        }
        return found;
      };
      bindCursorSessions(
        new CursorSessionsService({
          config: () => ctx.config.cursorSessions,
          workspaceCandidates: () => {
            const roots = ctx.config.sessions.roots ?? [];
            const work = sessionsWorkDir(ctx.config, stateDir);
            return [...roots, work, home].filter((p): p is string => typeof p === "string" && p.length > 0);
          },
          inboxRoot: () => join(stateDir, "cursor-inbox"),
          resolveAgentCommand: () => {
            // Synchronous resolution from the config; the create/launch path awaits ports that call this.
            const configured = ctx.config.cursorSessions.agentCommand ?? ctx.config.runner.agentCommand;
            if (configured) return configured;
            return discoveredAgentBin ?? defaultAgentBin;
          },
          scrubEnv: (env) => {
            const asRecord: Record<string, string> = {};
            for (const [k, v] of Object.entries(env)) {
              if (typeof v === "string") asRecord[k] = v;
            }
            return scrubEnv(asRecord);
          },
          home,
        }),
      );
      void resolveAgentBin()
        .then(async (found) => {
          if (found !== defaultAgentBin && !(await isExecutable(defaultAgentBin))) discoveredAgentBin = found;
        })
        .catch(() => undefined);
      bindClaudeContinuity(
        new ClaudeContinuityService({
          claudeDir: join(home, ".claude"),
          home,
          resolveCommand: () => join(home, ".local", "bin", "claude-session"),
        }),
      );
      if (options.humanGate) {
        bindEditorQuit({ gate: options.humanGate });
      } else {
        bindEditorQuit(null);
      }

      // Grants from the phone: TOTP, the secrets screen (before anything is written) and the chat service.
      const voice = createOwnerVoice();
      const totpGate = new TotpGate({
        keychain: options.keychain ?? EMPTY_KEYCHAIN,
        store: new SqliteTotpStateStore(agentStore.db),
        clock: () => deps.clock.now(),
        logger: { warn: (o, m) => deps.logger.warn(o, m) },
      });
      // A new code request replaces the previous one at the gate (only one exists). The state of the module that
      // lost the request is cleared and the owner is told in plain language, so they do not wait for a code that
      // no longer counts.
      let restartForSuperseded: DaemonRestartService | null = null;
      const onCodeRequestSuperseded = (supersededId: string): void => {
        const droppedUnlock = chatGrant.dropSuperseded(supersededId);
        const droppedRestart = restartForSuperseded?.dropSuperseded(supersededId) ?? false;
        const droppedGate = options.gateCode?.dropSuperseded(supersededId) ?? false;
        if (!droppedUnlock && !droppedRestart && !droppedGate) return;
        void hostSend(t("daemon.assistantParts.codeRequestReplaced")).catch(() => undefined);
      };
      totpGateRef = totpGate;
      const chatGrant = createChatGrantService({
        store: unlockStore,
        unlocks,
        gate: totpGate,
        clock: deps.clock,
        runs: {
          get: (runId) => {
            const info = ctx.pipeline()?.runContext(runId);
            if (!info) return null;
            return {
              tainted: info.tainted,
              trigger:
                info.trigger === "phone"
                  ? "owner_chat"
                  : info.trigger === "notify_wake"
                    ? "notify_wake"
                    : "other",
            };
          },
        },
        sessions: { resolve: resolveSessionRef },
        // A tainted run asks for the code only for the session the owner pointed to (name, quote, card, last target).
        ownerTarget: {
          check: async (runId, sessionId) => {
            const verdict = await ctx.conversation.authorizeUnlock(runId, sessionId);
            return verdict.ok
              ? { ok: true }
              : { ok: false, message: verdict.message, candidates: verdict.candidates.map((c) => c.name) };
          },
        },
        owner: { sendToOwner: hostSend },
        scrub: { outcomeOf: (chat, id) => scrubOutcome(store, chat, id) },
        voice: { render: (situation, o) => voice.render(situation as unknown as PromptSituation, o) },
        isMainConversationSession,
        // No default expiry: only the cap, read on every request.
        maxExpiryMinutes: () => config.unlock.maxExpiryMinutes,
        logger: { info: (o, m) => deps.logger.info(o, m), warn: (o, m) => deps.logger.warn(o, m) },
      });
      chatGrantRef = chatGrant;
      const stateSource = createDaemonStateSource({
        clock: deps.clock,
        unlocks,
        store: unlockStore,
        pendingCodeId: () => totpGate.pendingRequest(deps.clock.now())?.id ?? null,
        inboxEnabled: () => config.inbox.enabled,
        defaultSessionMode: () => config.sessions.delegatedMode,
        // The assistant's own folder is left out of the list (a session created inside it would be hidden); the work folder is listed separately.
        projectFolders: () =>
          config.sessions.roots.filter(
            (root) => root.replace(/\/+$/, "") !== workspaceDir && !root.startsWith(`${workspaceDir}/`),
          ),
        workFolder: () => workSessionsDir,
        // Where the assistant sends improvement requests on its own when the owner complains about it.
        maintenanceSession: () => (config.inbox.enabled ? maintenanceSessionRef() : null),
      });
      // Before building the block, learn the names of unlocked sessions or sessions with an open request that are not known yet.
      const learnNames = async (): Promise<void> => {
        const now = deps.clock.now();
        const targets = [...unlockStore.listActive(now), ...unlockStore.pendingRequests(now)].filter(
          (r) => r.targetKind === "session" && !sessionNames.has(r.targetId.toLowerCase()),
        );
        if (targets.length === 0) return;
        for (const row of await module.list({ limit: 1000 })) {
          if (row.kind === "assistant") continue;
          sessionNames.set(
            row.sessionId.toLowerCase(),
            stripUntrustedWrapper(row.title ?? row.aiTitle ?? row.firstPrompt ?? "") ||
              unnamedSessionName(row.sessionId),
          );
        }
      };
      daemonStateOf = async () => {
        await learnNames().catch(() => undefined);
        return stateSource.block();
      };
      const codePending = (): boolean => totpGate.pendingRequest(deps.clock.now()) != null;
      bindUnlockChat({
        request: async (input, runId) =>
          withOpenCodeNote(await chatGrant.request(input, runId), codePending()),
        revoke: async (input, runId) => withOpenCodeNote(await chatGrant.revoke(input, runId), codePending()),
        list: () => withOpenCodeNote(chatGrant.list(), codePending()),
      });
      bindUnlockOwner({
        grant: (input) => unlocks.grant({ ...input, actor: "cli" }),
        list: () => unlocks.list(deps.clock.now()),
        revoke: (selector) => unlocks.revoke(selector, deps.clock.now()),
      });
      let requesterRunId: string | null = null;
      const buildRestartService = (): DaemonRestartService => {
        const markerPath = join(deps.stateDir, "tests-marker.json");
        const lastPath = join(deps.stateDir, "last-restart.json");
        const readJson = (path: string): Record<string, unknown> | null => {
          try {
            const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
            return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
          } catch {
            return null;
          }
        };
        return new DaemonRestartService({
          onSuperseded: onCodeRequestSuperseded,
          gate: totpGate,
          codeTexts: {
            render: (_situation, c) =>
              voice.render(PromptSituation.CodeAsk, {
                requestId: c.requestId,
                params: { unlocks: c.action ?? "this" },
              }),
          },
          owner: { sendToOwner: hostSend },
          ports: {
            readTestsMarker: () => {
              const marker = readJson(markerPath);
              return marker && typeof marker.status === "string" && typeof marker.writtenAt === "number"
                ? { status: marker.status, writtenAt: marker.writtenAt }
                : null;
            },
            // The run that asked for the restart does not count (it is only waiting for the code); any other run or running session does.
            runInFlight: () =>
              (registry as RunRegistry).activeRunIds().some((id) => id !== requesterRunId) ||
              delegationLog.listByStates(["started"]).length > 0,
            lastRestartAt: () => {
              const last = readJson(lastPath);
              return typeof last?.at === "number" ? last.at : null;
            },
            // Linux: the restart goes through the systemd user unit, so it only exists when the unit does.
            systemdUnitExists: () =>
              existsSync(
                join(
                  userUnitsDirFor(parentEnv, home),
                  systemdUnitFile(systemdUnitNameFor(config.restart.launchdLabel)),
                ),
              ),
          },
          config: () => ({
            launchdLabel: config.restart.launchdLabel,
            uid: process.getuid?.() ?? -1,
            platform: process.platform,
            markerMaxAgeMs: config.restart.markerMaxAgeMin * 60_000,
            minIntervalMs: config.restart.minIntervalMin * 60_000,
          }),
          runner: {
            spawnDetached:
              options.spawnDetached ??
              ((argv) => {
                const [command, ...args] = argv;
                if (!command) return;
                const child = spawn(command, args, { detached: true, stdio: "ignore" });
                child.on("error", () => undefined);
                child.unref();
              }),
          },
          markRestart: (at) => {
            try {
              writeFileSync(lastPath, JSON.stringify({ at }), { mode: 0o600 });
            } catch {
              // Without the record the rate limit does not apply, but the restart goes ahead.
            }
          },
          audit: (entry) => {
            appendAuditBestEffort(store, logger, {
              at: deps.clock.now(),
              action: `daemon_restart_${entry.outcome}`,
              chatJid: null,
              actor: "assistant",
              outcome: entry.outcome === "restarting" || entry.outcome === "asked" ? "ok" : "denied",
              detail: [entry.reason, entry.requestId].filter(Boolean).join(" ") || null,
            });
          },
          now: () => deps.clock.now(),
          newId: () => randomUUID().slice(0, 8),
        });
      };
      // Session inbox: the assistant hands the spool what the owner asked for (with the daemon's proof of origin).
      if (config.inbox.enabled) {
        const inboxRoot = join(deps.stateDir, "inbox");
        mkdirSync(inboxRoot, { recursive: true, mode: 0o700 });
        chmodSync(inboxRoot, 0o700);
        const inboxKey = ensureKeyFile(join(deps.stateDir, "inbox.key"));
        const writer = new InboxSpoolWriter({
          root: inboxRoot,
          key: inboxKey,
          now: () => deps.clock.now(),
          maxPerHour: config.inbox.maxPerHour,
        });
        inboxWriter = writer;
        inboxSweepRoot = inboxRoot;
        // At most one note per owner message (or per body) and per session, while the first one is still valid.
        const relayDedup = new RelayDedup({
          now: () => deps.clock.now(),
          ttlMs: () => clampTtlHours(config.inbox.messageTtlHours) * HOUR_MS,
          state: (sessionId, noteId) => noteState(inboxRoot, sessionId, noteId),
        });
        // Read monitor. A note the session did not pick up right away is checked again after a few minutes; only if
        // it is still unread does the owner get ONE notice. Kept in memory (a restart loses checks in progress).
        const readMonitor = new InboxReadMonitor({
          clock: deps.clock,
          minutes: () => config.inbox.readCheckMinutes,
          state: (sessionId, noteId) => noteState(inboxRoot, sessionId, noteId),
          notify: async (text) => {
            await hostSend(text);
          },
          formatTime: (at) => formatLocal(at, deps.clock.now()),
          logger: deps.logger,
          // Before warning, one more attempt (defined further down, with the doorbell and the opening).
          retry: async (note) => (readRetryRef ? readRetryRef(note) : false),
          statePath: join(deps.stateDir, "inbox-read-watch.json"),
        });
        cleanups.push(() => readMonitor.stop());
        let readRetryRef: ((note: ReadWatch) => Promise<boolean>) | null = null;
        /** Schedules a check when the read was not confirmed; returns the sentence that goes into the confirmation. */
        const watchRead = (input: {
          noteId: string;
          sessionId: string;
          sessionName: string;
          activity: DeliveryActivity;
          wake: InboxWakeOutcome | undefined;
          hookOk: boolean;
        }): string => {
          // The doorbell saw the session pick up the note; without the hook it does not read on its own. A closed
          // session is only watched when the daemon is opening it (a listed session); a closed session outside the
          // list was already reported as waiting for the owner in the confirmation.
          if (input.wake === "delivered" || input.wake === "resumed" || !input.hookOk) return "";
          if ((input.activity === "closed" || input.activity === "unknown") && input.wake !== "opening")
            return "";
          const busy = input.activity === "busy";
          const watched = readMonitor.watch({
            noteId: input.noteId,
            sessionId: input.sessionId,
            sessionName: input.sessionName,
            leftAt: deps.clock.now(),
            busy,
          });
          if (!watched) return "";
          const minutes = config.inbox.readCheckMinutes * (busy ? 2 : 1);
          return t("daemon.assistantParts.watchRead", { minutes });
        };
        watchReadRef = watchRead;
        // The note lifetime is a single value; the hook reads it from this file on every call (no reinstall needed).
        try {
          writeHookPolicy(inboxRoot, config.inbox.messageTtlHours);
        } catch (error) {
          deps.logger.warn({ event: "inbox_policy_write_failed", err: String(error) }, "inbox hook policy");
        }
        // Doorbell through the message channel between Claude Code sessions (fixed text with the id, no content).
        const waker = new SessionWaker({
          enabled: () => config.inbox.wakeSessions,
          claudeDir: join(home, ".claude"),
          pendingDir: (sessionId) => sessionDir(inboxRoot, sessionId.toLowerCase(), "pending"),
          observeMs: () => config.inbox.wakeObserveMs,
        });
        const wakeStatePath = join(deps.stateDir, "inbox-wake.json");
        // Every doorbell goes through this record (one per note, also after a restart).
        const ringTracker = new PendingRingTracker({
          statePath: join(deps.stateDir, "inbox-rings.json"),
          now: () => deps.clock.now(),
        });
        ringInbox = async (sessionId, envelopeId, hookOk) => {
          const report = await waker.wake({ sessionId: sessionId.toLowerCase(), envelopeId, hookOk });
          if (!["busy", "closed", "unknown", "skipped"].includes(report.outcome))
            ringTracker.record([envelopeId]);
          // Only enums and ids in the log, never content. `wa doctor` reads the last result from the file.
          deps.logger.info(
            {
              event: "inbox_wake",
              outcome: report.outcome,
              session: sessionId.slice(0, 8),
              envelope: envelopeId,
              claudeVersion: report.version,
            },
            "session box doorbell",
          );
          if (!["busy", "closed", "unknown", "skipped"].includes(report.outcome)) {
            try {
              writeFileSync(
                wakeStatePath,
                JSON.stringify({
                  at: deps.clock.now(),
                  outcome: report.outcome,
                  claudeVersion: report.version,
                }),
                { mode: 0o600 },
              );
            } catch {
              // Best effort: without the file the doctor just does not show the last ring.
            }
          }
          return report;
        };
        const ring = ringInbox;
        // A session the assistant creates only exists while it runs (a run without a window): once closed, the doorbell
        // has nobody to wake and the note would sit there forever. The daemon resumes it in a run (fixed doorbell
        // text; the note itself still comes only from the signed file, through the hook). Once per note; if one of
        // our own runs is active, it waits for that run to finish.
        const resumeForBox = async (
          sessionId: string,
          envelopeId: string,
          fromSweep: boolean,
        ): Promise<boolean> => {
          const key = `resume:${envelopeId}`;
          if (ringTracker.anyRung([key])) return false;
          ringTracker.record([key], fromSweep);
          // A daemon run starts without hooks (`--setting-sources ""`, `disableAllHooks`): the doorbell alone delivers
          // nothing. The daemon consumes the notes as the hook would (signature checked, `pending` -> `done`) and
          // sends the same text the hook would as the run request. If the run is not accepted, the notes go back
          // to `pending`.
          const spool = inboxRoot;
          const notes = consumeInbox(sessionId, {
            spool,
            keyPath: join(deps.stateDir, "inbox.key"),
            ttlMs: ttlHours * HOUR_MS,
            now: deps.clock.now(),
          });
          if (notes.length === 0) return false;
          const text = renderInjection(notes, spoolFullTextWriter(spool));
          try {
            await sessions.delegations.accept({
              kind: "send",
              sessionId,
              text,
              mode: "resume",
              delegated: capped(),
            });
            deps.logger.info(
              {
                event: "inbox_resume",
                session: sessionId.slice(0, 8),
                envelope: envelopeId,
                notes: notes.length,
              },
              "session resumed without a window to read its box",
            );
            return true;
          } catch (error) {
            for (const note of notes) {
              const name = `${String(note.createdAt).padStart(13, "0")}-${note.id}.json`;
              try {
                renameSync(
                  join(sessionDir(spool, sessionId.toLowerCase(), "done"), name),
                  join(sessionDir(spool, sessionId.toLowerCase(), "pending"), name),
                );
              } catch {
                // best effort: the note stays in done and the warning below records the failure
              }
            }
            deps.logger.warn(
              { event: "inbox_resume_failed", session: sessionId.slice(0, 8), err: String(error) },
              "created session resume",
            );
            return false;
          }
        };
        // A regular closed session the owner put on the list: open its tab in VS Code through the extension link (the
        // process starts on its own, even with VS Code closed) and ring the doorbell. Once per note and one opening
        // per session at a time; if it does not come up while waiting, it runs without a window when the fallback is
        // enabled. Runs in the background: delivery to the owner does not wait for VS Code.
        const openListNow = (): string[] => options.openList?.current() ?? config.inbox.openSessions;
        const openingSessions = new Set<string>();
        const openThenRing = async (
          sessionId: string,
          envelopeId: string,
          fromSweep: boolean,
          /** The read watcher's retry uses a different key (the first opening was already recorded). */
          retryAttempt = false,
        ): Promise<void> => {
          const sid = sessionId.toLowerCase();
          const key = retryAttempt ? `reopen:${envelopeId}` : `open:${envelopeId}`;
          if (openingSessions.has(sid) || ringTracker.anyRung([key])) return;
          ringTracker.record([key], fromSweep);
          openingSessions.add(sid);
          try {
            const outcome = await openSessionInEditor(
              sid,
              { waitMs: config.inbox.openWaitSec * 1000 },
              realEditorOpenPorts(
                // Ready = a process with a socket and an idle or busy state; right after startup the state is still
                // unknown and the doorbell would not ring (measured: one lost ring, delivered only by the sweep).
                async (id) => {
                  const found = await findSessionInbox(claudeSessionsDir, id);
                  return found.status === "found" && found.inbox.status !== "unknown";
                },
              ),
            );
            deps.logger.info(
              { event: "inbox_editor_open", session: sid.slice(0, 8), envelope: envelopeId, outcome },
              "closed session opened in the editor",
            );
            const shownName = (sessionNameById(sid) ?? unnamedSessionName(sid)).replace(/[<>"]/g, " ").trim();
            if (outcome === "opened") {
              const rang = await ring(sid, envelopeId, true);
              // Success is only announced when the daemon opened or resumed the session.
              await hostSend(editorOpenNotice(shownName, "opened", rang.outcome)).catch(() => undefined);
              return;
            }
            const resumed = config.inbox.openFallbackResume
              ? await resumeForBox(sid, envelopeId, fromSweep)
              : false;
            await hostSend(editorOpenNotice(shownName, outcome, undefined, resumed)).catch(() => undefined);
          } finally {
            openingSessions.delete(sid);
          }
        };
        const startOpenThenRing = (
          sessionId: string,
          envelopeId: string,
          fromSweep: boolean,
          retryAttempt = false,
        ): void => {
          openThenRing(sessionId, envelopeId, fromSweep, retryAttempt).catch((error: unknown) =>
            deps.logger.warn(
              { event: "inbox_editor_open_failed", session: sessionId.slice(0, 8), err: String(error) },
              "open closed session",
            ),
          );
        };
        // Retry by the read watcher (one per note): open = ring again; closed or stateless and on the owner's list =
        // open again in VS Code; off the list = nothing to try (the owner is told).
        readRetryRef = async (note: ReadWatch): Promise<boolean> => {
          if (!config.inbox.wakeSessions) return false;
          const sid = note.sessionId.toLowerCase();
          const hookOk = hookInstalledFor(sid);
          if (!hookOk) return false;
          const activity = await readSessionActivity(claudeSessionsDir, sid);
          if (activity === "idle" || activity === "busy") {
            const report = await ring(sid, note.noteId, hookOk);
            deps.logger.info(
              { event: "inbox_read_retry", session: sid.slice(0, 8), how: "ring", outcome: report.outcome },
              "unread note retried",
            );
            return true;
          }
          if (sessions.isCreatedByAssistant(sid) || !isOpenListed(openListNow(), sid)) return false;
          deps.logger.info(
            { event: "inbox_read_retry", session: sid.slice(0, 8), how: "open" },
            "unread note retried",
          );
          startOpenThenRing(sid, note.noteId, true, true);
          return true;
        };
        readMonitor.restore();
        const boxWake = async (
          sessionId: string,
          envelopeId: string,
          activity: DeliveryActivity,
          hookOk: boolean,
        ): Promise<InboxWakeOutcome | undefined> => {
          const createdByAssistant = sessions.isCreatedByAssistant(sessionId);
          const plan = planBoxWake({
            wakeEnabled: config.inbox.wakeSessions,
            hookOk,
            createdByAssistant,
            activity,
            heldByDaemonRun:
              createdByAssistant && activity === "busy" && (await sessions.isHeldByAssistant(sessionId)),
            openListed: isOpenListed(openListNow(), sessionId),
          });
          if (plan === "open") {
            startOpenThenRing(sessionId, envelopeId, false);
            return "opening";
          }
          if (plan === "resume")
            return (await resumeForBox(sessionId, envelopeId, false)) ? "resumed" : "failed";
          if (plan === "after_run") return "after_run";
          if (plan === "ring") return (await ring(sessionId, envelopeId, hookOk)).outcome;
          // Closed and off the list: offer to add it (daemon card), only when no other card is open (the digit must
          // be unambiguous) and adding is available.
          if (
            activity === "closed" &&
            hookOk &&
            config.inbox.wakeSessions &&
            !createdByAssistant &&
            options.openList &&
            otherCardCount() === 0 &&
            (approvals?.listPending().length ?? 0) === 0
          ) {
            openAddCards.open({
              sessionId: sessionId.toLowerCase(),
              envelopeId,
              sessionName: sessionNameById(sessionId) ?? unnamedSessionName(sessionId),
            });
            return "offer_open";
          }
          return undefined;
        };
        const openAddCards = new OpenAddCards(() => deps.clock.now());
        openAddCardsRef = openAddCards;
        // The owner answered 1: the daemon asks for the code (human gate on WhatsApp) and, with it, opens the session
        // so it can read the note. In the background: the code request waits up to 10 minutes.
        openAddByCardRef = (offer) => {
          const add = options.openList?.add;
          if (!add) return t("daemon.assistantParts.openList.cannotChange");
          add(offer.sessionId)
            .then(() => {
              deps.logger.info(
                { event: "inbox_open_list_added", session: offer.sessionId.slice(0, 8) },
                "session added to the open list by card",
              );
              startOpenThenRing(offer.sessionId, offer.envelopeId, false);
            })
            .catch((error: unknown) =>
              deps.logger.warn(
                {
                  event: "inbox_open_list_add_failed",
                  session: offer.sessionId.slice(0, 8),
                  err: String(error),
                },
                "open list add by card",
              ),
            );
          const shown = offer.sessionName.replace(/[<>"]/g, " ").trim();
          return t("daemon.assistantParts.openList.askCode", { session: shown });
        };
        // The DAEMON reads the owner's messages from its own database (own chat, own account, not forwarded) and
        // delivers their text as is. No model text and no third-party text goes in, so the taint of the requesting
        // run (if there was one) changes nothing; the target comes only from facts about the owner.
        // The last notice the TARGET session sent the owner within the last hour is attached by the daemon, without a
        // model, to the note for it (covers "option 3", "go ahead and clean it"). The model does not read session
        // text for this, so the turn does not become tainted. A notice from another session, or older than the
        // window, is not included.
        const latestNoticeContext = (sessionId: string): RelayContext | null => {
          const found = notifyStoreRef?.latestForSession(
            sessionId,
            deps.clock.now() - NOTICE_CONTEXT_WINDOW_MS,
          );
          if (!found) return null;
          return noticeContext(
            defaultRedactor.redact(found.text).text,
            found.receivedAt,
            NOTICE_KIND_LABEL[found.kind] ?? "notice",
          );
        };
        // The assistant's own last message to the owner, when it ended with a question still unanswered as this run
        // began (the daemon's record, not the model's memory): goes with the relayed message so a short answer
        // ("a", "yes", "option 3") reaches the session with the question and the options it answers. No word list
        // decides that it is an answer; the daemon states the fact and the session reads both blocks.
        const pendingAssistantQuestionContext = (runId: string | null | undefined): RelayContext | null => {
          const pending = runId ? ctx.pipeline()?.runPendingReply(runId) : null;
          if (!pending) return null;
          return assistantQuestionContext(
            defaultRedactor.redact(pending.text).text,
            pending.askedAt,
            pending.fromTaintedTurn,
          );
        };
        // The text of the messages the owner quoted (with the voice transcripts) goes to the session in a daemon
        // block, without a model, read from the daemon's own database by the same quote-chain walk the assistant uses.
        const HOP_AUTHOR_LABEL: Readonly<Record<NonNullable<QuoteHop["author"]>, string>> = {
          owner: "the owner",
          assistant: "the assistant (earlier reply)",
          daemon: "the daemon (a notice, which may carry session or tool text)",
          third_party: "another person (forwarded or third-party)",
          unknown: "unknown author (not in the daemon's records)",
        };
        const HOP_KIND_LABEL: Readonly<Record<string, string>> = {
          image: "image",
          sticker: "sticker",
          video: "video",
          document: "document",
          voice: "audio without a transcript",
          audio: "audio without a transcript",
          location: "location",
          contact: "contact",
        };
        // The same text for a message the owner typed in the panel chat: there the quote is `replyTos` of the chat's own
        // store (no WhatsApp `quotedMessageId`), read by the daemon with the same redaction and author marks.
        const panelQuote = (messageIds: readonly string[]): RelayContext | null =>
          panelQuoteContext(
            messageIds,
            {
              message: (id) => agentStore.channelMessages.get(ChannelId.Web, id),
              turnTainted: (turnId) => ctx.pipeline()?.isTurnTainted(turnId) ?? null,
            },
            (text) => defaultRedactor.redact(text).text,
          );
        const ownerQuoteContext = async (messageIds: readonly string[]): Promise<RelayContext | null> =>
          mergeDaemonContexts(panelQuote(messageIds), await whatsAppQuoteContext(messageIds));
        const whatsAppQuoteContext = async (messageIds: readonly string[]): Promise<RelayContext | null> => {
          const self = deps.host.selfJid();
          if (!self) return null;
          const quoting = [...messageIds]
            .reverse()
            .map((id) => store.getMessage(self, id))
            .find((m) => !!m?.quotedMessageId);
          if (!quoting?.quotedMessageId) return null;
          try {
            const chain = await walkQuoteChain(
              self,
              quoting.quotedMessageId,
              {
                selfJid: self,
                message: async (chat, id) => store.getMessage(chat, id),
                outbound: (chat, id) => ctx.conversation.store.outbound(chat, id),
                inboxRow: (chat, id) => agentStore.inbox.get(chat, id),
                voiceText: (chat, id) => agentStore.voiceTranscripts.get(chat, id)?.usedText ?? null,
                downloadImage: async () => null,
                // The session receives the whole split message, not just the quoted part.
                outboundSiblings: (chat, id, windowMs) =>
                  ctx.conversation.store.outboundSiblings(chat, id, windowMs),
              },
              new Set(messageIds),
            );
            const hops: QuotedHopForSession[] = chain.hops.map((hop) => ({
              depth: hop.depth,
              available: hop.status === "ok",
              authorLabel: HOP_AUTHOR_LABEL[hop.author ?? "unknown"],
              trusted: hop.trusted === true,
              at: hop.at,
              text: hop.text ? defaultRedactor.redact(hop.text).text : hop.text,
              fromTranscript: hop.fromTranscript,
              kindLabel: hop.kind ? (HOP_KIND_LABEL[hop.kind] ?? hop.kind) : undefined,
            }));
            const text = quotedChainContextText(hops);
            return text ? { text, source: "daemon", fromTaintedRun: false } : null;
          } catch (error) {
            deps.logger.warn({ event: "inbox_quote_context_failed", err: String(error) }, "quoted chain");
            return null;
          }
        };
        ownerQuoteContextRef = ownerQuoteContext;
        const deliverOwnerWords: DeliverOwnerWords = async ({
          session,
          messageIds,
          how,
          runId,
          spokenTurnText,
          context = null,
          daemonContext,
          verifiedBody,
          earlier = false,
          commandRequest = false,
        }) => {
          const selfJid = deps.host.selfJid();
          if (!selfJid || messageIds.length === 0) return { ok: false, reason: "no_owner_proof" };
          const all = messageIds.map((id) => ownerMessageById(agentStore, store, selfJid, id));
          if (all.some((m) => !m?.fromMe || m.forwarded)) return { ok: false, reason: "no_owner_proof" };
          // An image without a caption joined to the turn does not become text in the box (a note is text only); the
          // body is that of the messages with text or voice, and the model's context may describe the image.
          const withWords = all.filter(
            (m) => !!m?.text?.trim() || m?.kind === "voice" || m?.kind === "audio",
          );
          const messages = withWords.length > 0 ? withWords : all;
          const carriedIds = messages.map((m) => (m as NonNullable<typeof m>).id);
          const typed = messages.every((m) => !!m?.text?.trim());
          const spoken = (spokenTurnText ?? "").trim();
          // Owner audio counts through the turn's transcript (made by the daemon, never model text).
          const voiceOnly = messages.every(
            (m) => !!m?.text?.trim() || m?.kind === "voice" || m?.kind === "audio",
          );
          const verified = (verifiedBody ?? "").trim();
          if (verified === "" && !typed && !(voiceOnly && spoken !== ""))
            return { ok: false, reason: "no_owner_proof" };
          const body =
            verified !== ""
              ? verified
              : typed
                ? messages.map((m) => (m?.text ?? "").trim()).join("\n\n")
                : spoken;
          const proof = buildOwnerOriginProof({
            chatIsOwnerSelfChat: true,
            fromOwnerAccount: true,
            runTainted: false,
            sourceMessageId: carriedIds[0] as string,
            bodyIsOwnerVerbatim: true,
          });
          if (!proof) return { ok: false, reason: "no_owner_proof" };
          const sessionId = session.id.toLowerCase();
          // The same owner message is already in this session's box: nothing is sent again, not even the confirmation.
          const dedupKey = ownerMessagesKey(carriedIds);
          const earlierNote = relayDedup.find(sessionId, dedupKey);
          if (earlierNote)
            return {
              ok: true,
              id: earlierNote.noteId,
              sessionName: session.name.replace(/[<>"]/g, " ").trim(),
              sessionActivity: "unknown",
              deliveryNote: "",
              duplicateOf: earlierNote.at,
            };
          // The daemon attaches the fact it has (the quoted message) or the last notice this session sent the owner,
          // plus the full text of the messages the owner quoted, in the same daemon block.
          const ownerQuote = await ownerQuoteContext(carriedIds);
          const plainAttached = mergeDaemonContexts(
            // The command or skill marker comes first so the hook recognizes it.
            commandRequest ? commandRequestContext() : null,
            mergeDaemonContexts(
              pendingAssistantQuestionContext(runId),
              mergeDaemonContexts(ownerQuote, daemonContext ?? latestNoticeContext(sessionId)),
            ),
          );
          // Owner images in the request become private copies and the path goes in the daemon block.
          const images = all.filter((m): m is NonNullable<typeof m> => m?.kind === "image");
          const saved: SavedAttachment[] = [];
          for (const image of images) {
            try {
              const media = await deps.host.downloadMedia({ chat: selfJid, messageId: image.id });
              const copy = saveOwnerImage({
                home,
                sessionId,
                messageId: image.id,
                sourcePath: media.path,
                mime: media.mimetype ?? image.media?.mimetype ?? null,
                now: deps.clock.now(),
              });
              if (copy) saved.push(copy);
            } catch (error) {
              deps.logger.warn(
                { event: "inbox_attachment_failed", session: sessionId.slice(0, 8), err: String(error) },
                "owner image attachment",
              );
            }
          }
          const attached: RelayContext | null =
            saved.length > 0
              ? {
                  text: attachmentsContextText(saved, plainAttached?.text ?? null),
                  source: "daemon",
                  fromTaintedRun: false,
                }
              : plainAttached;
          const written = writer.write({
            sessionId,
            origin: "owner_chat",
            body,
            ownerOrigin: proof,
            contexts: [context, attached],
          });
          if (!written.ok) return written;
          relayDedup.remember(sessionId, dedupKey, written.id);
          const activity = await readSessionActivity(claudeSessionsDir, sessionId);
          const shown = session.name.replace(/[<>"]/g, " ").trim();
          const hookOk = hookInstalledFor(sessionId);
          const wake = await boxWake(sessionId, written.id, activity, hookOk);
          const readWatch =
            watchReadRef?.({ noteId: written.id, sessionId, sessionName: shown, activity, wake, hookOk }) ??
            "";
          const deliveryNote = [
            inboxDeliveryNote({
              sessionName: shown,
              activity,
              hookOk,
              wake,
              contexts: written.contexts,
              quoted: ownerQuote !== null,
            }),
            readWatch,
          ]
            .filter((part) => part !== "")
            .join(" ");
          ctx.conversation.addTarget(runId, session, runId ? "inbox" : "relayed", how);
          ctx.conversation.noteDelivery({ id: written.id, runId, kind: "inbox", session, state: "pending" });
          ctx.conversation.recordAction(
            runId,
            `left the owner's own ${earlier ? "earlier message" : "message"}, as written, in the box of the session "${shown}" (${activity})${context ? ", with an assistant-written context block" : ""}${attached ? ", with the daemon-attached context" : ""}`,
          );
          return { ok: true, id: written.id, sessionName: shown, sessionActivity: activity, deliveryNote };
        };
        deliverOwnerWordsRef = deliverOwnerWords;

        // ---- Rejected notes are never silent; resend and waiting boxes -----------------------------------------
        const ttlHours = clampTtlHours(config.inbox.messageTtlHours);
        const nameOf = (sessionId: string): string =>
          sessionNames.get(sessionId.toLowerCase()) ?? unnamedSessionName(sessionId);
        const refreshCatalog = async (): Promise<void> => {
          try {
            await visibleSessions();
          } catch {
            // no catalog: provisional names and hook "not confirmed"
          }
        };
        // The work request from a Teams watch goes to the box of the work session the owner chose, through the same
        // signed writer, the same doorbell and the same delivery sentence as the owner's notes.
        watchForwardRef = createWatchForwardDelivery({
          writer,
          job: (jobId) => {
            const job = watchParts?.service.store.getJob(jobId) ?? null;
            return job ? { state: job.state, workSession: job.context.workSession ?? null } : null;
          },
          session: async (sessionId) => {
            await refreshCatalog();
            const found = await ctx.conversation.resolve(sessionId);
            return found.status === "found" ? { id: found.id, name: found.name } : null;
          },
          activity: (sessionId) => readSessionActivity(claudeSessionsDir, sessionId),
          hookOk: (sessionId) => hookInstalledFor(sessionId),
          wake: boxWake,
        });
        cleanups.push(() => {
          watchForwardRef = null;
        });
        const resendRefusalText = (reason: string): string =>
          ({
            not_found: t("daemon.assistantParts.resend.notFound"),
            ambiguous: t("daemon.assistantParts.resend.ambiguous"),
            not_verifiable: t("daemon.assistantParts.resend.notVerifiable"),
            already_resent: t("daemon.assistantParts.resend.alreadyResent"),
            rate_limited: t("daemon.assistantParts.resend.rateLimited"),
          })[reason] ?? t("daemon.assistantParts.resend.couldNotResend", { reason });
        /** Resends and rings the doorbell if the session is idle; returns the delivery sentence. */
        const resendNote = async (
          note: RejectedNote,
          proof: unknown,
        ): Promise<
          | { ok: true; out: Extract<ResendResult, { ok: true }>; name: string; deliveryNote: string }
          | { ok: false; reason: string }
        > => {
          const out = resendRejected({
            root: inboxRoot,
            writer,
            note,
            ownerOrigin: proof,
            now: deps.clock.now(),
          });
          if (!out.ok) return out;
          await refreshCatalog();
          const name = nameOf(out.sessionId).replace(/[<>"]/g, " ").trim();
          const activity = await readSessionActivity(claudeSessionsDir, out.sessionId);
          const hookOk = hookInstalledFor(out.sessionId);
          const wake = await boxWake(out.sessionId, out.id, activity, hookOk);
          deps.logger.info(
            {
              event: "inbox_resend",
              session: out.sessionId.slice(0, 8),
              original: out.original.id,
              envelope: out.id,
            },
            "rejected note resent",
          );
          return {
            ok: true,
            out,
            name,
            deliveryNote: inboxDeliveryNote({ sessionName: name, activity, hookOk, wake }),
          };
        };
        const resendCards = new ResendCards(() => deps.clock.now());
        resendCardsRef = resendCards;
        // Notice card: the owner's digit in their own chat is the proof of origin (no model, no run).
        resendByKeyRef = async (key, messageId) => {
          const note = (await scanRejected(inboxRoot, inboxKey)).find((n) => n.key === key);
          if (!note) return resendRefusalText("not_found");
          if (!note.envelope) return resendRefusalText("not_verifiable");
          const proof = buildOwnerOriginProof({
            chatIsOwnerSelfChat: true,
            fromOwnerAccount: true,
            runTainted: false,
            sourceMessageId: messageId,
            bodyIsOwnerVerbatim: note.envelope.origin === "owner_chat",
          });
          const done = await resendNote(note, proof);
          if (!done.ok) return resendRefusalText(done.reason);
          return t("daemon.assistantParts.resend.resent", {
            when: whenText(done.out.original.createdAt),
            note: done.deliveryNote,
          });
        };
        const noticeTracker = new RejectedNoticeTracker({
          statePath: join(deps.stateDir, "inbox-rejected-seen.json"),
          now: () => deps.clock.now(),
        });
        const notifyRejected = async (): Promise<void> => {
          const fresh = noticeTracker.take(await scanRejected(inboxRoot, inboxKey));
          if (fresh.length === 0) return;
          await refreshCatalog();
          const shown = fresh.slice(0, REJECTED_NOTICE_MAX_ITEMS);
          let option = 0;
          const items: NoticeItem[] = shown.map((note) => ({
            note,
            sessionName: nameOf(note.envelope?.sessionId ?? note.folder),
            option: note.envelope && !note.resent ? ++option : null,
          }));
          resendCards.open(
            items
              .filter((i) => i.option !== null)
              .map((i) => ({ key: i.note.key, id: i.note.id, sessionName: i.sessionName })),
          );
          deps.logger.info(
            { event: "inbox_rejected_notice", count: fresh.length, reasons: fresh.map((n) => n.reason) },
            "rejected notes announced",
          );
          try {
            await hostSend(rejectedNoticeText(items, ttlHours, fresh.length - shown.length));
          } catch (error) {
            noticeTracker.forget(fresh.map((n) => n.key));
            throw error;
          }
        };
        // Waiting note + reopened session: one doorbell per note, capped per hour.
        const ringWaiting = async (): Promise<void> => {
          if (!config.inbox.wakeSessions) return;
          // A box with a note for an assistant-created session that has already stopped (its earlier run ended): resume it.
          for (const box of await waitingBoxes(inboxRoot, deps.clock.now(), ttlHours * HOUR_MS)) {
            if (!sessions.isCreatedByAssistant(box.sessionId) || !hookInstalledFor(box.sessionId)) continue;
            if (ringTracker.anyRung([`resume:${box.newestId}`]) || !ringTracker.sweepAllowed()) continue;
            if ((await readSessionActivity(claudeSessionsDir, box.sessionId)) !== "closed") continue;
            await resumeForBox(box.sessionId, box.newestId, true);
          }
          // A note stuck in a regular closed session the owner allowed to be opened: open it in VS Code and ring.
          // The list is the live one (it changes without a restart) and the catalog is read first so the hook is
          // looked up in the session's folder.
          let catalogFresh = false;
          for (const box of await waitingBoxes(inboxRoot, deps.clock.now(), ttlHours * HOUR_MS)) {
            if (sessions.isCreatedByAssistant(box.sessionId)) continue;
            if (!isOpenListed(openListNow(), box.sessionId)) continue;
            if (!catalogFresh) {
              await refreshCatalog();
              catalogFresh = true;
            }
            if (!hookInstalledFor(box.sessionId)) continue;
            if (ringTracker.anyRung([`open:${box.newestId}`]) || !ringTracker.sweepAllowed()) continue;
            const listedActivity = await readSessionActivity(claudeSessionsDir, box.sessionId);
            if (listedActivity !== "closed" && listedActivity !== "unknown") continue;
            startOpenThenRing(box.sessionId, box.newestId, true);
          }
          const boxes = boxesToRing(
            await waitingBoxes(inboxRoot, deps.clock.now(), ttlHours * HOUR_MS),
            ringTracker,
          );
          if (boxes.length === 0) return;
          await refreshCatalog();
          for (const box of boxes) {
            if (!ringTracker.sweepAllowed()) break;
            // A busy session is rung too (the message between sessions waits in its queue).
            const boxActivity = await readSessionActivity(claudeSessionsDir, box.sessionId);
            if (boxActivity !== "idle" && boxActivity !== "busy") continue;
            const hookOk = hookInstalledFor(box.sessionId);
            if (!hookOk) continue;
            ringTracker.record(box.ids, true);
            const report = await ring(box.sessionId, box.newestId, hookOk);
            deps.logger.info(
              { event: "inbox_waiting_ring", session: box.sessionId.slice(0, 8), outcome: report.outcome },
              "waiting note doorbell",
            );
          }
        };
        inboxUpkeep = { notifyRejected, ringWaiting };
        bindInboxStatus({
          status: async ({ sessionId }) => {
            const resolved = await resolveSessionRef(sessionId);
            if (resolved.status === "ambiguous")
              return { ok: false, reason: "ambiguous_session", candidates: resolved.names };
            if (resolved.status !== "found") return { ok: false, reason: "unknown_session" };
            const id = resolved.id.toLowerCase();
            const listOf = (sub: "pending" | "done"): InboxStatusItem[] => {
              try {
                return readdirSync(sessionDir(inboxRoot, id, sub))
                  .filter((n) => n.endsWith(".json"))
                  .map((n) => ({
                    id: n.slice(14, 22),
                    state: sub,
                    createdAt: isoLocal(Number(n.slice(0, 13))),
                    at: Number(n.slice(0, 13)),
                  }))
                  .sort((a, b) => b.at - a.at)
                  .map(({ at: _at, ...item }) => item);
              } catch {
                return [];
              }
            };
            const rejected = (await scanRejected(inboxRoot, inboxKey))
              .filter((n) => n.folder === id)
              .reverse()
              .map(
                (n): InboxStatusItem => ({
                  id: n.id.slice(0, 8),
                  state: "rejected",
                  createdAt: isoLocal(n.createdAt),
                  reason: n.reason,
                  ...(n.rejectedAt !== null ? { rejectedAt: isoLocal(n.rejectedAt) } : {}),
                  resent: n.resent,
                  resendable: n.envelope !== null && !n.resent,
                }),
              );
            const pending = listOf("pending");
            const done = listOf("done");
            return {
              ok: true,
              sessionName: resolved.name.replace(/[<>"]/g, " ").trim(),
              sessionActivity: await readSessionActivity(claudeSessionsDir, id),
              messageTtlHours: ttlHours,
              counts: { pending: pending.length, done: done.length, rejected: rejected.length },
              items: [...pending.slice(0, 10), ...done.slice(0, 10), ...rejected.slice(0, 10)],
            };
          },
        });
        bindInboxOwner({
          rejected: async () => {
            await refreshCatalog();
            return {
              items: (await scanRejected(inboxRoot, inboxKey)).reverse().map((n) => ({
                id: n.id,
                sessionId: n.envelope?.sessionId ?? n.folder,
                sessionName: nameOf(n.envelope?.sessionId ?? n.folder),
                createdAt: isoLocal(n.createdAt),
                reason: n.reason,
                resent: n.resent,
                resendable: n.envelope !== null && !n.resent,
              })),
            };
          },
          resend: async ({ ref }) => {
            const found = findRejected(await scanRejected(inboxRoot, inboxKey), ref);
            if (found.status !== "found")
              return { ok: false, reason: found.status, message: resendRefusalText(found.status) };
            const { note } = found;
            if (!note.envelope)
              return { ok: false, reason: "not_verifiable", message: resendRefusalText("not_verifiable") };
            if (note.resent)
              return { ok: false, reason: "already_resent", message: resendRefusalText("already_resent") };
            if (!options.humanGate)
              throw new WaError("POLICY_DENIED", "No human confirmation is available to resend a note.");
            await refreshCatalog();
            // Only the owner in the terminal: the human gate asks for the authenticator code (closed to the assistant).
            await options.humanGate.require(
              "inbox.resend",
              { note: note.id.slice(0, 8), session: nameOf(note.envelope.sessionId) },
              "cli",
            );
            const proof = buildOwnerTerminalProof({
              gateApproved: true,
              sourceRef: note.id,
              bodyIsOwnerVerbatim: note.envelope.origin === "owner_chat",
            });
            const done = await resendNote(note, proof);
            if (!done.ok) return { ok: false, reason: done.reason, message: resendRefusalText(done.reason) };
            return {
              ok: true,
              id: done.out.id,
              sessionName: done.name,
              originalCreatedAt: isoLocal(done.out.original.createdAt),
              deliveryNote: done.deliveryNote,
            };
          },
        });
        // The confirmation to the owner comes from the DAEMON, built from the real delivery result (readable session
        // name and whether it woke up), not from model text; when the model chose the target, it says how to correct
        // it in one sentence.
        const confirmedToOwnerBase = async (
          out: {
            ok: true;
            id: string;
            origin: "owner_chat" | "assistant_run";
            sessionName: string;
            sessionActivity: "idle" | "busy" | "closed" | "unknown";
            deliveryNote: string;
            duplicateOf?: number;
          },
          ownerNote: string,
          chosenByModel: boolean,
          modelNote: string | null,
        ): Promise<InboxSendResult> => {
          // Repeated note. The owner already got the confirmation for the first one; nothing is sent again.
          if (out.duplicateOf !== undefined) {
            const { duplicateOf, ...rest } = out;
            deps.logger.info({ event: "inbox_duplicate_refused", noteId: out.id }, "duplicate note refused");
            return {
              ...rest,
              deliveryNote: "",
              ownerNotified: true,
              duplicate: true,
              message: duplicateRelayNote(out.sessionName, formatLocal(duplicateOf, deps.clock.now())),
            };
          }
          const text = [
            out.deliveryNote,
            ownerNote,
            chosenByModel ? t("daemon.assistantParts.correctionHint") : "",
          ]
            .filter((part) => part !== "")
            .join(" ");
          let notified = false;
          try {
            await hostSend(text);
            notified = true;
          } catch (error) {
            deps.logger.warn({ event: "inbox_confirm_failed", err: String(error) }, "inbox confirmation");
          }
          const tell = notified ? OWNER_NOTIFIED_NOTE : OWNER_NOT_NOTIFIED_NOTE;
          return {
            ...out,
            deliveryNote: text,
            ownerNotified: notified,
            message: modelNote ? `${tell} ${modelNote}` : tell,
          };
        };
        bindInboxSend({
          send: async (
            {
              sessionId = "",
              text = "",
              ownerWords = false,
              context: contextText,
              hold = false,
              heldMessage = false,
              ownerMessageIds,
              command = false,
            },
            runId,
          ): Promise<InboxSendResult> => {
            const context = runId ? ctx.pipeline()?.runContext(runId) : null;
            if (!runId || !context) return { ok: false, reason: "unknown_run" };
            if (!isOwnerRunTrigger(context.trigger)) return { ok: false, reason: "not_owner_chat" };
            // The subject of the note, written by the model; in a tainted run it is marked as such.
            const noteContext = modelContext(contextText, context.tainted);
            const ownerIds = agentStore.runs.get(runId)?.inboxIds ?? [];
            // The model did not know the session and will ask the owner in natural language; the daemon keeps the
            // owner's message from this turn to deliver later (`heldMessage: true`), without a numbered card.
            if (hold) {
              if (ownerIds.length === 0) return { ok: false, reason: "no_owner_proof" };
              ctx.conversation.holdOwnerMessage(
                runId,
                [...ownerIds],
                ctx.conversation.turnText(runId),
                noteContext,
              );
              ctx.conversation.recordAction(
                runId,
                "held the owner's message to ask him which session gets it",
              );
              return { ok: true, held: true, message: HELD_NOTE };
            }
            // The owner speaks in terms of a session name: the daemon resolves a name or an id (a clean run cannot
            // list sessions to find the id, because listing taints). An ambiguous name goes back to the MODEL with
            // the names, without a card.
            const resolved = await resolveSessionRef(sessionId);
            if (resolved.status === "ambiguous")
              return {
                ok: false,
                reason: "ambiguous_session",
                message: ambiguousNameMessage(resolved.names),
                candidates: resolved.names.map(cleanName),
              };
            if (resolved.status !== "found")
              return {
                ok: false,
                reason: "unknown_session",
                ...maintenanceOffer("no session matched that name"),
              };
            // The model picks the target in any run; the daemon refuses a session that does not exist, and a session
            // other than the origin of the report the owner quoted (that one takes its place).
            const verdict = await ctx.conversation.authorizeWrite(runId, resolved.id);
            if (!verdict.ok)
              return {
                ok: false,
                reason:
                  verdict.reason === "quote_origin_conflict" ? "quote_origin_conflict" : "unknown_session",
                message: verdict.message,
              };
            const targetId = verdict.session.id;
            const resolvedName = verdict.session.name;
            const redirect = verdict.redirectedFrom
              ? t("daemon.assistantParts.quoteRedirected", {
                  to: cleanName(verdict.session.name),
                  from: cleanName(verdict.redirectedFrom.name),
                })
              : "";
            const confirmedToOwner = (
              out: Parameters<typeof confirmedToOwnerBase>[0],
              ownerNote: string,
              chosen: boolean,
              modelNote: string | null,
            ): Promise<InboxSendResult> =>
              confirmedToOwnerBase(
                out,
                [ownerNote, redirect].filter((part) => part !== "").join(" "),
                chosen && redirect === "",
                [modelNote, redirect].filter((part): part is string => !!part).join(" ") || null,
              );
            const how = verdict.basis === "untracked" ? "unconfirmed" : verdict.basis;
            const chosenByModel = how === "clean_choice" || how === "model_choice";
            // EARLIER owner messages, by id. The daemon checks each one against facts in its own database and
            // delivers the stored text (the stored transcript for voice); no model text goes in, so it also works in
            // a tainted run, like `heldMessage`.
            if (ownerMessageIds !== undefined) {
              const selfJid = deps.host.selfJid();
              if (!selfJid) return { ok: false, reason: "no_owner_proof" };
              const sources = ownerMessageSources(
                agentStore,
                store,
                selfJid,
                deps.clock.now(),
                config.inbox.messageTtlHours,
              );
              // An owner voice note without a transcript is transcribed now (downloaded again if needed) before any
              // refusal; the result is stored and the id becomes valid.
              const voice = ctx.pipeline()?.voice;
              if (voice)
                await fillOwnerVoiceGaps(ownerMessageIds, sources, (id) => voice.ensure(selfJid, id));
              const relay = ownerRelayBody(ownerMessageIds, sources);
              if (!relay.ok)
                return {
                  ok: false,
                  reason: "not_owner_message",
                  message: ownerMessageRefusalText(relay.refusals),
                };
              const delivered = await deliverOwnerWords({
                session: verdict.session,
                messageIds: relay.messages.map((m) => m.id),
                how,
                runId,
                context: noteContext,
                verifiedBody: relay.body,
                earlier: true,
                commandRequest: command,
              });
              if (!delivered.ok && delivered.reason === "context_too_long")
                return { ok: false, reason: "context_too_long" };
              if (!delivered.ok)
                return { ok: false, reason: "run_tainted", message: relayRefusalText(delivered.reason) };
              const first = relay.messages[0] as (typeof relay.messages)[number];
              return confirmedToOwner(
                { ...delivered, origin: "owner_chat" },
                earlierOwnerWordsNote(first.at, deps.clock.now(), relay.messages),
                chosenByModel,
                null,
              );
            }
            // The message the daemon kept while the assistant asked the owner which session to use.
            if (heldMessage) {
              const held = ctx.conversation.takeHeldMessage();
              if (!held) return { ok: false, reason: "no_held_message", message: NO_HELD_MESSAGE };
              const delivered = await deliverOwnerWords({
                session: verdict.session,
                messageIds: held.messageIds,
                how,
                runId,
                spokenTurnText: held.spokenTurnText,
                context: noteContext ?? held.context,
                commandRequest: command,
              });
              if (!delivered.ok)
                return { ok: false, reason: "run_tainted", message: relayRefusalText(delivered.reason) };
              return confirmedToOwner(
                { ...delivered, origin: "owner_chat" },
                ownerWordsNote(),
                chosenByModel,
                null,
              );
            }
            // The run read third-party content, so the MODEL's text does not go into the box. The daemon delivers
            // the owner's literal message from this turn instead, to the chosen target (also when the model chose it).
            // A command or skill request always goes with the owner's literal words, never with model text.
            if (context.tainted || ownerWords || command) {
              const delivered = await deliverOwnerWords({
                session: verdict.session,
                messageIds: [...ownerIds],
                how,
                runId,
                spokenTurnText: ctx.conversation.turnText(runId),
                context: noteContext,
                commandRequest: command,
              });
              if (!delivered.ok && delivered.reason === "context_too_long")
                return { ok: false, reason: "context_too_long" };
              if (!delivered.ok)
                return {
                  ok: false,
                  reason: "run_tainted",
                  message: taintedRefusalMessage(verdict.session.name),
                };
              return confirmedToOwner(
                { ...delivered, origin: "owner_chat" },
                ownerWordsNote(),
                chosenByModel,
                context.tainted ? OWNER_WORDS_ONLY_NOTE : null,
              );
            }
            const selfJid = deps.host.selfJid();
            const sourceId = agentStore.runs.get(runId)?.inboxIds[0] ?? "";
            const source =
              selfJid && sourceId ? ownerMessageById(agentStore, store, selfJid, sourceId) : null;
            // Literal only if the body is the owner's whole message (after normalizing whitespace/quotes); otherwise it is a summary.
            const verbatim = isOwnerVerbatim(source?.text, text);
            const proof = buildOwnerOriginProof({
              chatIsOwnerSelfChat: source !== null,
              fromOwnerAccount: source?.fromMe === true,
              runTainted: context.tainted,
              sourceMessageId: sourceId,
              bodyIsOwnerVerbatim: verbatim,
            });
            if (!proof) return { ok: false, reason: "no_owner_proof" };
            const origin = verbatim ? "owner_chat" : "assistant_run";
            const textKey = bodyKey(text);
            const earlierText = relayDedup.find(targetId, textKey);
            if (earlierText)
              return confirmedToOwner(
                {
                  ok: true,
                  id: earlierText.noteId,
                  origin,
                  sessionName: resolvedName.replace(/[<>"]/g, " ").trim(),
                  sessionActivity: "unknown",
                  deliveryNote: "",
                  duplicateOf: earlierText.at,
                },
                "",
                false,
                null,
              );
            const ownerQuote = await ownerQuoteContext(agentStore.runs.get(runId)?.inboxIds ?? []);
            const result = writer.write({
              sessionId: targetId.toLowerCase(),
              origin,
              body: text,
              ownerOrigin: proof,
              contexts: [
                noteContext,
                // The text of the messages the owner quoted in this turn goes along, read by the daemon.
                mergeDaemonContexts(
                  pendingAssistantQuestionContext(runId),
                  mergeDaemonContexts(ownerQuote, latestNoticeContext(targetId)),
                ),
              ],
            });
            if (!result.ok) return result;
            relayDedup.remember(targetId, textKey, result.id);
            const activity = await readSessionActivity(claudeSessionsDir, targetId);
            const name = resolvedName;
            const shown = name.replace(/[<>"]/g, " ").trim();
            const hookOk = hookInstalledFor(targetId);
            const wake = await boxWake(targetId, result.id, activity, hookOk);
            const readWatch =
              watchReadRef?.({
                noteId: result.id,
                sessionId: targetId.toLowerCase(),
                sessionName: shown,
                activity,
                wake,
                hookOk,
              }) ?? "";
            const deliveryNote = [
              inboxDeliveryNote({
                sessionName: shown,
                activity,
                hookOk,
                wake,
                contexts: result.contexts,
                quoted: ownerQuote !== null,
              }),
              readWatch,
            ]
              .filter((part) => part !== "")
              .join(" ");
            if (verdict.basis !== "untracked")
              ctx.conversation.addTarget(runId, verdict.session, "inbox", verdict.basis);
            ctx.conversation.noteDelivery({
              id: result.id,
              runId,
              kind: "inbox",
              session: { id: targetId, name },
              state: "pending",
            });
            ctx.conversation.recordAction(
              runId,
              `left a note in the box of the session "${shown}" (${activity})`,
            );
            return confirmedToOwner(
              {
                ok: true,
                id: result.id,
                origin,
                sessionName: shown,
                sessionActivity: activity,
                deliveryNote,
              },
              origin === "owner_chat" ? ownerWordsNote() : "",
              chosenByModel,
              null,
            );
          },
        });
        // "Not that one, the other": the daemon moves the SIGNED note (body and model context as they were,
        // with the new session's daemon block); no new model text enters, so this also works in a tainted run.
        bindInboxMove({
          move: async ({ sessionId, noteId }, runId): Promise<InboxMoveResult> => {
            const context = runId ? ctx.pipeline()?.runContext(runId) : null;
            if (!runId || !context) return { ok: false, reason: "unknown_run" };
            if (!isOwnerRunTrigger(context.trigger)) return { ok: false, reason: "not_owner_chat" };
            const resolved = await resolveSessionRef(sessionId);
            if (resolved.status === "ambiguous")
              return {
                ok: false,
                reason: "ambiguous_session",
                message: ambiguousNameMessage(resolved.names),
                candidates: resolved.names.map(cleanName),
              };
            if (resolved.status !== "found") return { ok: false, reason: "unknown_session" };
            // A correction names the right session; the report the owner quoted is what is being corrected.
            const verdict = await ctx.conversation.authorizeWrite(runId, resolved.id, {
              quotePrecedence: false,
            });
            if (!verdict.ok) return { ok: false, reason: "unknown_session", message: verdict.message };
            const wanted = noteId?.trim().toLowerCase() ?? null;
            const note = ctx.conversation.store
              .recentDeliveries(deps.clock.now() - MOVE_WINDOW_MS, 50)
              .find((d) => d.kind === "inbox" && (wanted === null || d.id.toLowerCase().startsWith(wanted)));
            if (!note) return { ok: false, reason: "not_found", message: MOVE_NOT_FOUND };
            const ownerIds = agentStore.runs.get(runId)?.inboxIds ?? [];
            const selfJid = deps.host.selfJid();
            const source =
              selfJid && ownerIds[0] ? ownerMessageById(agentStore, store, selfJid, ownerIds[0]) : null;
            // The proof comes from the owner's CORRECTION MESSAGE (own chat, own account, not forwarded); the moved body is
            // the one in the envelope the daemon already signed, with no model text.
            if (!source?.fromMe || source.forwarded) return { ok: false, reason: "no_owner_proof" };
            const targetId = resolved.id.toLowerCase();
            const moved = moveNote({
              root: inboxRoot,
              key: inboxKey,
              writer,
              fromSessionId: note.sessionId,
              noteId: note.id,
              toSessionId: targetId,
              ownerOriginFor: (origin) =>
                buildOwnerOriginProof({
                  chatIsOwnerSelfChat: true,
                  fromOwnerAccount: true,
                  runTainted: false,
                  sourceMessageId: ownerIds[0] as string,
                  bodyIsOwnerVerbatim: origin === "owner_chat",
                }),
              daemonContext: latestNoticeContext(targetId),
            });
            if (!moved.ok)
              return {
                ok: false,
                reason: moved.reason,
                ...(moved.reason === "same_session" ? { message: MOVE_SAME_SESSION } : {}),
              };
            const fromName = cleanName(nameOf(note.sessionId));
            const shown = cleanName(resolved.name);
            const activity = await readSessionActivity(claudeSessionsDir, targetId);
            const hookOk = hookInstalledFor(targetId);
            const wake = await boxWake(targetId, moved.id, activity, hookOk);
            const base = inboxDeliveryNote({ sessionName: shown, activity, hookOk, wake });
            const text =
              moved.mode === "moved"
                ? t("daemon.assistantParts.move.tookOut", { session: fromName, base })
                : t("daemon.assistantParts.move.alreadyRead", { session: fromName, base });
            ctx.conversation.store.setDeliveryState(note.id, moved.mode === "moved" ? "moved" : "done");
            ctx.conversation.addTarget(
              runId,
              verdict.session,
              "inbox",
              verdict.basis === "untracked" ? "unconfirmed" : verdict.basis,
            );
            ctx.conversation.noteDelivery({
              id: moved.id,
              runId,
              kind: "inbox",
              session: { id: targetId, name: resolved.name },
              state: "pending",
            });
            ctx.conversation.recordAction(
              runId,
              `${moved.mode} the note ${note.id.slice(0, 8)} from the session "${fromName}" to the session "${shown}" (${activity})`,
            );
            let notified = false;
            try {
              await hostSend(text);
              notified = true;
            } catch (error) {
              deps.logger.warn(
                { event: "inbox_confirm_failed", err: String(error) },
                "inbox move confirmation",
              );
            }
            return {
              ok: true,
              id: moved.id,
              mode: moved.mode,
              fromSessionName: fromName,
              sessionName: shown,
              deliveryNote: text,
              ownerNotified: notified,
              message: notified ? OWNER_NOTIFIED_NOTE : OWNER_NOT_NOTIFIED_NOTE,
            };
          },
        });
      } else {
        inboxWriter = null;
        ringInbox = null;
        inboxUpkeep = null;
        resendCardsRef = null;
        resendByKeyRef = null;
        openAddCardsRef = null;
        ownerQuoteContextRef = null;
        openAddByCardRef = null;
        bindInboxSend(null);
        bindInboxMove(null);
        bindInboxStatus(null);
        bindInboxOwner(null);
      }

      // Restart over WhatsApp: off by default; needs the authenticator code and the `daemon-restart` preflight.
      const restart = config.restart.enabled ? buildRestartService() : null;
      restartForSuperseded = restart;
      bindTotpStatus({
        status: () => {
          const s = totpGate.status();
          return {
            enrolled: s.enrolled,
            locked: s.lockedUntil !== null,
            lastAcceptedAt: s.lastOkAt,
            wrongInARow: s.failedCount,
          };
        },
      });
      bindDaemonRestart(
        restart
          ? {
              request: async (runId) => {
                const context = runId ? ctx.pipeline()?.runContext(runId) : null;
                // Only a clean run from the owner's chat becomes the "requester" that the in-flight runs check ignores;
                // a tainted run or one from another chat must not clear that record before being refused.
                const ownerRun = context?.trigger === "phone" || context?.trigger === "web_owner";
                if (context && !context.tainted && ownerRun) requesterRunId = runId;
                return restart.request({
                  runTainted: context?.tainted ?? true,
                  ownerSelfChat: ownerRun,
                });
              },
            }
          : null,
      );
      options.gateCode?.bind({ gate: totpGate, sendToOwner: hostSend });
      cleanups.push(() => options.gateCode?.bind(null));
      // What happens to the outcome of a code, whether it was typed on WhatsApp or in the panel chat.
      const onCodeOutcome = (event: CodeIntakeEvent): void => {
        if (options.gateCode?.owns(event.requestId)) {
          void options.gateCode.onCodeResult(event).catch(() => {
            deps.logger.warn({ event: "gate_code_result_failed" }, "could not handle the gate code result");
          });
          return;
        }
        if (event.requestId?.startsWith(DAEMON_RESTART_REQUEST_PREFIX)) {
          void restart?.handleIntake(event).catch(() => {
            deps.logger.warn({ event: "restart_intake_failed" }, "could not handle the restart code");
          });
          return;
        }
        void chatGrant.onCodeResult(event).catch(() => {
          deps.logger.warn({ event: "totp_result_failed" }, "could not handle the code result");
        });
      };
      webGateSource = {
        gate: totpGate,
        maxAttempts: MAX_FAILED_ATTEMPTS,
        dispatch: onCodeOutcome,
        reasonOf: (requestId) =>
          requestId.startsWith(GATE_REQUEST_PREFIX)
            ? WebGateReason.SettingsChange
            : requestId.startsWith(DAEMON_RESTART_REQUEST_PREFIX)
              ? WebGateReason.DaemonRestart
              : WebGateReason.Grant,
      };
      cleanups.push(() => {
        webGateSource = null;
      });
      const screen = new TotpSecretScreen({
        gate: totpGate,
        clock: () => deps.clock.now(),
        onResult: onCodeOutcome,
      });
      // Owner channel: its screen comes BEFORE the vault's and the gate's. While a channel request is
      // open, the vault treats it as a pending gate request (it only claims what carries its own code).
      const ownerChannel = options.ownerChannel;
      const vaultBridge = options.vaultBridge;
      vaultBridge?.bind({
        sendToOwner: hostSend,
        gateRequestPending: (now) =>
          totpGate.pendingRequest(now) != null || (ownerChannel?.broker.hasOpen(now) ?? false),
      });
      cleanups.push(() => vaultBridge?.bind(null));
      ownerChannel?.bind({
        sendToOwner: hostSend,
        gateRequestPending: (now) => totpGate.pendingRequest(now) != null,
        vaultOpenCodes: (now) =>
          vaultBridge ? [...vaultBridge.openCodes(now), ...vaultBridge.openSiteCodes(now)] : [],
        vaultRecentCodes: (now) =>
          vaultBridge ? [...vaultBridge.recentCodes(now), ...vaultBridge.recentSiteCodes(now)] : [],
      });
      cleanups.push(() => ownerChannel?.bind(null));
      // Credential vault: its screen comes BEFORE the gate's and only claims what carries the code of
      // a vault request (or the 6 digits when no gate request is pending).
      wa.setSecretScreen(
        ownerChannel || vaultBridge
          ? chainSecretScreens([
              ...(ownerChannel
                ? [new OwnerChannelSecretScreen({ port: ownerChannel.broker, clock: () => deps.clock.now() })]
                : []),
              ...(vaultBridge
                ? [new VaultSecretScreen({ port: vaultBridge, clock: () => deps.clock.now() })]
                : []),
              screen,
            ])
          : screen,
      );
      // A code request left in the database by a previous start has nowhere to be accepted anymore.
      chatGrant.cancelStalePending();
      restart?.cancelPending();
      // Everything that waits for the owner and expires is also told to the panel as an urgent notification (see
      // `panel/owner-request-mirror.ts`), and the hub resolves each one to its full context and to the owner's decision
      // (see `panel/owner-request-hub.ts`). Both read the owners' own lists; the hub decides only through their own gates.
      // A code request that the panel chat shows as a card is notified by the chat itself: the same moment and the
      // same rule the chat uses to show it (a chat turn is running), so the two never notify the same request.
      const shownInChat = new Set<string>();
      const stopObservingGate = totpGate.observe((event) => {
        if (event.phase === "opened") {
          if (ctx.pipeline()?.webQueue().running != null) shownInChat.add(event.id);
        } else shownInChat.delete(event.id);
      });
      let ownerRequests: OwnerRequestMirror | null = null;
      const hub = new OwnerRequestHub({
        now: () => deps.clock.now(),
        list: (now) =>
          ownerRequestViews(
            {
              approvals: () => approvals?.openRequests() ?? [],
              groupSends: () => groupCardsRef?.openRequests() ?? [],
              code: () => totpGate.pendingRequest(now) ?? null,
              codeShownInChat: (id) => shownInChat.has(id),
              ownerChannel: (at) => ownerChannel?.broker.openRequests(at) ?? [],
              vault: (at) => vaultBridge?.openRequests(at) ?? [],
              questions: (at) =>
                (notifyStoreRef?.openQuestions(at - notifyIngestTtlMs) ?? []).map((q) => ({
                  id: q.id,
                  sessionName: q.sessionName,
                  expiresAt: q.receivedAt + notifyIngestTtlMs,
                })),
              watch: () => watchParts?.pendingCard() ?? null,
              teamsReplies: () => watchParts?.teamsReplies?.openRequests() ?? [],
              unlockConfirm: () => chatGrantRef?.pendingConfirmCard() ?? null,
              resend: () => resendCardsRef?.card() ?? null,
              lateMessages: () => lateCards.card(),
              openAdd: () => openAddCardsRef?.card() ?? null,
              scheduleUndo: () => groupParts?.undoCards.openRequests() ?? [],
            },
            now,
          ),
        approvals: approvalsPort(() => approvals),
        groupSends: groupSendsPort(() => groupCardsRef),
        code: codePort(() => webGateSource),
        questions: {
          get: (id) => {
            const row = notifyStoreRef?.get(id);
            return row ? { sessionName: row.sessionName, text: row.text } : null;
          },
        },
        keysOfRun: (runId) => ctx.pipeline()?.ownerRequestKeysOfRun(runId) ?? [],
        notifyOwner: (text) => {
          void hostSend(text).catch(() => {
            deps.logger.warn({ event: "owner_request_notice_failed" }, "could not tell the owner");
          });
        },
        refresh: () => void ownerRequests?.refresh(),
        audit: (entry) =>
          appendAuditBestEffort(store, deps.logger, {
            at: deps.clock.now(),
            action: entry.action,
            chatJid: null,
            actor: entry.actor,
            outcome: entry.outcome,
            detail: entry.detail,
          }),
      });
      bindOwnerRequestHub(hub);
      ownerRequestHubRef = hub;
      cleanups.push(() => {
        bindOwnerRequestHub(null);
        ownerRequestHubRef = null;
        stopObservingGate();
      });
      if (options.ownerRequestSink) {
        ownerRequests = new OwnerRequestMirror({
          list: (now) => hub.list(now),
          sink: options.ownerRequestSink,
          now: () => deps.clock.now(),
          logger: deps.logger,
        });
        ownerRequests.start();
        cleanups.push(() => ownerRequests?.stop());
      }
      cancelHook = () => {
        options.gateCode?.cancelAll();
        options.vaultBridge?.cancelAll();
        options.ownerChannel?.broker.cancelAll();
        chatGrant.cancelPending();
        restart?.cancelPending();
        for (const row of delegationLog.listByStates(["queued", "awaiting_handoff", "started"])) {
          void sessions.delegations.cancel(row.id).catch(() => undefined);
        }
      };

      // Boot reconciliation and periodic resend of results that did not reach the owner.
      void sessions.delegations
        .reconcile()
        .catch((error) => deps.logger.warn({ err: String(error) }, "delegation reconcile failed"));
      // Problem journal: summary tool wired, and retention runs at start and once a day.
      const diary = diaryFor(agentStore.db);
      bindDiary({ store: diary, now: () => deps.clock.now() });
      let lastPrune = 0;
      const pruneDiaryDaily = (): void => {
        const now = deps.clock.now();
        if (now - lastPrune < 24 * 3_600_000) return;
        lastPrune = now;
        try {
          pruneDiary(diary, { now });
        } catch {
          // Retention is best effort.
        }
      };
      // Inbox spool: expired notes go to `rejected/` with the reason; old delivered and rejected ones are deleted.
      // Then the detailed notice for each rejected note (once, grouped, with the resend card) and the bell
      // for boxes with a note waiting in a session that reopened idle.
      let lastSpoolSweep = 0;
      let upkeepRunning = false;
      // The whole sweep is asynchronous and never overlaps itself: a slow disk makes it longer, not the loop busier.
      const sweepInboxSpool = (): void => {
        const root = inboxSweepRoot;
        if (!root) return;
        const now = deps.clock.now();
        if (now - lastSpoolSweep < Math.min(60_000, options.retryNotRelayedMs ?? 60_000)) return;
        if (upkeepRunning) return;
        lastSpoolSweep = now;
        upkeepRunning = true;
        void (async () => {
          try {
            await sweepSpool(root, {
              now,
              ttlMs: clampTtlHours(config.inbox.messageTtlHours) * HOUR_MS,
              retentionMs: config.inbox.retentionDays * 24 * 3_600_000,
            });
          } catch {
            // Maintenance is best effort.
          }
          const upkeep = inboxUpkeep;
          if (!upkeep) {
            upkeepRunning = false;
            return;
          }
          try {
            await upkeep.notifyRejected();
          } catch (error) {
            deps.logger.warn(
              { event: "inbox_rejected_notice_failed", err: String(error) },
              "rejected notice",
            );
          }
          try {
            await upkeep.ringWaiting();
          } catch (error) {
            deps.logger.warn({ event: "inbox_waiting_ring_failed", err: String(error) }, "waiting ring");
          } finally {
            upkeepRunning = false;
          }
        })();
      };
      pruneDiaryDaily();
      sweepInboxSpool();
      // Human gate refusals (for example a reloaded config the owner did not confirm) go into the journal.
      const stopGateDenials = onGateDenial((denial) => {
        try {
          diary.record({ kind: "access_denied", toolName: denial.action, at: denial.at });
        } catch {
          // The journal never brings the daemon down.
        }
      });
      const retryTimer = setInterval(() => {
        void sessions.delegations.retryNotRelayed().catch(() => undefined);
        void sweepUnlocksTimer();
        pruneDiaryDaily();
        sweepInboxSpool();
      }, options.retryNotRelayedMs ?? 60_000);
      retryTimer.unref();
      const sweepUnlocksTimer = async (): Promise<void> => {
        try {
          unlocks.sweepExpired(deps.clock.now());
        } catch {
          // Best effort.
        }
      };
      cleanups.push(() => {
        clearInterval(retryTimer);
        chatGrantRef = null;
        daemonStateOf = () => null;
        stopGateDenials();
        bindSessions(null);
        bindCursorSessions(null);
        bindClaudeContinuity(null);
        bindEditorQuit(null);
        bindNotify(null);
        bindLocalNotify(null);
        bindUnlockChat(null);
        bindUnlockOwner(null);
        bindDiary(null);
        bindDaemonRestart(null);
        bindTotpStatus(null);
        bindInboxSend(null);
        bindInboxMove(null);
        bindAliasTool(null);
        wa.setSecretScreen(null);
        sessions.stop();
      });

      // `wa_read_message`. The Mac tools are looked up once, by absolute path (the launchd PATH
      // may not include Homebrew); a missing one becomes an honest warning in the result.
      let readerTools: Promise<MessageReaderPorts["tools"]> | null = null;
      const toolsOf = (): Promise<MessageReaderPorts["tools"]> => {
        readerTools ??= (async () => {
          const extra = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];
          const [sips, pdftotext, textutil, ffmpeg] = await Promise.all(
            ["sips", "pdftotext", "textutil", "ffmpeg"].map((name) => findExecutable(name, parentEnv, extra)),
          );
          return {
            sips: sips ?? null,
            pdftotext: pdftotext ?? null,
            textutil: textutil ?? null,
            ffmpeg: ffmpeg ?? null,
          };
        })();
        return readerTools;
      };
      bindMessageReader({
        forRun: (runId) => ({
          read: async (input, signal) => {
            const pipeline = ctx.pipeline();
            if (!pipeline) throw new WaError("UNSUPPORTED", "The assistant is not running.");
            const audio = audioRef;
            const reader = new MessageReader({
              selfJid: () => deps.host.selfJid(),
              message: async (chat, messageId) => {
                const found = await wa.getMessageContext({ chat, messageId, before: 0, after: 0 });
                return found.find((m) => m.id === messageId) ?? null;
              },
              download: async (chatJid, messageId) => {
                const got = await wa.downloadMedia({ chat: chatJid, messageId });
                return { path: got.path, mimetype: got.mimetype };
              },
              inboxRow: (chatJid, messageId) => agentStore.inbox.get(chatJid, messageId),
              sentByDaemon: (chatJid, messageId) => agentStore.ledger.has(chatJid, messageId),
              voice: pipeline.voice,
              ...(audio
                ? {
                    transcribeMessage: (message: Message, s: AbortSignal) =>
                      audio.transcribeMessage(message, s),
                    transcribeFile: (path: string, s: AbortSignal) => audio.transcribeFile(path, s),
                  }
                : {}),
              tools: await toolsOf(),
              ...(pipeline.contentJudge()
                ? { judge: pipeline.contentJudge() as NonNullable<ReturnType<typeof pipeline.contentJudge>> }
                : {}),
              chatFile: (id) => {
                const ref = chatFilesRef?.lookup(id) ?? null;
                const path = chatFilesRef?.pathOf(id) ?? null;
                if (!ref || path === null || !ref.available) return null;
                if (ref.origin === "whatsapp") return null;
                if (ref.kind !== "image" && ref.kind !== "document" && ref.kind !== "audio") return null;
                return {
                  path,
                  name: ref.name,
                  mime: ref.mime,
                  kind: ref.kind,
                  origin: ref.origin,
                  ...(ref.recorded === true ? { recorded: true } : {}),
                };
              },
              codeRequestPending: () => pipeline.codeRequestPending(),
              markTainted: () => pipeline.markRunTainted(runId),
              logger: { warn: (obj, msg) => logger.warn(obj, msg) },
            });
            return reader.read(input, signal);
          },
        }),
      });
      cleanups.push(() => bindMessageReader(null));

      // Deleting one of the owner's own messages in his own chat (T2): the chat is fixed, the message must be his and
      // not one the daemon sent, and it goes away on his side only.
      const ownerDeleter = new OwnerMessageDeleter({
        selfJid: () => deps.host.selfJid(),
        message: (chatJid, messageId) => store.getMessage(chatJid, messageId),
        sentByDaemon: (chatJid, messageId) => agentStore.ledger.has(chatJid, messageId),
        recent: (chatJid, opts) =>
          store.queryMessages({
            chatJid,
            fromMe: true,
            ...(opts.kind ? { kind: opts.kind } : {}),
            limit: opts.limit,
            order: "desc",
          }),
        remove: (messageId) => wa.deleteOwnSelfMessage(messageId),
        timeZone: () => config.timezone,
      });
      bindOwnerMessageDeleter(ownerDeleter);
      ownerDeleteCardOf = (toolName, input) => {
        if (!/wa_delete_owner_message$/.test(toolName)) return null;
        const id =
          typeof (input as { messageId?: unknown } | null)?.messageId === "string"
            ? (input as { messageId: string }).messageId
            : "";
        const facts = ownerDeleter.describe(id);
        return facts ? { mode: null, bypass: false, ownerDelete: facts } : null;
      };
      cleanups.push(() => {
        bindOwnerMessageDeleter(null);
        ownerDeleteCardOf = null;
      });

      // Watches: they only read and only write to the owner, in the own chat.
      const watch = createWatchParts({
        db: agentStore.db,
        clock: deps.clock,
        host: deps.host,
        pipeline: () => ctx.pipeline(),
        ownerTurnText: (runId) => ctx.conversation.turnText(runId),
        sendSelf: async (text) => {
          await hostSend(text);
        },
        sessions: {
          read: (q) => module.read(q),
          resolve: (query) => ctx.conversation.resolve(query),
          nameOf: (id) => sessionNames.get(id.toLowerCase()) ?? null,
        },
        transcribe: () => {
          const audio = audioRef;
          return audio ? (message, signal) => audio.transcribeMessage(message, signal) : null;
        },
        scope: { roots: config.sessions.roots, denyPatterns: config.sessions.denyPatterns, home },
        audioLanguage: config.audio.language ?? null,
        teams: { command: config.watch.teamsCommand },
        // The Teams reply card goes out with a pre-assigned id and checks the daemon's last output.
        cards: {
          sender: deps.host,
          lastSelfOutputBefore: (owner) => {
            const self = deps.host.selfJid();
            if (!self) return null;
            return lastDaemonOutputBefore(store, (id) => agentStore.ledger.has(self, id), self, owner);
          },
        },
        forwardToSession: () => watchForwardRef,
        logger: deps.logger,
      });
      watchParts = watch;
      cleanups.push(() => {
        void watch.stop();
        watchParts = null;
      });

      // Group assistant: answers right away, in a configured group, with a restricted profile.
      const group = createGroupAssistantParts({
        db: agentStore.db,
        clock: deps.clock,
        host: deps.host,
        ledger: agentStore.ledger,
        pipeline: () => ctx.pipeline(),
        audio: () => audioRef,
        mediaDir: join(deps.stateDir, "outbox"),
        ffmpeg: () => findExecutable("ffmpeg", parentEnv, ["/opt/homebrew/bin", "/usr/local/bin"]),
        groups: () => config.groups,
        ...(options.humanGate && "requireBrowserSession" in options.humanGate
          ? { humanGate: options.humanGate as ConfigHumanGate }
          : {}),
        sendSelf: async (text) => {
          await hostSend(text);
        },
        audit: (entry) => {
          appendAuditBestEffort(store, logger, {
            at: deps.clock.now(),
            action: entry.action,
            chatJid: entry.chatJid,
            actor: "assistant",
            outcome: entry.outcome,
            detail: entry.detail,
          });
        },
        home,
        stateDir: deps.stateDir,
        parentEnv,
        logger: deps.logger,
      });
      groupParts = group;
      bindGroupAssistant(group);
      cleanups.push(() => {
        group?.stop();
        groupParts = null;
        bindGroupAssistant(null);
      });

      // Audio replies (`wa_speak`). The pipeline starts asynchronously (finds ffmpeg, checks the venv); until
      // then, and with `assistant.tts.enabled: false`, the route answers `unavailable` with the reason. The spoken text goes
      // through the same sanitizing and secret redaction as replies (a key is never read aloud).
      const ttsConfig = ttsConfigOf(config);
      let ttsCycleOpen = true;
      cleanups.push(() => {
        ttsCycleOpen = false;
        bindTts(null);
      });
      if (!ttsConfig.enabled) {
        bindTts({ off: "assistant.tts.enabled is false" });
      } else {
        bindTts({ off: "the speech engine is starting" });
        const ttsReader = createSelfMessageTextReader({
          selfJid: () => deps.host.selfJid(),
          message: (chatJid, id) => store.getMessage(chatJid, id),
          outbound: agentStore.outbound,
          voiceText: (chatJid, id) => agentStore.voiceTranscripts.get(chatJid, id)?.usedText ?? null,
        });
        void (async () => {
          try {
            const tmpRoot = join(deps.stateDir, TTS_TMP_DIRNAME);
            mkdirSync(tmpRoot, { recursive: true, mode: 0o700 });
            chmodSync(tmpRoot, 0o700);
            const swept = await sweepTtsTmp(tmpRoot);
            if (swept > 0)
              logger.info({ event: "tts_tmp_swept", removed: swept }, "removed leftover voice files");
            // The launchd PATH may not include Homebrew: ffmpeg is passed by absolute path, as in the transcriber.
            const ffmpeg = await findExecutable("ffmpeg", parentEnv, ["/opt/homebrew/bin", "/usr/local/bin"]);
            const pipeline = await createTtsPipeline(ttsConfig, {
              home,
              tmpRoot,
              ...(ffmpeg ? { ffmpegCommand: ffmpeg } : {}),
              redact: (text) => defaultRedactor.redact(sanitizeOutboundText(text)).text,
              onFallback: (notice) =>
                logger.warn(notice, "speech engine failed; voice reply made with the say fallback"),
            });
            if (!ttsCycleOpen) return;
            bindTts({
              pipeline,
              reader: ttsReader,
              sendVoice: (input) => {
                if (!deps.host.sendSelfVoice)
                  throw new WaError("UNSUPPORTED", "Voice notes to the own chat are not available.");
                return deps.host.sendSelfVoice(input);
              },
              notice: async (text) => {
                await hostSend(text);
              },
              voices: ttsVoiceChoices(ttsConfig, home),
              maxChars: ttsConfig.maxChars,
              dryRunDir: join(deps.stateDir, "tts-dry-run"),
              logger: {
                info: (obj, msg) => logger.info(obj, msg),
                warn: (obj, msg) => logger.warn(obj, msg),
              },
              now: () => deps.clock.now(),
            });
            logger.info({ event: "tts_ready", engine: pipeline.engine }, "voice replies ready");
          } catch (error) {
            logger.warn(
              { event: "tts_start_failed", err: error instanceof Error ? error.message : String(error) },
              "voice replies could not start",
            );
            if (ttsCycleOpen) bindTts({ off: "the speech engine could not start (see wa doctor)" });
          }
        })();
      }

      // Audio: ffmpeg + transcribe-cli; only enabled if both exist (otherwise voice falls back to the default notice).
      cleanups.push(() => bindAudioPipeline(null));
      return () => {
        for (const undo of cleanups.reverse()) {
          try {
            undo();
          } catch (error) {
            logger.warn(
              { err: error instanceof Error ? error.message : String(error) },
              "assistant module teardown failed",
            );
          }
        }
        cleanups = [];
        registry = null;
        runner = null;
        approvals = null;
        pipelineOf = null;
      };
    },

    createRunObserver: () => {
      const live = registry as RunRegistry;
      return {
        begin: (runId) => live.begin(runId),
        event: (runId, event) => live.event(runId, event),
        end: (runId) => live.end(runId),
      };
    },

    createRunner: (ctx) => lazyRunner(() => runnerOf(ctx)),

    createReplySender: (ctx): ReplySenderHandle => {
      const handle = createReplySender({
        sender: ctx.deps.host,
        ledger: ctx.store.ledger,
        clock: ctx.deps.clock,
        prefix: ctx.config.replyPrefix,
        maxPartChars: ctx.config.reply.maxPartChars,
        maxParts: ctx.config.reply.maxParts,
        repliesPerMinute: ctx.config.limits.repliesPerMinute,
      });
      const unsubscribe = driver.onEvent((event) => {
        if (event.type === "connection" && event.state === "connected") void handle.notifyConnected();
      });
      cleanups.push(() => {
        unsubscribe();
        handle.dispose();
      });
      return handle;
    },

    webGate: () => webGateSource,

    // The panel chat: composed here because only the daemon sees both the agent and the `web-channel` module.
    createChatFiles: (ctx) => {
      const files = new ChatFileStore({
        root: join(stateDir, "files"),
        stores: ctx.stores,
        clock: ctx.clock,
        settings: () => ctx.config(),
        // A WhatsApp media the chat cites is served from the media folder, never copied.
        whatsappMedia: (messageId) => {
          const self = ctx.selfJid();
          const message = self === null ? null : store.getMessage(self, messageId);
          const media = message?.media;
          if (!message || !media?.localPath) return null;
          const kind =
            message.kind === "image" || message.kind === "sticker"
              ? "image"
              : message.kind === "document"
                ? "document"
                : message.kind === "voice" || message.kind === "audio"
                  ? "audio"
                  : null;
          if (kind === null) return null;
          return {
            path: media.localPath,
            name: media.fileName ?? messageId,
            mime: media.mimetype ?? "application/octet-stream",
            size: media.sizeBytes ?? 0,
            kind,
          };
        },
        onQuotaWarning: (usage) => webChannelRef?.service.quotaWarning(usage.percent),
        logger: ctx.logger,
      });
      chatFilesRef = files;
      // After a restore of the database the rows can point at bytes that are not there (the backup keeps the rows and
      // their hashes, not the bytes): mark them unavailable so the history shows them as gone instead of failing.
      // Temporary files a crash left behind (older than a day) go too.
      void files
        .reconcile()
        .then((outcome) => {
          if (outcome.missing > 0)
            ctx.logger.warn({ event: "chat_files_missing", ...outcome }, "chat files missing on disk");
        })
        .then(() => files.sweepTemporary(24 * 60 * 60 * 1000))
        .catch((error) =>
          ctx.logger.warn(
            {
              event: "chat_files_reconcile_failed",
              err: error instanceof Error ? error.message : String(error),
            },
            "could not check the chat files",
          ),
        );
      return files;
    },
    createWebChannel: (ctx) => {
      mkdirSync(outboxDir, { recursive: true, mode: 0o700 });
      const channel = createWebChannel({
        stores: ctx.stores,
        turns: ctx.turns,
        registry: ctx.registry,
        config: ctx.config,
        clock: ctx.clock,
        logger: ctx.logger,
        isTurnTainted: ctx.isTurnTainted,
        files: ctx.files,
        outboxDir,
        ownerRequests: { detail: (key) => ownerRequestHubRef?.detail(key) ?? null },
      });
      webChannelRef = channel;
      return {
        start() {
          channel.start();
          // A view the assistant publishes in a chat turn becomes a card in that turn.
          bindViewPublished((runId, view) =>
            channel.service.viewPublished(runId, { viewId: view.id, title: view.title }),
          );
        },
        stop() {
          bindViewPublished(null);
          channel.stop();
        },
      };
    },
    conversationInstructions: (conversationId) =>
      conversationId === ChannelId.Web ? webChannelInstructions({ outboxDir }) : null,

    createApprovals: (ctx) => {
      const live = registry as RunRegistry;
      // Revival: late reply -> human question -> second confirmation -> revived run with a single-use
      // pre-authorization bound to the run id. The run starts detached, WITHOUT taint, outside the queue.
      const revival = createRevival({
        store: createSqliteRevivalStore(ctx.store.db),
        sender: ctx.deps.host,
        clock: ctx.deps.clock,
        launcher: {
          start: async ({ runId, prompt }) => {
            const pipeline = ctx.pipeline();
            if (!pipeline) throw new Error("the assistant pipeline is not running");
            const handle = pipeline.startDetached({ prompt, kind: "revival", tainted: false, runId });
            // The start only really fails when the run does not even begin (pause or limit); after that the
            // pipeline notifies the owner through the normal path.
            const status = await Promise.race([
              handle.outcome.then((o) => o.status),
              new Promise<"started">((resolve) =>
                setTimeout(() => resolve("started"), REVIVAL_START_PROBE_MS),
              ),
            ]);
            if (status === "paused" || status === "limit") throw new Error(`revival not started: ${status}`);
          },
        },
        windowMs: () => ctx.config.approvals.reviveWindowHours * 3_600_000,
        confirmMs: () => ctx.config.approvals.reviveConfirmMinutes * 60_000,
        preauthMs: () => ctx.config.approvals.preauthMinutes * 60_000,
        maxTier: () => ctx.config.approvals.reviveMaxTier,
        timeZone: () => ctx.config.timezone,
        audit: (event) => auditApproval(store, logger, event, ctx.store.db),
        logger: {
          info: (obj, msg) => logger.info(obj, msg),
          warn: (obj, msg) => logger.warn(obj, msg),
        },
      });
      const service = new DefaultApprovalService({
        ownerVoice: createOwnerVoice(),
        sessionLaunch: (toolName, input) =>
          sessionLaunchOf?.(toolName, input) ??
          ownerDeleteCardOf?.(toolName, input) ??
          routineCardOf?.(toolName, input) ??
          null,
        revival,
        store: ctx.store,
        sender: ctx.deps.host,
        clock: ctx.deps.clock,
        runs: live,
        chats,
        tiers: createTierPolicy({
          stateDir: ctx.deps.stateDir,
          home,
          workspaceDir: assistantWorkspaceDir(ctx.config, ctx.deps.stateDir),
          platform: platformKind(),
        }),
        ledger: ctx.store.ledger,
        audit: (event) => auditApproval(store, logger, event, ctx.store.db),
        pause: (reason) => ctx.pipeline()?.pause(reason),
        // Read for each request, so a change made on the Settings screen applies to the next card.
        ttlMs: () => permTtlMs(ctx),
        codeLength: ctx.config.approvals.codeLength,
        lateReplyGraceMs: ctx.config.approvals.reviveWindowHours * 3_600_000,
        lateReply: createLateReplyNotifier({
          sender: ctx.deps.host,
          onError: () =>
            logger.warn({ event: "approval_send_failed", scope: "late_reply" }, "late reply notice failed"),
        }),
        plainReplyMaxTier: () => ctx.config.approvals.plainReplyMaxTier,
        reactionApprove: () => ctx.config.approvals.reactionApprove,
        // A run of the panel chat asks in the chat (a card with buttons); the others ask on WhatsApp.
        chatOf: (runId) => ctx.pipeline()?.webTurnOfRun(runId)?.conversationId ?? null,
        // With conditional group release and the card enabled, the group card is the confirmation.
        groupSendCardActive: async () => {
          const policy = await wa.getPolicy();
          return groupCardsRef !== null && policy.allowGroups && policy.groupSendConfirmation === "always";
        },
      });
      approvals = service;
      bindApprovals(service, {
        beforeRequest: (runId, toolUseId) => live.waitForToolUse(runId, toolUseId, TOOL_USE_WAIT_MS),
        delegatedSessionOf: (runId) => live.delegatedSessionOf(runId),
      });
      cleanups.push(() => {
        unbindApprovals();
        service.cancelAll("the assistant stopped");
      });
      return service;
    },

    // Structural owner replies before the model: a card digit and exact slash commands.
    createPanelBlock: (ctx) => createPanelBlockSource({ logger: ctx.deps.logger }),
    createOwnerIntents: (ctx) => ({
      codeRequestPending: () => totpGateRef?.pendingRequest() != null,
      isLoneCode,
      matchRelay: ({ text, messageId, quotedMessageId, loose }) => {
        const deliver = deliverOwnerWordsRef;
        if (!deliver) return null;
        const conversation = ctx.conversation;
        // Only structural facts before the model. There is no note-target card anymore (the model chooses).
        // The resend card digit, only when it is the ONLY open card (otherwise the interpreter decides).
        // "1" with only the add-session-to-list card open.
        const openAdd = openAddByCardRef;
        if (openAdd && openAddCardsRef?.card() && otherCardCount() === 1 && openCoreCards().length === 0) {
          const offer = openAddCardsRef.takeDigit(text);
          if (offer) return async () => openAdd(offer);
        }
        // "1", "2" or "3" with only the late messages card open (digit decided without a model).
        if (lateCards.card() && openCoreCards().every((c) => c.kind === "late_messages")) {
          const digit = /^\s*([1-3])\s*[.!]?\s*$/.exec(text);
          const card = lateCards.card();
          if (digit && card) return async () => answerLateCard(card.id, Number(digit[1]));
        }
        // A lone "1" undoes the group assistant schedule change, only when it is the ONLY open card.
        const undoId = otherCardCount() === 0 ? (groupParts?.undoCards.digitTarget(text) ?? null) : null;
        if (undoId && openCoreCards().length === 0) return async () => answerScheduleUndo(undoId);
        const resend = resendByKeyRef;
        if (resend && openCoreCards().every((c) => c.kind === "resend")) {
          const option = resendCardsRef?.takeDigit(text) ?? null;
          if (option) return async () => resend(option.key, messageId);
        }
        // (2) With the assistant stopped by a limit (no model to understand the request), a reply that QUOTES an output
        // tied to a session goes as is to that session's box. This replaces the loose phrase "... send to session X",
        // which used to be recognized by regex.
        if (!loose || !quotedMessageId) return null;
        const self = ctx.deps.host.selfJid();
        const targetId = self
          ? (conversation.store.outbound(self, quotedMessageId)?.targetSession ?? null)
          : null;
        if (!targetId) return null;
        return async () => {
          const name = sessionNameById(targetId) ?? unnamedSessionName(targetId);
          // Without a model, the context is the chain the owner quoted (text and transcript), which the delivery
          // attaches by itself; the quoted message only goes separately when the chain cannot be built (a link is missing from the database).
          const quoted = self ? (store.getMessage(self, quotedMessageId)?.text ?? null) : null;
          const chain = await ownerQuoteContextRef?.([messageId]);
          const out = await deliver({
            session: { id: targetId, name },
            messageIds: [messageId],
            how: "quote",
            runId: null,
            ...(chain ? {} : { daemonContext: quoteContext(quoted) }),
          });
          if (out.ok && out.duplicateOf !== undefined) return null;
          return out.ok ? `${out.deliveryNote} ${ownerWordsNote()}` : relayRefusalText(out.reason);
        };
      },
      match: (text, owner) => {
        // Digit with an open group-send card. It comes before the other cards: with more than one card
        // waiting (or another output after the card, or a tainted run), the digit decides nothing and the owner is
        // told to quote the request.
        const groups = groupCardsRef;
        const groupAction = groups
          ? groups.matchDigit(
              text,
              otherCardCount() - groups.count() + (approvals?.listPending().length ?? 0),
              owner,
            )
          : null;
        if (groupAction) return groupAction;
        // Digit with an open Teams reply card; same rule as the group card (only item waiting,
        // last daemon output, sent before the owner's message), otherwise it asks for the quote.
        const teams = watchParts?.teamsReplies ?? null;
        const teamsAction = teams
          ? teams.matchDigit(
              text,
              otherCardCount() - teams.count() + (approvals?.listPending().length ?? 0),
              owner,
            )
          : null;
        if (teamsAction) return teamsAction;
        // Watches: /watches, /watch pause|resume|delete NAME and the reply to the creation card.
        const watchAction = watchParts?.matchChat(text) ?? null;
        if (watchAction) return watchAction;
        // Granting or revoking bypass is the model's job (wa_unlock_request and wa_unlock_revoke); only the
        // structural reply to the "reply 1" card for a broad request made in a tainted turn stays here.
        return chatGrantRef?.matchConfirmDigit(text) ?? null;
      },
    }),

    // Free-text reply to a daemon card. A model WITHOUT tools reads the owner's message and
    // returns a card and an option; each card's owner validates (open, in time, required route) and applies it.
    createOwnerCards: (ctx) => {
      // The group-send card lives while the assistant runs (it is what reads the owner's replies).
      const groupCards = new GroupSendCards({
        sender: ctx.deps.host,
        clock: ctx.deps.clock,
        // Only the owner's request in the chat (or a revival they confirmed) has someone to answer.
        runAttended: (runId) => {
          const trigger = ctx.pipeline()?.runContext(runId)?.trigger;
          return trigger === "phone" || trigger === "simulated" || trigger === "revival";
        },
        // A run that read third-party content gets a card with a warning, answerable only by quoting.
        runTainted: (runId) => ctx.pipeline()?.runContext(runId)?.tainted !== false,
        // The daemon's last output (from the output ledger) in the own chat up to the owner's message.
        lastSelfOutputBefore: (owner) => {
          const self = ctx.deps.host.selfJid();
          if (!self) return null;
          return lastDaemonOutputBefore(store, (id) => ctx.store.ledger.has(self, id), self, owner);
        },
        logger: {
          info: (obj, msg) => logger.info(obj, msg),
          warn: (obj, msg) => logger.warn(obj, msg),
        },
      });
      groupCardsRef = groupCards;
      wa.setGroupSendConfirmer(groupCards);
      cleanups.push(() => {
        wa.setGroupSendConfirmer(null);
        groupCards.cancelAll();
        if (groupCardsRef === groupCards) groupCardsRef = null;
      });
      return {
        pendingForRun: (runId: string) => groupCards.pendingForRun(runId),
        matchQuoted: (text: string, quotedMessageId: string) =>
          groupCards.matchQuoted(text, quotedMessageId) ??
          watchParts?.teamsReplies?.matchQuoted(text, quotedMessageId) ??
          null,
        hasOpen: () => openCards().length > 0,
        answer: async ({ text, messageId, timestamp, quotedMessageId }) => {
          const cards = openCards(quotedMessageId);
          if (cards.length === 0) return { handled: false, reply: null };
          const pipeline = ctx.pipeline();
          if (!pipeline) return { handled: false, reply: null };
          const handle = pipeline.startDetached({
            prompt: buildCardPrompt(text, cards),
            kind: "card_reply",
            tainted: false,
            noTools: true,
            returnText: true,
          });
          const outcome = await handle.outcome;
          if (outcome.status !== "completed" || !outcome.text) return { handled: false, reply: null };
          const verdict = parseCardVerdict(outcome.text, cards);
          if (verdict.kind !== "answer") return { handled: false, reply: null };
          return applyCardAnswer(verdict.card, verdict.choice, {
            text,
            messageId,
            timestamp,
            quotedMessageId,
          });
        },
      };
    },

    createReplyRouter: (ctx) => {
      const service = approvals as DefaultApprovalService;
      const router = createReplyRouter({
        approvals: service,
        // Session questions have no storage wired yet: nothing is an open question.
        questions: {
          byQuestionMessageId: (messageId) => {
            const found = notifyStoreRef?.openQuestions(0).find((q) => q.questionMessageId === messageId);
            return found ? { questionId: found.id, sessionName: found.sessionName } : null;
          },
          openQuestions: () =>
            (notifyStoreRef?.openQuestions(ctx.deps.clock.now() - notifyIngestTtlMs) ?? []).map((q) => ({
              questionId: q.id,
              sessionName: q.sessionName,
            })),
        },
        sessions: { deliver: (question, text, messageId) => answerQuestion(question, text, messageId) },
        selfJid: () => ctx.deps.host.selfJid(),
        otherCards: () => otherCardCount(),
      });
      const send = (text: string): void => {
        ctx.deps.host
          .sendSelfText({ text, messageId: newSelfMessageId(), purpose: "notice" })
          .catch(() => logger.warn({ event: "reaction_reply_failed" }, "could not answer a reaction"));
      };
      const unsubscribe = wa.onReaction((event) => {
        const text = router.onReaction(event);
        if (text) send(text);
      });
      cleanups.push(unsubscribe);
      return router;
    },

    createOpenQuestionsBlock: () => () => openQuestionsBlockOf(),
    createDaemonStateBlock: () => () => daemonStateOf(),
    // The owner's words for a memory directive, through the same check as the relay.
    createOwnerWordsReader: (ctx) => (ids) => {
      const selfJid = ctx.deps.host.selfJid();
      if (!selfJid) return { ok: false, reason: "WhatsApp is not connected" };
      const sources = ownerMessageSources(
        ctx.store,
        store,
        selfJid,
        ctx.deps.clock.now(),
        ctx.config.inbox.messageTtlHours,
      );
      const words = ownerRelayBody(ids, sources);
      return words.ok
        ? { ok: true, text: words.body }
        : { ok: false, reason: ownerMessageRefusalText(words.refusals) };
    },
    // The owner's recent messages with the id of each, so the model can relay an earlier one without asking.
    createOwnerMessagesBlock:
      (ctx) =>
      ({ now, currentIds }) => {
        const selfJid = ctx.deps.host.selfJid();
        if (!selfJid) return null;
        const sources = ownerMessageSources(ctx.store, store, selfJid, now, ctx.config.inbox.messageTtlHours);
        const rows = ctx.store.inbox.list(INBOX_LOOKBACK_ROWS);
        return buildOwnerMessagesBlock(
          recentOwnerMessages(rows, sources),
          now,
          currentIds,
          // A voice note without text appears with its id and the tool to read it.
          recentOwnerVoiceGaps(rows, sources),
        );
      },
    createCancelHook: () => () => cancelHook(),

    createBootApprovalSweep: (ctx) => () =>
      sweepPendingAtBoot({
        store: ctx.store,
        sender: ctx.deps.host,
        clock: ctx.deps.clock,
        audit: (event) => auditApproval(store, logger, event, ctx.store.db),
        logger: {
          info: (obj, msg) => logger.info(obj, msg),
          warn: (obj, msg) => logger.warn(obj, msg),
        },
      }),

    isLoneCode,

    transcriptVocabulary: () => {
      if (Date.now() - sessionTitlesAt > SESSION_TITLES_REFRESH_MS) refreshSessionTitles();
      return sessionTitlesCache;
    },

    createAudio: (ctx) => {
      if (!ctx.config.audio.enabled) return undefined;
      const audioConfig = ctx.config.audio;
      // Resolution is asynchronous and the runtime asks for the piece synchronously: the pipeline resolves on the first call.
      const pipeline = new AudioPipeline({
        converter: new LazyConverter(async () => {
          const ffmpeg = await findExecutable("ffmpeg", parentEnv, ["/opt/homebrew/bin", "/usr/local/bin"]);
          if (!ffmpeg) throw new WaError("UNSUPPORTED", "ffmpeg was not found (brew install ffmpeg).");
          return new FfmpegConverter({ command: ffmpeg, tempo: audioConfig.tempo });
        }),
        // whisper.cpp (large-v3-turbo) with a fallback to transcribe-cli.
        transcriber: new LazyTranscriber(
          () =>
            createTranscriber(audioConfig.transcriber, {
              env: parentEnv,
              home,
              findExecutable,
              platform: platformKind(),
              onFallback: (notice) =>
                logger.warn(notice, "whisper.cpp failed; voice note sent to the fallback"),
            }),
          audioConfig.transcriber.kind,
        ),
        download: (target) => wa.downloadMedia(target),
        maxSeconds: audioConfig.maxSeconds,
        maxBytes: audioConfig.maxBytes,
        language: audioConfig.language,
        tempo: audioConfig.tempo,
        // The owner's vocabulary as the initial Whisper prompt, built for each audio.
        initialPrompt: () => ctx.whisperPrompt?.() ?? null,
      });
      bindAudioPipeline({ pipeline, mediaDir: options.mediaDir });
      audioRef = pipeline;
      return pipeline;
    },
  };

  return {
    parts,
    approvals: () => approvals,
    markRunTainted: (runId) => pipelineOf?.()?.markRunTainted(runId),
    accountAdvisor,
  };
}

const APPROVAL_DIARY_KIND: Readonly<Partial<Record<ApprovalAuditKind, DiaryKind>>> = {
  denied: "approval_denied",
  expired: "approval_expired",
  orphaned: "approval_orphaned",
  daemon_restarted: "approval_orphaned",
  hard_denied: "access_denied",
  tier_denied: "access_denied",
  perm_failure: "tool_error",
  revival_launch_failed: "launch_error",
};

/** One journal per open database (the counters only hold type, tool and tier). */
const diaries = new WeakMap<object, SqliteDiaryStore>();
function diaryFor(db: SqlDatabase): SqliteDiaryStore {
  let diary = diaries.get(db);
  if (!diary) {
    diary = new SqliteDiaryStore(db);
    diaries.set(db, diary);
  }
  return diary;
}

function recordApprovalInDiary(db: SqlDatabase | null, event: ApprovalAuditEvent): void {
  const kind = APPROVAL_DIARY_KIND[event.kind];
  if (!db || !kind) return;
  try {
    diaryFor(db).record({
      kind,
      toolName: event.toolName ?? null,
      tier: (event.tier ?? null) as DiaryTier | null,
      at: event.at,
    });
  } catch {
    // The journal is best effort.
  }
}

/**
 * Id of the last message in the own chat, up to the moment of the owner's message (including the
 * same second, to be cautious), that the output ledger recognizes as a daemon output; the owner's own does not count.
 */
export function lastDaemonOutputBefore(
  store: Pick<Store, "queryMessages">,
  sentByDaemon: (messageId: string) => boolean,
  selfJid: string,
  owner: { messageId: string; timestamp: number },
): string | null {
  const recent = store.queryMessages({ chatJid: selfJid, before: owner.timestamp + 1, limit: 50 });
  for (const message of recent) {
    if (message.id === owner.messageId) continue;
    if (sentByDaemon(message.id)) return message.id;
  }
  return null;
}

function auditApproval(
  store: Store,
  logger: Logger,
  event: ApprovalAuditEvent,
  db: SqlDatabase | null = null,
): void {
  recordApprovalInDiary(db, event);
  const outcome = APPROVAL_AUDIT_OUTCOME[event.kind];
  if (outcome === undefined) return; // `auto_allowed` would be noise: one line per read.
  appendAuditBestEffort(store, logger, {
    at: event.at,
    action: `approval_${event.kind}`,
    chatJid: null,
    actor: "assistant",
    outcome,
    detail: [event.toolName, event.tier, event.detail].filter(Boolean).join(" ") || null,
  });
}

/**
 * Writes the audit entry without bringing down the caller (the effect already happened and the audit cannot undo it), but leaves
 * a trace in the log when the write fails. Only the action and the error class: never the content of the line.
 */
export function appendAuditBestEffort(
  store: Pick<Store, "appendAudit">,
  logger: Pick<Logger, "warn">,
  entry: Parameters<Store["appendAudit"]>[0],
): void {
  try {
    store.appendAudit(entry);
  } catch (error) {
    logger.warn(
      {
        event: "audit_write_failed",
        action: entry.action,
        errorClass: error instanceof Error ? error.name : "unknown",
      },
      "audit write failed",
    );
  }
}

function lazyRunner(resolve: () => Promise<ClaudeRunner>): ClaudeRunner {
  return { run: async (req) => (await resolve()).run(req) };
}

/** Converter that resolves `ffmpeg` on the first conversion. */
class LazyConverter implements AudioConverter {
  private inner: Promise<AudioConverter> | null = null;
  constructor(private readonly make: () => Promise<AudioConverter>) {}
  async toWav16kMono(inputPath: string, outDir: string, signal: AbortSignal): Promise<string> {
    this.inner ??= this.make();
    return (await this.inner).toWav16kMono(inputPath, outDir, signal);
  }
}

/** Transcriber that resolves the binaries (whisper.cpp, transcribe-cli) on the first transcription. */
class LazyTranscriber implements Transcriber {
  private inner: Promise<Transcriber> | null = null;
  constructor(
    private readonly make: () => Promise<Transcriber>,
    readonly name: string,
  ) {}
  private get(): Promise<Transcriber> {
    this.inner ??= this.make();
    return this.inner;
  }
  async transcribe(
    wavPath: string,
    opts: { language: string | "auto"; signal: AbortSignal; prompt?: string },
  ): Promise<TranscriberResult> {
    const inner = await this.get();
    const result = await inner.transcribe(wavPath, opts);
    return { ...result, transcriber: result.transcriber ?? inner.name };
  }
  async available(): Promise<{ ok: boolean; detail: string }> {
    try {
      return await (await this.get()).available();
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }
}

/** The `assistant.notify.secretLink` section; turning notifications off turns the secret link off too. */
function secretLinkConfigOf(config: {
  enabled: boolean;
  secretLink: {
    enabled: boolean;
    allowedHosts: string[];
    defaultTtlSec: number;
    maxTtlSec: number;
    maxChars: number;
    perSessionPerHour: number;
    globalPerHour: number;
  };
}): SecretLinkConfig {
  return {
    ...DEFAULT_SECRET_LINK_CONFIG,
    ...config.secretLink,
    enabled: config.enabled && config.secretLink.enabled,
  };
}

function notifyConfigOf(config: {
  enabled: boolean;
  wake: NotifyConfig["wake"];
  progressEnabled: boolean;
  maxDepth: number;
  maxWakesPerHour: number;
  wakeFallbackSec: number;
  questionTtlHours: number;
}): NotifyConfig {
  return {
    ...DEFAULT_NOTIFY_CONFIG,
    enabled: config.enabled,
    wake: config.wake,
    progressEnabled: config.progressEnabled,
    maxDepth: config.maxDepth,
    maxWakesPerHour: config.maxWakesPerHour,
    wakeFallbackMs: config.wakeFallbackSec * 1000,
    questionTtlMs: config.questionTtlHours * 3_600_000,
  };
}

/** Under Vitest the default never touches the real Keychain: there is no seed. */
export const EMPTY_KEYCHAIN: SeedKeychain = {
  read: () => null,
  write: () => undefined,
  exists: () => false,
  remove: () => undefined,
};

const found = (id: string, name: string): ResolvedSession => ({ status: "found", id, name });

/** A session result arrives wrapped in `<untrusted_session_content>`; the owner gets the text without the marker. */
function stripUntrustedWrapper(text: string): string {
  return text.replace(/<\/?untrusted_session_content[^>]*>/g, "").trim();
}

/** How long to wait to learn whether a revived run did not even start (pause or limit answer immediately). */
const REVIVAL_START_PROBE_MS = 150;

const SCRUB_POLL_MS = 250;
const SCRUB_WAIT_MS = 60_000;

/** Waits for the sweep ledger to say whether the code message was deleted (`revoked`) or not. */
async function scrubOutcome(store: Store, chatJid: string, messageId: string): Promise<"deleted" | "failed"> {
  const ledger = store as unknown as {
    getSecretScrub?(chat: string, id: string): { state: "pending" | "revoked" | "failed" } | null;
  };
  const deadline = Date.now() + SCRUB_WAIT_MS;
  while (Date.now() < deadline) {
    const row = ledger.getSecretScrub?.(chatJid, messageId) ?? null;
    if (row?.state === "revoked") return "deleted";
    if (row?.state === "failed") return "failed";
    await new Promise((resolve) => setTimeout(resolve, SCRUB_POLL_MS));
  }
  return "failed";
}

/** Delivers the owner's literal words to a session's box. */
type DeliverOwnerWords = (input: {
  session: { id: string; name: string };
  messageIds: readonly string[];
  how: TargetHow;
  runId: string | null;
  /**
   * The text of the owner's turn when one of the messages is audio (the local transcript the daemon made is
   * their speech). Without this, a voice request in a tainted turn would never reach the box.
   */
  spokenTurnText?: string | null;
  /** Context written by the model, in a block separate from the owner's text. */
  context?: RelayContext | null;
  /** The note asks to run a skill or command; the daemon adds the block that marks it. */
  commandRequest?: boolean;
  /**
   * Body already verified by `ownerRelayBody` (earlier owner messages, the stored transcript for voice).
   * When present, the daemon does not rebuild the body from the turn; the `fromMe` and forwarded checks on the messages still apply.
   */
  verifiedBody?: string;
  /** The action phrase in the ledger (`left the owner's own message ...`) says it was an earlier message. */
  earlier?: boolean;
  /**
   * Context attached by the daemon on a route without a model (the quoted message). Without it, the daemon attaches the last
   * notice the target session sent the owner in the last hour.
   */
  daemonContext?: RelayContext | null;
}) => Promise<
  | {
      ok: true;
      id: string;
      sessionName: string;
      sessionActivity: DeliveryActivity;
      deliveryNote: string;
      /** The same message was already in this session's box (when it was left); nothing new was sent. */
      duplicateOf?: number;
    }
  | { ok: false; reason: string }
>;

/** Window of the target session's last notice attached to the note, and the notice kind label. */
const NOTICE_CONTEXT_WINDOW_MS = 60 * 60_000;
const NOTICE_KIND_LABEL: Readonly<Record<NotifyKind, string>> = {
  question: "question",
  final_report: "final report",
  progress: "progress",
};

/** To the model, when the note would repeat one already in the same session's box. */
function duplicateRelayNote(sessionName: string, at: string): string {
  return `duplicate: nothing new was sent. The same message was already left in the box of the session "${sessionName.replace(/"/g, " ")}" at ${at} (in this turn or an earlier one), and the owner already got that confirmation, so he was not told again. Do not call wa_sessions_inbox_send again for it; to add something, put it in the context of a note with a different message, or tell the owner. End your turn with an empty answer unless he asked something else.`;
}

/** Direct run (model text) to a target the model itself chose in a tainted run. */
const DIRECT_RUN_TAINTED_CHOICE =
  "direct_run_not_for_your_choice: nothing was run. This turn read third-party content and the session was your choice (the owner did not write its name), so your own text cannot go to it. Use the box instead: wa_sessions_inbox_send to that session with ownerWords: true (the daemon delivers the owner's own message and tells him where it went).";

/** Window in which the owner can correct a note's destination (the box's default validity). */
const MOVE_WINDOW_MS = 24 * 3_600_000;
const MOVE_NOT_FOUND =
  "not_found: nothing was moved. There is no note left by you in the last 24 hours with that id (or it was rejected; then wa_sessions_inbox_status says why). Tell the owner plainly.";
const MOVE_SAME_SESSION =
  "same_session: nothing was moved. The note is already in that session's box. Tell the owner plainly.";

/** To the model, after the daemon sent the confirmation to the owner. */
const OWNER_NOTIFIED_NOTE =
  "The daemon already sent the owner the confirmation in deliveryNote (session name, whether it woke, how to correct). Do not repeat it: end your turn with an empty answer unless he asked something else.";
const OWNER_NOT_NOTIFIED_NOTE =
  "The daemon could not send the owner the confirmation: tell him deliveryNote as it is, in one message.";

/** To the model, after holding the owner's message. */
const HELD_NOTE =
  "held: nothing was sent yet. The daemon keeps the owner's message of this turn for 2 hours. Ask him now, in the language he writes in and in one short natural sentence, which session it is for (you may name the likely ones, no numbered card). When he answers, call wa_sessions_inbox_send with heldMessage: true and the session he meant; his answer itself is not sent.";
const NO_HELD_MESSAGE =
  "no_held_message: nothing was sent. There is no held message of the owner (it was already delivered or 2 hours passed). If his current message is the one to pass on, call wa_sessions_inbox_send with ownerWords: true.";

/** The name matched more than one session; the model chooses (no card). */
function ambiguousNameMessage(names: readonly string[]): string {
  const shown = names.map((n) => `"${cleanName(n)}"`).join(", ");
  return `ambiguous_session: nothing was sent. That name matches more than one session: ${shown}. Pick the one the owner means yourself, from the conversation and <conversation_state>, and call again with its exact name; only if you really cannot tell, call with hold: true and ask him in one short natural sentence.`;
}

function cleanName(name: string): string {
  return name.replace(/[<>"]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
}

/** Fixed phrase after a delivery made from the owner's literal request (read at use time: the language can change). */
export function ownerWordsNote(): string {
  return t("daemon.assistantParts.ownerWords.exact");
}

/** Confirmation to the owner when the note was an EARLIER message of theirs (the time says which). */
export function earlierOwnerWordsNote(
  at: number,
  now: number,
  messages: readonly { kind: "typed" | "voice" | "image" }[],
): string {
  const words = messages.filter((m) => m.kind !== "image");
  const images = messages.length - words.length;
  const voice = words.length > 0 && words.every((m) => m.kind === "voice");
  const plural = words.length > 1;
  const base = "daemon.assistantParts.ownerWords";
  const what = voice
    ? t(plural ? `${base}.whatVoiceMany` : `${base}.whatVoiceOne`)
    : t(plural ? `${base}.whatTypedMany` : `${base}.whatTypedOne`);
  const how = t(voice ? `${base}.howTranscript` : `${base}.howExact`);
  const withImages =
    images > 1
      ? t(`${base}.withImagesMany`, { count: images })
      : images === 1
        ? t(`${base}.withImageOne`)
        : "";
  return t(`${base}.earlier`, { what, when: formatLocal(at, now), how, images: withImages });
}

/**
 * Runs whose origin is the owner's own speech: the request from the phone (verified as `fromMe` in the own chat), the
 * recovery turn for their messages that arrived late, and a panel chat turn made only of text the signed-in owner typed
 * there (`web_owner`, decided by the pipeline from the structure of the request; an attached file or a pending item does not
 * change it). Only these may relay to sessions with the owner's words. A panel turn with a recording stays `web` and
 * is not the owner.
 */
export function isOwnerRunTrigger(trigger: RunTriggerKind): boolean {
  return trigger === "phone" || trigger === "late_recovery" || trigger === "web_owner";
}

/**
 * An owner message by id: the own-chat message of the WhatsApp store, or else a message the owner typed in the panel
 * chat (shaped like an own-chat message; `null` unless the chat store and the pipeline's inbox row both vouch for it).
 */
function ownerMessageById(
  agentStore: Pick<AgentStoreEx, "inbox" | "channelMessages">,
  messageStore: Pick<Store, "getMessage">,
  selfJid: string,
  id: string,
): Message | null {
  const own = messageStore.getMessage(selfJid, id);
  if (own) return own;
  return webOwnerMessageAsOwn(
    agentStore.channelMessages.get(ChannelId.Web, id),
    agentStore.inbox.get(WEB_INBOX_CHAT, id),
    selfJid,
  );
}

/** Daemon sources to verify an earlier owner message (nothing comes from the model). */
function ownerMessageSources(
  agentStore: Pick<AgentStoreEx, "inbox" | "ledger" | "voiceTranscripts" | "channelMessages">,
  messageStore: Pick<Store, "getMessage">,
  selfJid: string,
  now: number,
  ttlHours: number,
): OwnerMessageSources {
  return {
    selfJid,
    now,
    maxAgeMs: clampTtlHours(ttlHours) * HOUR_MS,
    message: (id) => ownerMessageById(agentStore, messageStore, selfJid, id),
    inboxRow: (id) => agentStore.inbox.get(selfJid, id) ?? agentStore.inbox.get(WEB_INBOX_CHAT, id),
    sentByDaemon: (id) => agentStore.ledger.has(selfJid, id),
    voiceText: (id) => agentStore.voiceTranscripts.get(selfJid, id)?.usedText ?? null,
    isLoneCode,
    mediaUnavailable: (id) =>
      agentStore.voiceTranscripts.attempts(selfJid, id)?.lastOutcome === "media_unavailable",
  };
}

/** To the model, why an id could not be relayed (what to do next, without asking the owner anything). */
const OWNER_MESSAGE_REFUSAL: Readonly<Record<OwnerMessageRefusal, string>> = {
  not_found: "no message with this id in the owner's chat",
  not_owner: "not a message the owner sent in his own chat",
  forwarded: "a forwarded message (third-party text), never relayed as the owner's words",
  sent_by_assistant: "a message the assistant or the daemon sent, never relayed as the owner's words",
  not_owner_request: "the daemon did not take this message as the owner's own request",
  too_old: "older than the validity of a note",
  no_text: "a message with no text",
  no_transcript:
    "a voice note the daemon tried to transcribe again just now and could not (a passing failure); call wa_read_message with this id once, then try again; if it still fails, tell the owner the audio could not be transcribed right now, and never guess what it said",
  media_unavailable:
    "a voice note whose audio WhatsApp no longer serves (it expired), so it can never be transcribed; tell the owner in one short sentence that this audio is no longer available, and never guess what it said",
};

function ownerMessageRefusalText(refusals: readonly { id: string; reason: OwnerMessageRefusal }[]): string {
  const lines = refusals.map((r) => `${r.id || "(empty id)"}: ${OWNER_MESSAGE_REFUSAL[r.reason]}`).join("; ");
  // An expired audio is the only case where the owner needs to know the message no longer exists.
  const tail = refusals.some((r) => r.reason === "media_unavailable")
    ? "Never guess the content of a voice note you could not read."
    : "Never ask the owner to resend or repeat it.";
  return `not_owner_message: nothing was sent. ${lines}. Pick the right id from <owner_messages>; if the owner's message is the one of this turn, use ownerWords: true. ${tail}`;
}

/** Note to the model when the tainted run asked for the box and the daemon delivered the owner's message instead. */
const OWNER_WORDS_ONLY_NOTE =
  "Because this turn read third-party content, the assistant's text was not used as the note: I took the owner's message exactly as they wrote it (what went along as context is stated above).";

/**
 * The run read third-party content and the owner's message of this turn could not go as is (voice, forwarded). The refusal
 * tells the model what to say: objective, with the shortcut the daemon delivers without a model.
 */
function taintedRefusalMessage(sessionName: string): string {
  const shown = sessionName.replace(/[<>"]/g, " ").trim();
  return `run_tainted: nothing was sent to the session "${shown}". This turn read third-party content, so text you compose cannot go to the box, and the owner's message of this turn could not be read back as his own words. Tell the owner in one short sentence, in the language he writes in, that nothing reached the session and why, in plain words. Never ask him to type or dictate a phrase or a command.`;
}

function relayRefusalText(reason: string): string {
  const base = "daemon.assistantParts.relayRefusal";
  if (reason === "rate_limited") return t(`${base}.rateLimited`);
  if (reason === "body_too_long")
    return t(`${base}.bodyTooLong`, { max: MAX_BODY_CHARS.toLocaleString("pt-BR") });
  if (reason === "context_too_long") return t(`${base}.contextTooLong`);
  return t(`${base}.generic`);
}
