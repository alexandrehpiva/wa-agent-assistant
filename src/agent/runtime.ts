/**
 * Composition root of the assistant inside the daemon (`AssistantRuntime`). The factory
 * `createAssistantRuntimeFactory(parts)` is the injection point: the integrator supplies the parts that belong to
 * other packages (reply sender, approvals, audio, human gate, MCP server) and the runtime wires everything:
 * `agent.sqlite`, memory, the ledger in the `WaService`, the reply limiter, the pipeline and the inbox watcher.
 * A failure in `start()` is isolated by the daemon (it carries on without an assistant).
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { ASSISTANT_SETTING_KEYS, settingConfigValue, settingEntry } from "@wa-agent/contracts";
import type { AudioPipeline } from "../audio/pipeline.js";
import type {
  AgentStatus,
  ApprovalRecord,
  ApprovalService,
  AssistantModuleDescriptor,
  AssistantRuntime,
  AssistantRuntimeDeps,
  AssistantRuntimeFactory,
  ClaudeRunner,
  HumanGate,
  InboundCandidate,
  LanguageControl,
  ReplySender,
  RunRecord,
  RunTrace,
  SimulateResult,
} from "../core/agent-ports.js";
import type { ChannelRegistry, ChatTurnPort, ConversationId } from "../core/channel-ports.js";
import type { ChannelStores } from "../core/channel-store.js";
import { processEnv } from "../core/env.js";
import type { FileStore } from "../core/file-store.js";
import { WaError } from "../core/types.js";
import { t } from "../i18n/index.js";
import { bindMemory, SqliteMemoryInjector, SqliteMemoryStore, unbindMemory } from "../memory/index.js";
import {
  type AssistantConfig,
  accountConfigDirs,
  assistantWorkspaceDir,
  sessionsWorkDir,
} from "../policy/assistant-config-schema.js";
import { setConfigPath } from "../policy/config-path.js";
import type { OpenAiKeyProbe } from "./backend-login-probe.js";
import type { AccountAdvisor } from "./backends/account-advisor.js";
import type { AccountIdentityProbe, AccountRegistryReader } from "./backends/account-registry.js";
import { BackendQueue, createClaudeCliRouter } from "./backends/index.js";
import { bindWebChannelHost, WebGate, type WebGateHost, WebTurn } from "./channels/index.js";
import { ConversationService } from "./conversation/service.js";
import { DefaultTriggerPolicy, InboxWatcher, LateMessages, LoopGuard } from "./inbox/index.js";
import { LATE_MAX_AGE_MS } from "./inbox/late-types.js";
import { RunLimiter, SelfSendRateLimiter } from "./limits.js";
import { type AgentRuntimeApi, agentModule, bindAgent, type SimulateInput, unbindAgent } from "./module.js";
import { AgentPipeline, type PipelineDeps } from "./pipeline.js";
import { assistantPersona, groupAssistantPersona } from "./prompt.js";
import { defaultRedactor } from "./reply/redactor.js";
import { buildRunTrace } from "./run-trace.js";
import { buildAssistantProfile, buildGroupProfile, type McpServerSpec } from "./runner/index.js";
import { CCA_READ_TOOLS } from "./runner/launch-profile.js";
import { type AgentStoreEx, type ModuleMigration, SqliteAgentStore } from "./store/index.js";
import { TaintJudge } from "./taint-judge/judge.js";
import { loadRubric, type Rubric } from "./taint-judge/rubric.js";
import { buildTopicsBlockResult } from "./topics/block.js";
import { bindTopics, unbindTopics } from "./topics/tool.js";
import { FIX_MEMORY_BUDGET_CHARS, FIX_TOOL_NAMES, TranscriptFixer } from "./transcript-fix.js";
import { HISTORY_MAX_AGE_MS } from "./trusted-history.js";
import { alertThresholdsOf, FileAlertMemory, UsageAlerts } from "./usage-alerts.js";
import { createQueueUsageProbe } from "./usage-queue.js";
import { UsageWaitResumer } from "./usage-wait.js";
import { REFRESH_MESSAGES, VoiceVocabulary } from "./voice-vocabulary.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LIST_LIMIT = 20;

/** What the panel chat's composition needs of the runtime: the stores, the way into the pipeline and the way out. */
export interface WebChannelContext {
  stores: ChannelStores;
  /** The chat's way into the pipeline (`submit`, `cancel`, `state`, approvals and code requests). */
  turns: ChatTurnPort;
  /** How the chat's adapter becomes known to the pipeline (it also starts carrying approvals and code requests). */
  registry: ChannelRegistry;
  /** The live `assistant.webChannel` settings. */
  config: () => AssistantConfig["webChannel"];
  clock: AssistantRuntimeDeps["clock"];
  logger: AssistantRuntimeDeps["logger"];
  /** Did the run that answered this chat turn read third-party text? `null`: unknown (read as tainted). */
  isTurnTainted: (turnId: string) => boolean | null;
  /** The chat's file store, the same one the turn port and the reader use. */
  files: FileStore;
}

/** What the daemon needs to build the chat's file store. */
export interface ChatFilesContext {
  stores: ChannelStores;
  clock: AssistantRuntimeDeps["clock"];
  logger: AssistantRuntimeDeps["logger"];
  /** The live `assistant.webChannel` settings (the limits and the quota are read at each call). */
  config: () => AssistantConfig["webChannel"];
  /** The owner's own chat (where the WhatsApp media the chat cites lives), or `null` while WhatsApp is not connected. */
  selfJid: () => string | null;
}

/** The panel chat once composed: it binds its routes and registers its adapter on `start`, and undoes both on `stop`. */
export interface WebChannelHandle {
  start(): void;
  stop(): void;
}

/** What the runtime hands to the parts when creating them. */
export interface PartsContext {
  config: AssistantConfig;
  deps: AssistantRuntimeDeps<AssistantConfig>;
  store: AgentStoreEx;
  /** The created pipeline (only after `compose`); useful to hooks that run on calls, not on creation. */
  pipeline(): AgentPipeline | null;
  /** The assistant's runner (only after `compose`); delegated sessions use the SAME runner. */
  runner(): ClaudeRunner | null;
  /** Thread of the conversation: targets, deliveries, open questions, nicknames and the target check. */
  conversation: ConversationService;
  /** Initial Whisper prompt for the audio at hand (the owner's vocabulary); `null` = no prompt. */
  whisperPrompt?: () => string | null;
}

/**
 * Parts the integrator supplies. The required ones are those with no implementation in this package: the
 * `ReplySender` and the child's MCP server. The rest has a default or is optional.
 */
export interface AssistantParts {
  createReplySender(ctx: PartsContext): ReplySender;
  /** How the child `claude` launches the `wa` MCP server (the runtime adds `--profile assistant` and the token). */
  mcpServer: { command: string; args: string[] };
  /**
   * How the child launches the account switcher's MCP server (`cca mcp`); `null` or absent = not installed, the
   * assistant simply has no account tools. Read at each launch, so installing `cca` later works without a restart.
   */
  ccaServer?: () => { command: string; args: string[]; env?: Record<string, string> } | null;
  /** Default: the `assistant.backends` queue with `assistant.runner.command` and `permissionServer`. */
  createRunner?(ctx: PartsContext): ClaudeRunner;
  /** `/usage`. Default: one reading per backend of the queue; tests pass a fake. */
  usageProbe?: () => Promise<string>;
  /** Finds the `claude` binary when `assistant.runner.command` is not set (the runner's own detection). */
  claudeCommand?: () => Promise<string | null>;
  /** `/lang`: reads and persists the communication language (absent = the command answers it is unavailable). */
  language?: LanguageControl;
  /**
   * Read-only access to the Claude account registry (duplicate accounts and reserves) and to the identity of each
   * folder. When absent (tests), the queue is the usual one.
   */
  accountRegistry?: AccountRegistryReader;
  accountIdentity?: AccountIdentityProbe;
  /** The account manager's measurement of each account (`cca status --json`); absent: only recorded blocks count. */
  accountAdvisor?: AccountAdvisor;
  /** Gateway key for `/usage` (the daemon injects the real keychain). */
  nineRouterKeychain?: OpenAiKeyProbe;
  /**
   * The permission tool's `wa-perm` server. The runtime adds it to every run with the run token in the environment
   * (the `wa-perm` child authenticates as `assistant`).
   */
  permissionServer?: McpServerSpec;
  /** Extra `wa-perm` environment per run (e.g. the request deadline, read from the live configuration). */
  permissionEnv?(config: PartsContext["config"]): Record<string, string>;
  /** Observer of the run lifecycle (the record the `ApprovalService` consults). */
  createRunObserver?(ctx: PartsContext): NonNullable<PipelineDeps["runObserver"]>;
  createApprovals?(ctx: PartsContext): ApprovalService;
  /**
   * The code gate as the panel chat uses it (read after `bindModules`, when the gate exists): the chat shows the code
   * request of one of its turns as a card and hands the typed code to that same gate. Absent or `null`: no code card.
   */
  webGate?(): WebGateHost | null;
  /**
   * The panel chat's composition (the daemon supplies it: the module `web-channel` is not visible to the agent). The
   * runtime builds the turn port and hands it over; it starts the result once the pipeline is up and stops it with the
   * assistant. Whether the chat is on is `assistant.webChannel.enabled`, read when the assistant starts.
   */
  createWebChannel?(ctx: WebChannelContext): WebChannelHandle;
  /** The chat's file store (built once per start; also used by the reader of `wa_read_message`). */
  createChatFiles?(ctx: ChatFilesContext): FileStore;
  /**
   * The instructions only one conversation has (the chat's pack for `web`, none for `whatsapp`): the text goes after the
   * fixed instructions of that conversation's turns and its hash is stored with the session, so a changed pack starts a
   * new session.
   */
  conversationInstructions?(conversationId: ConversationId): { text: string; hash: string } | null;
  /** Router of the owner's replies (depends on the approvals already created). */
  createReplyRouter?(ctx: PartsContext): PipelineDeps["replyRouter"];
  createOwnerIntents?(ctx: PartsContext): PipelineDeps["ownerIntents"];
  /** `<subjects_panel>` block of every turn (the optional subjects panel); absent = no block. The daemon supplies it. */
  createPanelBlock?(ctx: PartsContext): PipelineDeps["panelBlock"];
  /** Daemon cards and the interpreter of the owner's free-form replies. */
  createOwnerCards?(ctx: PartsContext): PipelineDeps["ownerCards"];
  /** Card for late messages (`ask` mode); the daemon wires it to the owner's replies. */
  lateCards?: NonNullable<PipelineDeps["lateCards"]>;
  /** Block of open session questions, added to the next request. */
  createOpenQuestionsBlock?(ctx: PartsContext): NonNullable<PipelineDeps["openQuestionsBlock"]>;
  /** The `<daemon_state>` block of every turn: the daemon's truth about unlocks and code requests. */
  createDaemonStateBlock?(ctx: PartsContext): NonNullable<PipelineDeps["daemonStateBlock"]>;
  /** The `<owner_messages>` block of every turn: the owner's recent messages with their ids, to pass an earlier one on. */
  createOwnerMessagesBlock?(ctx: PartsContext): NonNullable<PipelineDeps["ownerMessagesBlock"]>;
  /**
   * The owner's literal words in the given messages (the same check as the pass-on), so the memory can record a
   * directive with them. Absent = the assistant does not record directives (only the owner, through the CLI).
   */
  createOwnerWordsReader?(
    ctx: PartsContext,
  ): (ids: readonly string[]) => { ok: true; text: string } | { ok: false; reason: string };
  /** Hook of `/cancel` (asynchronous delegations and the pending code request). */
  createCancelHook?(ctx: PartsContext): NonNullable<PipelineDeps["onCancel"]>;
  /** Sweep of orphan approvals at boot (before `store.sweepBoot`). */
  createBootApprovalSweep?(ctx: PartsContext): NonNullable<PipelineDeps["bootApprovalSweep"]>;
  createAudio?(ctx: PartsContext): Pick<AudioPipeline, "transcribeMessage" | "transcribeFile"> | undefined;
  /** Names the owner gave their sessions, vocabulary of the voice correction (cached, synchronous list). */
  transcriptVocabulary?(): readonly string[];
  /** The text is only a loose security code; keeps it out of the voice vocabulary prompt. */
  isLoneCode?(text: string): boolean;
  /** Human gate: `resume` requires it (a dialog on the Mac). Absent = no gate (tests only). */
  gate?: HumanGate;
  /** Pre-approved tools (the T0 list of `tiers.ts`); default: none (everything goes through the permission tool). */
  allowedTools?: readonly string[];
  /** Migrations of the sessions and of other modules, after the memory. */
  extraMigrations?: readonly ModuleMigration[];
  /** Migrations of later modules, after the earlier ones (problem diary). */
  laterMigrations?: readonly ModuleMigration[];
  /** Problem diary (counters, no text); receives the pipeline's facts. */
  createDiary?(ctx: PartsContext): PipelineDeps["diary"];
  /** Binds other modules to the open database (sessions, audio); returns the function that undoes the binding. */
  bindModules?(ctx: PartsContext & { clock: AssistantRuntimeDeps["clock"] }): (() => void) | undefined;
  /**
   * Start of modules that depend on the pipeline already being up (watches). Runs after the `InboxWatcher`; a failure
   * here is logged and does not bring the assistant down.
   */
  afterStart?(ctx: PartsContext): Promise<void>;
  /** The owner's HOME and the parent environment; default: `os.homedir()` and `process.env`. */
  home?: string;
  parentEnv?: NodeJS.ProcessEnv;
  /** Typing indicator (best effort). */
  setTyping?: (state: "composing" | "paused") => Promise<unknown>;
}

/** The fixed instructions, followed by the instructions of the channel the turn came from (when it has any). */
function withExtraInstructions(persona: string, extra: string | undefined): string {
  return extra === undefined || extra === "" ? persona : `${persona}\n\n${extra}`;
}

export function createAssistantRuntimeFactory(
  parts: AssistantParts,
): AssistantRuntimeFactory<AssistantConfig> {
  return (deps) => new AgentRuntime(deps, parts);
}

class AgentRuntime implements AssistantRuntime {
  readonly module: AssistantModuleDescriptor = agentModule as AssistantModuleDescriptor;
  private started = false;
  private stopped = false;
  private store: AgentStoreEx | null = null;
  private pipeline: AgentPipeline | null = null;
  private runner: ClaudeRunner | null = null;
  private watcher: InboxWatcher | null = null;
  private late: LateMessages | null = null;
  private usageWait: UsageWaitResumer | null = null;
  private teardown: (() => void)[] = [];
  private cancelPrune: (() => void) | null = null;
  private partsContext: PartsContext | null = null;
  private webChannel: WebChannelHandle | null = null;

  constructor(
    private readonly deps: AssistantRuntimeDeps<AssistantConfig>,
    private readonly parts: AssistantParts,
  ) {}

  applyLiveSettings(values: Readonly<Record<string, number | null>>): void {
    const registered = new Set<string>(ASSISTANT_SETTING_KEYS);
    for (const [key, value] of Object.entries(values)) {
      if (!registered.has(key)) continue;
      const entry = settingEntry(key);
      // A switch travels as 1 or 0 and lives in the configuration as a boolean.
      setConfigPath(
        this.deps.config,
        "assistant",
        key,
        entry === undefined ? value : settingConfigValue(entry, value),
      );
    }
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    const { deps, parts } = this;
    const config = deps.config;
    const workspaceDir = assistantWorkspaceDir(config, deps.stateDir);
    await mkdir(workspaceDir, { recursive: true, mode: 0o700 });

    const store = new SqliteAgentStore({
      path: join(deps.stateDir, "agent.sqlite"),
      clock: deps.clock,
      onBackupFailed: (error) =>
        deps.logger.error(
          { err: error.message, event: "conversation_tables_backup_failed" },
          "the backup before creating the conversation tables failed; creating them without it",
        ),
      ...(parts.extraMigrations ? { extraMigrations: parts.extraMigrations } : {}),
      ...(parts.laterMigrations ? { laterMigrations: parts.laterMigrations } : {}),
    });
    this.store = store;
    try {
      this.compose(store, workspaceDir);
      const pipeline = this.pipeline as AgentPipeline;
      store.prune();
      this.schedulePrune(store);
      await pipeline.recoverOnBoot();
      // Requests parked for the usage limit before the restart are waited for again.
      this.usageWait?.start();
      // Owner voice notes left without a transcript (failure, dead process, start in the middle) are transcribed
      // again in the background, now and every 15 minutes.
      pipeline.voice.start();
      await (this.watcher as InboxWatcher).start();
      // The chat's routes open only now: a request that arrives finds the pipeline recovered and the inbox running.
      this.webChannel?.start();
      if (parts.afterStart && this.partsContext) {
        await parts
          .afterStart(this.partsContext)
          .catch((error) =>
            deps.logger.error(
              { err: error instanceof Error ? error.message : String(error) },
              "assistant module start failed",
            ),
          );
      }
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.cancelPrune?.();
    this.cancelPrune = null;
    unbindAgent();
    this.watcher?.stop();
    await this.watcher?.flush().catch(() => undefined);
    await this.pipeline?.stop().catch(() => undefined);
    for (const undo of this.teardown.reverse()) {
      try {
        undo();
      } catch (error) {
        this.deps.logger.warn(
          { err: error instanceof Error ? error.message : String(error) },
          "assistant teardown step failed",
        );
      }
    }
    this.teardown = [];
    this.store?.close();
    this.store = null;
  }

  /** Short run, with no tools, untainted, on the fast correction model; the text goes back to the daemon. */
  private startFixRun(prompt: string): { outcome: Promise<{ ok: boolean; text: string }>; cancel(): void } {
    const current = this.pipeline;
    if (!current) return { outcome: Promise.resolve({ ok: false, text: "" }), cancel: () => undefined };
    const config = this.deps.config;
    const handle = current.startDetached({
      prompt,
      kind: "transcript_fix",
      tainted: false,
      noTools: true,
      returnText: true,
      // Fast model and little reasoning; the shape of the answer is checked and the raw text is the fallback.
      model: config.audio.correction.model,
      effort: config.audio.correction.effort,
    });
    return {
      outcome: handle.outcome.then((o) => ({ ok: o.status === "completed", text: o.text ?? "" })),
      cancel: () => handle.cancel(),
    };
  }

  /**
   * One judgment of the content judge: a run WITHOUT tools, ephemeral, untainted, on its own model; the rubric is its only
   * instruction (no persona, no memory, no conversation). Only its text goes back to the judge, which validates it.
   */
  private startJudgeRun(input: {
    prompt: string;
    rubric: string;
    signal: AbortSignal;
  }): Promise<{ ok: true; text: string } | { ok: false }> {
    const current = this.pipeline;
    if (!current) return Promise.resolve({ ok: false });
    const judge = this.deps.config.taintJudge;
    const handle = current.startDetached({
      prompt: input.prompt,
      kind: "taint_judge",
      tainted: false,
      returnText: true,
      quiet: true,
      judgeRubric: input.rubric,
      model: judge.model,
      effort: judge.effort,
    });
    input.signal.addEventListener("abort", () => handle.cancel(), { once: true });
    return handle.outcome
      .then((o) =>
        o.status === "completed" && o.text ? { ok: true as const, text: o.text } : { ok: false as const },
      )
      .catch(() => ({ ok: false as const }));
  }

  // ---- composition -----------------------------------------------------------------------------

  private compose(store: AgentStoreEx, workspaceDir: string): void {
    const { deps, parts } = this;
    const config = deps.config;
    const conversation = new ConversationService({
      store: store.conversation,
      clock: deps.clock,
      logger: { warn: (o, m) => deps.logger.warn(o, m) },
    });
    const ctx: PartsContext = {
      config,
      deps,
      store,
      pipeline: () => this.pipeline,
      runner: () => this.runner,
      conversation,
    };
    this.partsContext = ctx;
    const log = deps.logger;

    // Ledger: every send to the self chat (any actor) is recorded BEFORE the driver.
    this.teardown.push(
      deps.host.registerSelfChatSend((entry) =>
        store.ledger.register({
          messageId: entry.messageId,
          chatJid: entry.chatJid,
          purpose: entry.purpose,
          runId: null,
        }),
      ),
    );
    deps.host.setSelfSendLimiter(new SelfSendRateLimiter(() => config.limits.repliesPerMinute, deps.clock));
    this.teardown.push(() => deps.host.setSelfSendLimiter(null));
    // With the assistant on, only it listens to the self chat; the other sessions receive through the box.
    deps.host.setSelfChatRouted?.(true);
    this.teardown.push(() => deps.host.setSelfChatRouted?.(false));

    // Memory: same file, the module's tables.
    const memoryStore = new SqliteMemoryStore(store.db, {
      clock: deps.clock,
      limits: { maxEntries: config.memory.maxEntries, maxEntryChars: config.memory.maxEntryChars },
    });
    const memoryInjector = new SqliteMemoryInjector(memoryStore);

    // Voice vocabulary (Whisper prompt and corrector terms), with the extraction run in the background.
    const voiceVocabulary = new VoiceVocabulary({
      store: store.vocabulary,
      clock: deps.clock,
      toolNames: FIX_TOOL_NAMES,
      sessionNames: () => parts.transcriptVocabulary?.() ?? [],
      isLoneCode: (text) => parts.isLoneCode?.(text) === true,
      contextTexts: async () => {
        const self = deps.host.selfJid();
        if (self === null) return [];
        const page = await deps.host.listMessages({ chat: self, limit: REFRESH_MESSAGES });
        return page.items
          .filter((m) => !m.deleted && m.text !== null && m.text.trim() !== "")
          .sort((a, b) => a.timestamp - b.timestamp)
          .map((m) => m.text as string);
      },
      memoryBlock: (query) =>
        memoryInjector.build(query, { budgetChars: FIX_MEMORY_BUDGET_CHARS, verifiedOnly: true }).block,
      enabled: () => config.audio.vocabulary.enabled,
      refreshEnabled: () => config.audio.correction.enabled,
      run: (prompt) => this.startFixRun(prompt),
      logger: log,
    });
    ctx.whisperPrompt = () => voiceVocabulary.whisperPrompt();

    const bindExtra = parts.bindModules?.({ ...ctx, clock: deps.clock });
    if (bindExtra) this.teardown.push(bindExtra);

    const reply = parts.createReplySender(ctx);
    const runner = parts.createRunner ? parts.createRunner(ctx) : this.defaultRunner(store);
    this.runner = runner;
    const approvals = parts.createApprovals?.(ctx);
    const replyRouter = parts.createReplyRouter?.(ctx);
    const ownerIntents = parts.createOwnerIntents?.(ctx);
    const panelBlock = parts.createPanelBlock?.(ctx);
    const ownerCards = parts.createOwnerCards?.(ctx);
    const bootApprovalSweep = parts.createBootApprovalSweep?.(ctx);
    const openQuestionsBlock = parts.createOpenQuestionsBlock?.(ctx);
    const daemonStateBlock = parts.createDaemonStateBlock?.(ctx);
    const ownerMessagesBlock = parts.createOwnerMessagesBlock?.(ctx);
    const onCancel = parts.createCancelHook?.(ctx);
    const diary = parts.createDiary?.(ctx);
    const audio = parts.createAudio?.(ctx);
    const runObserver = parts.createRunObserver?.(ctx);

    // Informational alerts (plan usage, replies of the day): said once, never block (see `usage-alerts.ts`).
    const usageAlerts = new UsageAlerts({
      thresholds: () => alertThresholdsOf(config),
      advisor: parts.accountAdvisor,
      runsSince: (since) => store.runs.countSince(since),
      clock: deps.clock,
      timeZone: () => config.timezone,
      memory: new FileAlertMemory(deps.stateDir),
      announce: (text) => this.pipeline?.announceOwner(text) ?? Promise.resolve(),
      logger: log,
    });
    const limiter = new RunLimiter({
      onRunEnded: () => usageAlerts.afterRun(),
      config: () => config.limits,
      runs: store.runs,
      state: store.state,
      backends: new BackendQueue({
        specs: () => config.backends,
        state: store.backends,
        clock: deps.clock,
        registry: parts.accountRegistry,
        identity: parts.accountIdentity,
        advisor: parts.accountAdvisor,
      }),
      clock: deps.clock,
    });
    const pauseFileExists = () => existsSync(join(deps.stateDir, "PAUSE"));
    const guard = new LoopGuard({
      selfJid: () => deps.host.selfJid(),
      ledger: store.ledger,
      replyPrefix: () => config.replyPrefix,
      maxRequestAgeMs: () => config.trigger.maxRequestAgeSec * 1000,
      isKnown: (chat, id) => store.inbox.has(chat, id),
    });
    const policy = new DefaultTriggerPolicy({
      guard,
      isEnabled: () => config.enabled,
      isPaused: () => store.state.get().paused || pauseFileExists(),
      acceptKinds: () => config.trigger.acceptKinds,
      audio: {
        enabled: () => config.audio.enabled && audio !== undefined,
        maxBytes: () => config.audio.maxBytes,
        maxSeconds: () => config.audio.maxSeconds,
      },
    });

    // The independent judge of third-party content (off by default; see docs/SECURITY-MODEL.md).
    let rubric: Promise<Rubric | null> | null = null;
    const taintJudge = new TaintJudge({
      runner: { run: (input) => this.startJudgeRun(input) },
      rubric: () => {
        rubric ??= loadRubric();
        return rubric;
      },
      settings: () => ({
        enabled: config.taintJudge.enabled,
        timeoutMs: config.taintJudge.timeoutSec * 1000,
        maxConcurrent: config.taintJudge.maxConcurrent,
        maxItemsPerTurn: config.taintJudge.maxItemsPerTurn,
        maxChars: config.taintJudge.maxChars,
        cacheMs: config.taintJudge.cacheMinutes * 60_000,
        cacheEntries: config.taintJudge.cacheEntries,
      }),
      now: () => deps.clock.now(),
      logger: log,
    });

    // Voice transcript correction. Only the owner's data goes in (verified notes and their messages from the
    // trusted log); the run has no tools, is ephemeral and untainted, and the text goes back to the daemon, never
    // straight to the owner.
    const transcriptFixer = audio
      ? new TranscriptFixer({
          settings: () => ({
            enabled: config.audio.correction.enabled,
            timeoutMs: config.audio.correction.timeoutSec * 1000,
          }),
          memoryBlock: (raw) =>
            memoryInjector.build(raw, { budgetChars: FIX_MEMORY_BUDGET_CHARS, verifiedOnly: true }).block,
          ownerMessages: () =>
            store.trustedLog
              .recent(deps.clock.now() - HISTORY_MAX_AGE_MS, 80)
              .filter((e) => e.kind === "owner")
              .map((e) => e.text),
          sessionNames: () => parts.transcriptVocabulary?.() ?? [],
          vocabulary: () => voiceVocabulary.correctorTerms(),
          learn: (terms) => voiceVocabulary.learn(terms, "voice"),
          afterCorrection: () => voiceVocabulary.refreshIfDue(),
          run: (prompt) => this.startFixRun(prompt),
          logger: log,
        })
      : undefined;

    const home = parts.home ?? homedir();
    const parentEnv = parts.parentEnv ?? processEnv();
    const usageCommand = config.runner.command;
    const usageProbe =
      parts.usageProbe ??
      createQueueUsageProbe({
        backends: () => config.backends,
        command: usageCommand,
        ...(parts.claudeCommand
          ? { resolveCommand: () => parts.claudeCommand?.() ?? Promise.resolve(null) }
          : {}),
        agentCommand: config.runner.agentCommand,
        home,
        parentEnv,
        stateDir: deps.stateDir,
        clock: deps.clock,
        backendStates: () => store.backends.list(),
        assistantUsage: () => limiter.usage(),
        ...(parts.accountAdvisor ? { advisor: parts.accountAdvisor } : {}),
        ...(parts.nineRouterKeychain ? { nineRouterKeychain: parts.nineRouterKeychain } : {}),
      });
    // Requests wait here while every account is at its usage limit; the pipeline exists only after this.
    const usageWait = new UsageWaitResumer({
      clock: deps.clock,
      logger: log,
      selfJid: () => deps.host.selfJid(),
      messageTtlMs: () => Math.min(Math.max(1, config.inbox.messageTtlHours) * HOUR_MS, LATE_MAX_AGE_MS),
      limiter,
      ...(parts.accountAdvisor
        ? { refreshAdvice: () => parts.accountAdvisor?.refresh() ?? Promise.resolve() }
        : {}),
      pipeline: () => this.pipeline,
      inbox: store.inbox,
      announce: async (text) => {
        await this.pipeline?.announceOwner(text);
      },
    });
    this.usageWait = usageWait;
    this.teardown.push(() => usageWait.stop());
    const pipeline = new AgentPipeline({
      config: () => config,
      usageWait,
      ...(parts.accountAdvisor
        ? { refreshAdvice: () => parts.accountAdvisor?.refresh() ?? Promise.resolve() }
        : {}),
      usageProbe,
      ...(parts.language ? { language: parts.language } : {}),
      store,
      conversation,
      host: {
        selfJid: () => deps.host.selfJid(),
        getMessageContext: (input) => deps.host.getMessageContext(input),
        downloadMedia: (input) => deps.host.downloadMedia(input),
      },
      policy,
      runner,
      reply,
      runTokens: deps.runTokens,
      limiter,
      clock: deps.clock,
      logger: log,
      workspaceDir,
      ...(parts.conversationInstructions
        ? { conversationInstructions: (id: ConversationId) => parts.conversationInstructions?.(id) ?? null }
        : {}),
      buildLaunch: (_runId, token, launchOptions) =>
        launchOptions?.group
          ? {
              profile: buildGroupProfile({
                home,
                stateDir: deps.stateDir,
                parentEnv,
                model: launchOptions.model ?? config.runner.model,
                effort: launchOptions.effort ?? config.runner.effort,
                fallbackModel: config.runner.fallbackModel,
                appendSystemPrompt: groupAssistantPersona(
                  launchOptions.groupBrowser === true,
                  launchOptions.groupList === true,
                ),
                accountDirs: accountConfigDirs(config.backends),
                ...(launchOptions.groupBrowser ? { browser: true } : {}),
                ...(launchOptions.groupList ? { list: true } : {}),
              }),
              mcpConfig: undefined,
            }
          : {
              profile: buildAssistantProfile({
                home,
                stateDir: deps.stateDir,
                parentEnv,
                model: launchOptions?.model ?? config.runner.model,
                effort: launchOptions?.effort ?? config.runner.effort,
                fallbackModel: config.runner.fallbackModel,
                workspaceDir,
                builtinTools: launchOptions?.noTools ? [] : config.runner.builtinTools,
                allowBash: launchOptions?.noTools ? false : config.runner.allowBash,
                allowedTools: [...(parts.allowedTools ?? []), ...(parts.ccaServer?.() ? CCA_READ_TOOLS : [])],
                appendSystemPrompt:
                  launchOptions?.judgeRubric ??
                  withExtraInstructions(
                    assistantPersona({ ccaAccounts: parts.ccaServer?.() != null }),
                    launchOptions?.extraInstructions,
                  ),
                permissionMode: config.runner.permissionMode,
                accountDirs: accountConfigDirs(config.backends),
                ...(launchOptions?.ephemeral ? { ephemeral: true } : {}),
              }),
              ...(parts.permissionServer
                ? {
                    permissionServer: {
                      ...parts.permissionServer,
                      env: {
                        ...parts.permissionServer.env,
                        ...parts.permissionEnv?.(config),
                        WA_RUN_TOKEN: token,
                        WA_AGENT_HOME: deps.stateDir,
                      },
                    },
                  }
                : {}),
              mcpConfig: launchOptions?.noTools
                ? undefined
                : {
                    wa: {
                      command: parts.mcpServer.command,
                      args: [...parts.mcpServer.args, "--profile", "assistant"],
                      // The run token goes through the environment (never argv) and the child finds the socket via WA_AGENT_HOME.
                      env: { WA_RUN_TOKEN: token, WA_AGENT_HOME: deps.stateDir },
                    },
                    ...(parts.ccaServer?.()
                      ? { cca: { env: {}, ...(parts.ccaServer() as { command: string; args: string[] }) } }
                      : {}),
                  },
            },
      ...(audio ? { audio } : {}),
      ...(transcriptFixer ? { transcriptFixer } : {}),
      taintJudge,
      ...(runObserver ? { runObserver } : {}),
      memoryInjector,
      ...(approvals ? { approvals } : {}),
      ...(replyRouter ? { replyRouter } : {}),
      ...(ownerIntents ? { ownerIntents } : {}),
      ...(ownerCards ? { ownerCards } : {}),
      ...(parts.lateCards ? { lateCards: parts.lateCards } : {}),
      ...(bootApprovalSweep ? { bootApprovalSweep } : {}),
      ...(openQuestionsBlock ? { openQuestionsBlock } : {}),
      ...(daemonStateBlock ? { daemonStateBlock } : {}),
      ...(ownerMessagesBlock ? { ownerMessagesBlock } : {}),
      topicsBlock: ({ now }) => buildTopicsBlockResult(store.topics, now),
      ...(panelBlock ? { panelBlock } : {}),
      ...(onCancel ? { onCancel } : {}),
      ...(diary ? { diary } : {}),
      resumeGuard: async (source) => {
        await parts.gate?.require(
          "assistant.enable",
          {
            operation: t("agentRuntime.runtime.resumeOperation"),
            source: source === "cli" ? "wa agent resume" : "self chat /resume",
          },
          source === "cli" ? "cli" : "unknown",
        );
      },
      pauseFileExists,
      ...(parts.setTyping ? { setTyping: parts.setTyping } : {}),
    });
    this.pipeline = pipeline;

    // The memory must know whether the run read third-party content (writes become "unverified").
    const ownerWords = parts.createOwnerWordsReader?.(ctx);
    bindMemory({
      store: memoryStore,
      ...(parts.gate ? { gate: parts.gate } : {}),
      isRunTainted: (runId) => pipeline.isRunTainted(runId),
      markRunTainted: (runId) => pipeline.markRunTainted(runId),
      // A directive only with the owner's words and never with the shape of a secret (the reply redactor's patterns).
      ...(ownerWords ? { ownerWords } : {}),
      sawUnverifiedContext: (runId) => pipeline.sawUnverifiedContext(runId),
      // The owner's messages that started the run, from the daemon's record: a turn that read third-party content may
      // still save a directive made only of his literal words of this turn (`ownerQuote`).
      currentTurnOwnerIds: (runId) => store.runs.get(runId)?.inboxIds ?? [],
      looksSecret: (text) => defaultRedactor.redact(text).redactions > 0,
    });
    this.teardown.push(() => unbindMemory());
    // The same applies to the working-memory subjects (provenance of the write and of the read).
    bindTopics({
      store: store.topics,
      isRunTainted: (runId) => pipeline.isRunTainted(runId),
      markRunTainted: (runId) => pipeline.markRunTainted(runId),
    });
    this.teardown.push(() => unbindTopics());

    this.late = new LateMessages({
      clock: deps.clock,
      logger: log,
      mode: () => config.lateMessages,
      pipeline,
    });
    this.teardown.push(() => this.late?.stop());
    this.watcher = new InboxWatcher({
      host: deps.host,
      pipeline,
      late: this.late,
      store,
      clock: deps.clock,
      logger: log,
      maxRequestAgeMs: () => config.trigger.maxRequestAgeSec * 1000,
    });

    bindAgent(this.api(store, pipeline));

    // The panel chat's way into the pipeline. The web channel module reaches it through the late binding; it is on
    // only while this runtime runs (the module itself checks `assistant.webChannel.enabled`).
    const gateHost = parts.webGate?.() ?? null;
    let webTurn: WebTurn | null = null;
    const webGate = gateHost
      ? new WebGate({
          gate: gateHost.gate,
          maxAttempts: gateHost.maxAttempts,
          clock: deps.clock,
          runningTurn: () => pipeline.webQueue().running,
          reasonOf: gateHost.reasonOf,
          dispatch: gateHost.dispatch,
          onEvent: (event) => webTurn?.enqueueGateCard(event),
        })
      : null;
    const chatFiles = parts.createChatFiles?.({
      stores: store,
      clock: deps.clock,
      logger: log,
      config: () => config.webChannel,
      selfJid: () => deps.host.selfJid(),
    });
    const port = new WebTurn({
      pipeline,
      approvals: approvals ?? null,
      gate: webGate,
      conversations: store.conversations,
      files: chatFiles ?? null,
      clock: deps.clock,
      config: () => config,
      skillDirs: () =>
        config.webChannel.skillDirs.length > 0
          ? config.webChannel.skillDirs
          : [join(sessionsWorkDir(config, deps.stateDir), ".claude", "skills")],
    });
    webTurn = port;
    bindWebChannelHost({ turn: port, registerChannel: (adapter) => port.registerChannel(adapter) });
    this.teardown.push(() => {
      bindWebChannelHost(null);
      webGate?.stop();
    });
    const webChannel =
      parts.createWebChannel && chatFiles
        ? parts.createWebChannel({
            stores: store,
            turns: port,
            registry: {
              register: (adapter) => port.registerChannel(adapter),
              get: (id) => pipeline.channelFor(id),
            },
            config: () => config.webChannel,
            clock: deps.clock,
            logger: log,
            isTurnTainted: (turnId) => pipeline.isTurnTainted(turnId),
            files: chatFiles,
          })
        : null;
    this.webChannel = webChannel;
    // After the pipeline stopped: its approvals are already cancelled, so unregistering the adapter sends nothing to WhatsApp.
    if (webChannel) this.teardown.push(() => webChannel.stop());
  }

  private defaultRunner(store: AgentStoreEx): ClaudeRunner {
    const command = this.deps.config.runner.command;
    if (command === null) {
      throw new WaError(
        "INVALID_INPUT",
        "assistant.runner.command is not set. Set the absolute path of `claude` (wa install resolves it).",
      );
    }
    const agentCommand = this.deps.config.runner.agentCommand;
    return createClaudeCliRouter({
      specs: () => this.deps.config.backends,
      state: store.backends,
      clock: this.deps.clock,
      runner: {
        command,
        clock: this.deps.clock,
        ...(this.parts.permissionServer ? { permissionServer: this.parts.permissionServer } : {}),
      },
      agentCommand,
      registry: this.parts.accountRegistry,
      identity: this.parts.accountIdentity,
      advisor: this.parts.accountAdvisor,
      providersDir: join(this.deps.stateDir, "providers"),
    });
  }

  /** Daily retention together with the pruning of raw messages. */
  private schedulePrune(store: AgentStoreEx): void {
    const tick = () => {
      try {
        store.prune();
      } catch (error) {
        this.deps.logger.warn(
          { err: error instanceof Error ? error.message : String(error) },
          "assistant prune failed",
        );
      }
      this.cancelPrune = this.deps.clock.setTimer(tick, DAY_MS);
    };
    this.cancelPrune = this.deps.clock.setTimer(tick, DAY_MS);
  }

  // ---- RPC surface -----------------------------------------------------------------------------

  private api(store: AgentStoreEx, pipeline: AgentPipeline): AgentRuntimeApi {
    const { deps } = this;
    return {
      agentStatus: async (): Promise<AgentStatus> => pipeline.status(),
      agentPause: async (input) => {
        pipeline.pause(input.reason?.trim() || t("agentRuntime.runtime.pausedFromCli"));
        return { paused: true };
      },
      agentResume: async () => {
        await pipeline.resume("cli");
        return { paused: false };
      },
      agentKill: async () => pipeline.kill(),
      agentCatchUp: async (input) => {
        const report = await pipeline.recoverLate(
          input.sinceMs === undefined ? {} : { since: input.sinceMs },
        );
        return { ran: report.ran, skipped: report.skipped.length };
      },
      agentRuns: async (input): Promise<RunRecord[]> => store.runs.list(input?.limit ?? DEFAULT_LIST_LIMIT),
      agentTurnStats: async (input) => ({ turns: store.runs.turnStatsBetween(input.since, input.until) }),
      // Trace per run (tools, duration, reply sent), with no message content.
      agentTraces: async (input): Promise<RunTrace[]> => {
        const limit = input?.limit ?? DEFAULT_LIST_LIMIT;
        const runId = input?.runId?.trim();
        const runs =
          runId === undefined || runId === ""
            ? store.runs.listSince(input?.sinceMs ?? 0, limit)
            : runId === "last"
              ? store.runs.list(1)
              : [store.runs.get(runId)].filter((r): r is RunRecord => r !== null);
        return runs.map((r) =>
          buildRunTrace(r, store.runs.toolsOf(r.runId), store.runs.replyPartsOf(r.runId)),
        );
      },
      agentApprovals: async (input): Promise<ApprovalRecord[]> =>
        store.approvals.list(input?.limit ?? DEFAULT_LIST_LIMIT),
      agentSimulate: async (input: SimulateInput): Promise<SimulateResult> => {
        const self = deps.host.selfJid();
        if (self === null)
          throw new WaError("NOT_CONNECTED", "WhatsApp is not connected yet; cannot simulate.");
        const now = deps.clock.now();
        const messageId = input.messageId ?? `sim:${randomUUID()}`;
        const audio = input.audioPath !== undefined;
        const candidate: InboundCandidate = {
          messageId,
          chatJid: self,
          seq: 0,
          timestamp: now - (input.ageSec ?? 0) * 1000,
          receivedAt: now,
          fromMe: true,
          kind: audio ? "voice" : "text",
          text: input.text ?? null,
          forwarded: input.forwarded ?? false,
          quotedMessageId: null,
          media: audio
            ? {
                mimetype: null,
                fileName: null,
                sizeBytes: null,
                durationSeconds: null,
                localPath: input.audioPath ?? null,
              }
            : null,
          source: "simulated",
          conversationId: "whatsapp",
        };
        const capture = input.replyMode === "capture" ? [] : undefined;
        const result = pipeline.ingest(candidate, {
          ...(input.audioPath ? { audioPath: input.audioPath } : {}),
          ...(capture ? { capture } : {}),
        });
        // The panel asks not to wait: the decision is already known and the run goes on in the background.
        if (input.wait !== false) await result.done;
        const row = store.inbox.get(self, messageId);
        return {
          decision: result.decision,
          messageId,
          runId: row?.runId ?? null,
          ...(capture ? { captured: capture } : {}),
        };
      },
    };
  }
}
