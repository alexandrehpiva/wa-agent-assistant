/**
 * Daemon composition root: paths, config, log, store, driver, policy, service and server.
 * `startDaemon` is testable (injectable driver); `runDaemon` wires signals and keeps the process alive.
 */

import { randomBytes } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SettingChangeValue } from "@wa-agent/contracts";
import { bareToolName, TIER_TABLE } from "../agent/approvals/tiers.js";
import { diffConfigs } from "../agent/human-gate/config-diff.js";
import { publishGateDenial } from "../agent/human-gate/denial-feed.js";
import {
  type ConfigHumanGate,
  createHumanGate,
  currentCallHasNoTerminal,
  type EffectiveConfig,
  needsAuthenticatorCode,
  OPEN_CARD_REQUESTER,
  OsascriptPresence,
  runWithGateCode,
} from "../agent/human-gate/index.js";
import { type AssistantParts, createAssistantRuntimeFactory } from "../agent/runtime.js";
import { detectMcpLaunch } from "../cli/mcp-config.js";
import {
  type AssistantRuntime,
  type AssistantRuntimeFactory,
  type HumanPresencePort,
  systemClock,
} from "../core/agent-ports.js";
import type { RawMessageStore, WaDriver } from "../core/driver.js";
import { EnvKey, processEnv, readEnv } from "../core/env.js";
import type { EphemeralSecretLedger } from "../core/ephemeral-secret.js";
import { maskJid } from "../core/log-redaction.js";
import type { Store } from "../core/store.js";
import { type ActorKind, type PolicyConfig, WaError } from "../core/types.js";
import { t } from "../i18n/index.js";
import { DAEMON_MODULES } from "../modules.js";
import { OwnerChannel } from "../owner-channel/channel.js";
import type { OwnerRequestSink } from "../panel/owner-request-mirror.js";
import { createPanelOwnerRequestSink } from "../panel/owner-request-sink.js";
import {
  type AssistantConfig,
  type BackendSpec,
  defaultAssistantConfig,
  defaultPolicyConfig,
  parseAssistantConfig,
} from "../policy/index.js";
import type { SeedKeychain } from "../secrets/keychain.js";
import { createSeedStore, secretBackendOptions } from "../secrets/secret-backends.js";
import {
  createEphemeralSecretReaper,
  createEphemeralSecretSender,
  type EphemeralSecretReaper,
} from "../service/ephemeral-secret-reaper.js";
import type { Logger } from "../service/ports.js";
import { type SecretScrubLedger, WaService } from "../service/wa-service.js";
import type { ProcessProbe } from "../sessions/delegation-manager.js";
import { bindSettings } from "../settings/module.js";
import { SettingsService } from "../settings/service.js";
import { SqliteStore } from "../store/sqlite-store.js";
import type { ProcessKiller } from "../unlock/service.js";
import { bindDaemonAdmin } from "./admin-module.js";
import { approvedConfigPath, loadApprovedConfig, saveApprovedConfig } from "./approved-config.js";
import {
  type AssistantPartsOptions,
  appendAuditBestEffort,
  createAssistantComposition,
  EMPTY_KEYCHAIN,
} from "./assistant-parts.js";
import { raiseBootEscalation } from "./boot-escalation.js";
import {
  type DaemonConfig,
  loadDaemonConfig,
  mergePolicyPatch,
  type PolicyPatch,
  saveAssistantAcceptedWarnings,
  saveAssistantEnabled,
  saveAssistantGroups,
  saveAssistantInboxOpenSessions,
  saveAssistantWebChannel,
  savePolicyConfig,
} from "./config.js";
import {
  ConnectionWatchdog,
  DEFAULT_WATCHDOG,
  parseWatchdogCarry,
  WATCHDOG_TICK_MS,
  type WatchdogOptions,
  watchdogNotice,
} from "./connection-watchdog.js";
import { createEnginePolicy } from "./engine-policy.js";
import { createGateAuthenticator, GateCodeBridge } from "./gate-code.js";
import { createDeniedRequestMemory } from "./gate-denied-requests.js";
import { applyLanguage } from "./language-config.js";
import { acquireDaemonLock } from "./lock.js";
import { createDaemonLogger } from "./logging.js";
import { type LoopLagMonitor, startLoopLagMonitor } from "./loop-lag.js";
import { openListAlreadyApplied } from "./open-list-stale.js";
import { notifyOwnerOs } from "./os-notify.js";
import { type DaemonPaths, ensureStateDirs, resolveDaemonPaths, restrictFile } from "./paths.js";
import { ReloadablePolicy } from "./reloadable-policy.js";
import { RunTokenRegistry } from "./run-tokens.js";
import { createDaemonServer } from "./server.js";
import { type OpenSessionStore, openSessionStore } from "./session-store.js";
import {
  createSettingsDeps,
  createSettingUpdater,
  type SettingsPartsOptions,
  type SettingUpdateResult,
} from "./settings-parts.js";
import { VaultBridge } from "./vault-bridge.js";
import { socketConnector, type VaultConnector } from "./vault-link.js";

/** Gate outcomes the owner sees as a refusal (they go to the problem journal). */
const GATE_DENIAL_OUTCOMES: ReadonlySet<string> = new Set([
  "denied",
  "timeout",
  "unavailable",
  "assistant-denied",
  "rate-limited",
]);

export interface StartDaemonOptions {
  homeDir?: string;
  /** Replaces the driver (tests). Default: `BaileysDriver` with the session in `<state>/auth`. */
  driver?: WaDriver;
  /** Replaces the store (tests). Default: SQLite in `<state>/db.sqlite`. */
  store?: Store;
  /** Do not start the driver (server tests). */
  autoStartDriver?: boolean;
  /** Avoids writing `daemon.log` (tests). */
  logger?: Logger;
  /**
   * Factory of the assistant runtime, used only when `assistant.enabled` is true. Without a factory (this version
   * does not ship the runtime yet), the daemon logs an error and goes on without an assistant: it never fails to start because of it.
   */
  assistantRuntimeFactory?: AssistantRuntimeFactory<AssistantConfig>;
  /** Called when `POST /admin/shutdown` asks for shutdown (the process owner decides how to stop). */
  onShutdownRequest?: () => void;
  /**
   * The connection watchdog asks for a new process (WhatsApp down for too long). Without this the watchdog only notifies.
   * `runDaemon` stops everything and exits with a non-zero code so launchd starts another process.
   */
  onRestartRequest?: () => void;
  /** Connection watchdog: timings (tests) or `false` to disable. Default: `DEFAULT_WATCHDOG`. */
  watchdog?: WatchdogOptions | false;
  /** Notice outside WhatsApp (default: macOS notification). */
  notify?: (title: string, body: string) => void;
  /**
   * Human presence of the gate (dialog on the Mac). Default: `OsascriptPresence`; under Vitest the default is
   * "unavailable" (denies), so a test never opens a real dialog.
   */
  humanPresence?: HumanPresencePort;
  /** Test: validity of the gate code request over WhatsApp (default 10 minutes). */
  gateCodeValidityMs?: number;
  /** Test: how to talk to the credential vault (default: the agent-vault socket; under test, disabled). */
  vaultConnector?: VaultConnector;
  /**
   * Path of the owner channel socket, where local programs (such as the Teams CLI) ask for codes over
   * WhatsApp. Production default: `~/.owner-channel/owner-channel.sock`; under test, disabled.
   */
  ownerChannelSocket?: string;
  /**
   * Where what waits for the owner is also told: the panel, as an urgent notification (WhatsApp does not notify a message he
   * sent to himself). Production default: the installed panel, if any; under test, disabled.
   */
  ownerRequestSink?: OwnerRequestSink;
  /** Test: forces the popup channel on (or off) without going through `policy.humanGateMacDialog`. */
  macDialog?: boolean;
  /** Test: how long the startup escalation waits for WhatsApp before asking for the code (default 180 s). */
  escalationReadyTimeoutMs?: number;
  /** Adjusts the real assistant parts (tests swap the runner, audio, etc.). */
  assistantParts?: (base: AssistantParts) => AssistantParts;
  /** How to launch `wa-mcp` (default: `detectMcpLaunch`). */
  mcpLaunch?: { command: string; args: string[] };
  /** The owner's HOME (default: `os.homedir()`); not to be confused with `homeDir` (the state directory). */
  userHome?: string;
  /** TOTP seed (default: macOS Keychain; under Vitest, an empty Keychain). */
  keychain?: SeedKeychain;
  /** Heartbeat interval of the server's long calls (tests). */
  heartbeatMs?: number;
  /** Signal to the process group of an unlocked run (tests inject a fake). */
  processKiller?: ProcessKiller;
  processProbe?: ProcessProbe;
  /** Runs the WhatsApp restart argv without a shell (tests inject; default detached `spawn`). */
  spawnDetached?: (argv: readonly string[]) => void;
  /** How to launch the sessions' browser server (tests inject; default: local install or pinned `npx`). */
  browserLauncher?: AssistantPartsOptions["browserLauncher"];
  /** Interval of the assistant's periodic maintenance (resends, inbox sweep); tests shorten it. */
  retryNotRelayedMs?: number;
}

/** Presence that denies everything: default of `startDaemon` (production injects the real dialog in `runDaemon`). */
const UNAVAILABLE_PRESENCE: HumanPresencePort = { confirm: async () => "unavailable" };

/** Real dependencies of the production process: Keychain, macOS dialog, vault and Notification Center. */
function productionDefaults(
  userHome: string = homedir(),
  homeDir?: string,
): Pick<
  StartDaemonOptions,
  "keychain" | "humanPresence" | "vaultConnector" | "ownerChannelSocket" | "notify" | "ownerRequestSink"
> {
  const vaultSocket = readEnv(EnvKey.AgentVaultSocket) ?? join(userHome, ".agent-vault", "agent-vault.sock");
  return {
    keychain: createSeedStore(secretBackendOptions(resolveDaemonPaths({ homeDir }).stateDir)),
    humanPresence: new OsascriptPresence(),
    vaultConnector: socketConnector(vaultSocket),
    ownerChannelSocket:
      readEnv(EnvKey.OwnerChannelSocket) ?? join(userHome, ".owner-channel", "owner-channel.sock"),
    notify: (title, body) => void notifyOwnerOs(title, body),
    ownerRequestSink: createPanelOwnerRequestSink(),
  };
}

function hasEphemeralLedger(store: Store): store is Store & EphemeralSecretLedger {
  return typeof (store as Partial<EphemeralSecretLedger>).hasEphemeralSecret === "function";
}

function newSelfMessageId(): string {
  return `3EB0${randomBytes(16).toString("hex").toUpperCase()}`;
}

/** Interval of the daily pruning of the engine's originals outside the retention window. */
const RAW_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** `Store` -> `RawMessageStore` adapter: the driver does not know the store, only this port. */
export function toRawMessageStore(store: Store): RawMessageStore {
  return {
    put: (chatJid, id, raw, timestampMs, owner) => store.putRaw(chatJid, id, raw, timestampMs, owner),
    get: (chatJid, id) => store.getRaw(chatJid, id),
    delete: (chatJid, id) => store.deleteRaw(chatJid, id),
  };
}

export interface DaemonHandle {
  paths: DaemonPaths;
  service: WaService;
  logger: Logger;
  /** Assistant runtime when enabled and created; `null` otherwise (changes with enable/disable). */
  readonly assistant: AssistantRuntime | null;
  /** Rereads config.json and applies the new policy (an escalation goes through the human gate). */
  reloadConfig(claimedActor?: ActorKind | "unknown"): Promise<PolicyConfig>;
  /** Resolves when the asynchronous code request of the startup escalation (if any) reaches an outcome. */
  whenEscalationSettled(): Promise<void>;
  /** Stops the driver (without deleting the session), closes server and store, removes socket and pid. */
  stop(): Promise<void>;
}

export async function startDaemon(options: StartDaemonOptions = {}): Promise<DaemonHandle> {
  const paths = resolveDaemonPaths({ homeDir: options.homeDir });
  await ensureStateDirs(paths);
  const lock = await acquireDaemonLock(paths);
  const fileLogger = options.logger ? null : await createDaemonLogger(paths.logPath);
  const logger: Logger = options.logger ?? (fileLogger as NonNullable<typeof fileLogger>).logger;

  let store: Store | undefined;
  let session: OpenSessionStore | null = null;
  let service: WaService | undefined;
  let ephemeralReaper: EphemeralSecretReaper | null = null;
  let stopReaper: () => void = () => undefined;
  let server: ReturnType<typeof createDaemonServer> | undefined;
  let pruneTimer: NodeJS.Timeout | undefined;
  let watchdogTimer: NodeJS.Timeout | undefined;
  let loopLag: LoopLagMonitor | undefined;
  let assistant: AssistantRuntime | null = null;
  try {
    const loaded = await loadDaemonConfig(paths);
    applyLanguage(loaded.language);
    const initial = loaded.policy;
    let assistantConfig = loaded.assistant;
    store =
      options.store ??
      new SqliteStore(paths.dbPath, {
        onIdConflict: (event) =>
          logger.warn(
            { kind: event.kind, chat: maskJid(event.chatJid) },
            "ignored a message id reused by another sender; the original was kept",
          ),
      });
    if (!options.store) await restrictFile(paths.dbPath);
    const openStore = store;
    let driver = options.driver;
    if (!driver) {
      const { BaileysDriver } = await import("../driver/baileys-driver.js");
      // With `auth.sqlite` the session comes from the encrypted database; without it, from the `auth/` folder as before.
      session = openSessionStore(paths.stateDir, paths.authDir);
      if (session && session.leftoverFolderFiles > 0)
        logger.warn(
          { files: session.leftoverFolderFiles },
          "auth.sqlite is in use but auth/ still has files; they are ignored",
        );
      driver = new BaileysDriver({
        authDir: paths.authDir,
        mediaDir: paths.mediaDir,
        versionStatePath: join(paths.stateDir, "wa-version.json"),
        rawStore: toRawMessageStore(openStore),
        logger: fileLogger?.logger,
        ...(session ? { authStore: session.store } : {}),
      });
    }
    const defaultTierOf = (tool: string) => TIER_TABLE[bareToolName(tool)]?.tier;
    const userHome = options.userHome ?? homedir();
    const parentEnv = processEnv();

    // Effective config and approved baseline. Without a snapshot, the current one becomes the baseline (first start).
    const approvedPath = approvedConfigPath(paths.stateDir);
    const stored = await loadApprovedConfig(approvedPath, paths.stateDir);
    let approved: EffectiveConfig | null = stored.status === "ok" ? stored.config : null;
    // Fail-closed baseline: product defaults with the gate always on `dialog`, used when the
    // baseline disappeared with the assistant already enabled or was corrupted.
    const closedBaseline: EffectiveConfig = {
      policy: { ...defaultPolicyConfig(paths.stateDir), humanGate: "dialog" },
      assistant: defaultAssistantConfig(),
    };
    let candidate: EffectiveConfig = { policy: initial, assistant: assistantConfig };

    let wa: WaService | undefined;
    let stopping = false;
    let escalationRun: Promise<void> = Promise.resolve();
    // Default gate channel: the authenticator app code (terminal or WhatsApp). The macOS popup is optional.
    const gateBridge = new GateCodeBridge({
      now: () => systemClock.now(),
      ...(options.gateCodeValidityMs ? { validityMs: options.gateCodeValidityMs } : {}),
    });
    // Credential vault: on by code. Without the agent-vault socket, the bridge just waits.
    const vaultConnector = options.vaultConnector;
    const vaultBridge = vaultConnector
      ? new VaultBridge({ connect: vaultConnector, now: () => systemClock.now(), logger })
      : undefined;
    // Owner channel: local socket where the owner's programs ask for a code over WhatsApp. Listens only with the assistant on.
    const ownerChannel = options.ownerChannelSocket
      ? new OwnerChannel({ socketPath: options.ownerChannelSocket, now: () => systemClock.now(), logger })
      : undefined;
    const gateAuthenticator = createGateAuthenticator({
      stateDir: paths.stateDir,
      keychain: options.keychain ?? EMPTY_KEYCHAIN,
      bridge: gateBridge,
      clock: () => systemClock.now(),
      logger: { warn: (o, m) => logger.warn(o, m ?? "gate terminal code") },
    });
    const useMacDialog = (): boolean =>
      options.macDialog ?? (approved ?? closedBaseline).policy.humanGateMacDialog;
    const gate: ConfigHumanGate = createHumanGate({
      presence: options.humanPresence ?? UNAVAILABLE_PRESENCE,
      authenticator: gateAuthenticator,
      // Read from the approved baseline (never from disk): turning the popup on is loosening, and the change asks for the code.
      macDialog: useMacDialog,
      clock: systemClock,
      // Time zone of the owner from the approved baseline (the dialog time is shown to them).
      timeZone: () => (approved ?? closedBaseline).assistant.timezone,
      // The mode comes from the approved baseline, never from disk: `humanGate: "off"` edited in the file does not
      // turn off the dialog of the very change that turns it off.
      getMode: () => (approved ?? closedBaseline).policy.humanGate,
      audit: (decision) => {
        try {
          openStore.appendAudit({
            at: decision.at,
            action: `gate_${decision.action}`,
            chatJid: null,
            actor: decision.claimedActor === "unknown" ? "daemon" : decision.claimedActor,
            outcome: decision.outcome === "approved" ? "ok" : "denied",
            detail: decision.outcome,
          });
          if (decision.outcome !== "approved" && GATE_DENIAL_OUTCOMES.has(decision.outcome))
            publishGateDenial({ action: decision.action, at: decision.at });
        } catch (error) {
          logger.error({ err: error instanceof Error ? error.message : String(error) }, "gate audit failed");
        }
      },
      notify: (text) => {
        wa?.sendSelfText({
          text,
          messageId: newSelfMessageId(),
          purpose: "notice",
        }).catch(() => logger.warn({}, "could not deliver the human gate notice to the self chat"));
      },
      diffOptions: { defaultTierOf },
      // Terminal-less command request: address-book name in the phrase, memory of refusals for 24 hours.
      recipientName: (entry) => savedContactName(openStore, entry),
      deniedRequests: createDeniedRequestMemory(paths.stateDir, () => systemClock.now()),
    });

    // Startup escalation: startup NEVER waits for approval. A disk config looser than the approved one: starts with
    // the approved (strictest) one and the code request goes out afterwards, asynchronously.
    // Without a baseline with the assistant already enabled, or with a corrupted baseline, the comparison is against
    // the closed defaults.
    // On the first start with the assistant disabled the rest of the configuration becomes the baseline, but the
    // account queue does not: it is compared with the default queue (only `~/.claude`), and an extra account asks for the code like any escalation.
    let currentPolicy = initial;
    const mustProveBaseline =
      stored.status === "corrupt" || (stored.status === "missing" && assistantConfig.enabled);
    const baseline: EffectiveConfig =
      approved ??
      (mustProveBaseline
        ? closedBaseline
        : {
            ...candidate,
            assistant: { ...candidate.assistant, backends: closedBaseline.assistant.backends },
          });
    let pendingEscalation: { baseline: EffectiveConfig; proposed: EffectiveConfig } | null = null;
    const bootDiff = diffConfigs(baseline, candidate, { defaultTierOf });
    if (bootDiff.requiresGate) {
      logger.warn(
        { baseline: stored.status },
        "config.json escalates the approved configuration; starting with the approved one and asking the owner for the authenticator code",
      );
      pendingEscalation = { baseline, proposed: candidate };
      approved = baseline;
      candidate = baseline;
      currentPolicy = baseline.policy;
      assistantConfig = baseline.assistant;
    } else {
      // Stricter or neutral: passes without asking for anything and becomes the new baseline.
      approved = candidate;
    }
    await saveApprovedConfig(approvedPath, approved);

    const ephemeralLedger = hasEphemeralLedger(openStore) ? openStore : undefined;
    const policy = new ReloadablePolicy((config) => createEnginePolicy(config, openStore), currentPolicy);
    wa = new WaService({
      driver,
      store: openStore,
      policy,
      paths: { stateDir: paths.stateDir, mediaDir: paths.mediaDir, qrPngPath: paths.qrPngPath },
      logger,
      humanGate: gate,
      // Store's sweep ledger (only ids and state): without it, redelivery of a message with a code is not recognized.
      scrubLedger: openStore as unknown as SecretScrubLedger,
      // Ledger of the temporary secret messages (ids and times only); a store without it (a test fake) turns the feature off.
      ...(ephemeralLedger ? { ephemeralLedger } : {}),
    });
    const host = wa;
    service = host;
    // Deletes the temporary secret messages for everyone once they expire; the schedule is in the ledger, so it survives a restart.
    ephemeralReaper = ephemeralLedger
      ? createEphemeralSecretReaper({
          ledger: ephemeralLedger,
          clock: systemClock,
          revoke: (messageId) => host.revokeOwnSelfMessage(messageId),
          notifyOwner: (text) =>
            host.sendSelfText({ text, messageId: newSelfMessageId(), purpose: "notice" }),
          audit: (event) =>
            appendAuditBestEffort(openStore, logger, {
              at: systemClock.now(),
              action: event.event,
              chatJid: null,
              actor: "daemon",
              outcome: event.event === "secret_link_delete_failed" ? "error" : "ok",
              detail: [
                `session=${(event.sessionId ?? "unknown").slice(0, 8)}`,
                "attempts" in event ? `attempts=${event.attempts}` : undefined,
                "final" in event && event.final ? "final=true" : undefined,
              ]
                .filter((part): part is string => part !== undefined)
                .join(" "),
            }),
          log: (line) => logger.warn({}, line),
        })
      : null;
    const reaperHandle = ephemeralReaper;
    const secretLinkSender =
      reaperHandle && ephemeralLedger
        ? createEphemeralSecretSender({
            wa: host,
            ledger: ephemeralLedger,
            reaper: reaperHandle,
            clock: systemClock,
            newMessageId: newSelfMessageId,
          })
        : null;
    const unsubscribeReaper = reaperHandle
      ? driver.onEvent((event) => {
          if (event.type === "connection" && event.state === "connected") {
            reaperHandle.resume({ retryNow: true });
          }
        })
      : null;
    stopReaper = () => {
      unsubscribeReaper?.();
      reaperHandle?.dispose();
    };

    // Assistant: only exists with `assistant.enabled`. A failure creating it is isolated (WhatsApp keeps working).
    const runTokens = new RunTokenRegistry();
    // List of sessions the daemon may open in VS Code, read live; `updateOpenList` is wired below.
    let updateOpenList: (requested: string[]) => Promise<{ openSessions: string[] }> = async () => {
      throw new WaError("INTERNAL", "The open list is not ready yet.");
    };
    const composition = createAssistantComposition({
      wa: host,
      driver,
      store: openStore,
      stateDir: paths.stateDir,
      mediaDir: paths.mediaDir,
      home: userHome,
      parentEnv,
      mcpLaunch: options.mcpLaunch ?? pickLaunch(detectMcpLaunch(import.meta.url)),
      logger,
      humanGate: gate,
      gateCode: gateBridge,
      ...(vaultBridge ? { vaultBridge } : {}),
      ...(ownerChannel ? { ownerChannel } : {}),
      ...(options.ownerRequestSink ? { ownerRequestSink: options.ownerRequestSink } : {}),
      ...(secretLinkSender ? { secretLinkSender } : {}),
      openList: {
        current: () => assistantConfig.inbox.openSessions,
        // Owner's request through the daemon card: the code is asked on WhatsApp, saying it was them through the card.
        add: (sessionId) =>
          runWithGateCode(
            null,
            () => updateOpenList([...assistantConfig.inbox.openSessions, sessionId]).then(() => undefined),
            { noTerminal: true, requester: OPEN_CARD_REQUESTER() },
          ),
      },
      ...(options.keychain ? { keychain: options.keychain } : {}),
      ...(options.processKiller ? { processKiller: options.processKiller } : {}),
      ...(options.processProbe ? { processProbe: options.processProbe } : {}),
      ...(options.spawnDetached ? { spawnDetached: options.spawnDetached } : {}),
      ...(options.browserLauncher ? { browserLauncher: options.browserLauncher } : {}),
      ...(options.retryNotRelayedMs ? { retryNotRelayedMs: options.retryNotRelayedMs } : {}),
    });
    const baseParts: AssistantParts = { ...composition.parts, gate };
    const factory: AssistantRuntimeFactory<AssistantConfig> =
      options.assistantRuntimeFactory ??
      createAssistantRuntimeFactory(options.assistantParts ? options.assistantParts(baseParts) : baseParts);

    /**
     * Queue the current runtime was created with. A change approved later (reload) only applies on restart, so
     * `wa doctor` asks for this one, not the approved snapshot.
     */
    let assistantBackends: BackendSpec[] = assistantConfig.backends;
    /** Creates the runtime with the current config (without starting). A failure is logged and the daemon goes on without an assistant. */
    const createAssistant = (): AssistantRuntime | null => {
      try {
        assistantBackends = assistantConfig.backends;
        assistant = factory({
          config: assistantConfig,
          stateDir: paths.stateDir,
          host,
          runTokens,
          clock: systemClock,
          logger,
        });
      } catch (error) {
        assistant = null;
        logger.error(
          { err: error instanceof Error ? error.message : String(error) },
          "assistant runtime failed to initialize; continuing without it",
        );
      }
      return assistant;
    };
    /** Starts the created runtime; a failure is isolated (WhatsApp keeps working). */
    const startAssistant = async (): Promise<void> => {
      const created = assistant ?? createAssistant();
      if (!created) return;
      await created.start().catch((error: unknown) => {
        logger.error(
          { err: error instanceof Error ? error.message : String(error) },
          "assistant failed to start; WhatsApp keeps working without it",
        );
        assistant = null;
        return created.stop().catch(() => undefined);
      });
    };
    const stopAssistant = async (): Promise<void> => {
      const running = assistant;
      assistant = null;
      await running?.stop().catch(() => undefined);
    };

    // Config operations are serialized (avoids two dialogs and concurrent writes).
    let configChain: Promise<unknown> = Promise.resolve();
    const serialized = <T>(task: () => Promise<T>): Promise<T> => {
      const run = configChain.then(task, task);
      configChain = run.catch(() => undefined);
      return run;
    };

    const adopt = async (next: EffectiveConfig): Promise<void> => {
      currentPolicy = next.policy;
      policy.replace(next.policy);
      candidate = { policy: next.policy, assistant: next.assistant };
      approved = candidate;
      await saveApprovedConfig(approvedPath, approved);
    };

    const reloadConfig = (claimedActor: ActorKind | "unknown" = "cli"): Promise<PolicyConfig> =>
      serialized(async () => {
        const reloaded = await loadDaemonConfig(paths);
        const next: EffectiveConfig = { policy: reloaded.policy, assistant: reloaded.assistant };
        // The language is outside the approved configuration (never looser): it applies on its own, no dialog.
        applyLanguage(reloaded.language);
        // Looser than the approved one requires the dialog; if denied it throws and the previous policy stays in force.
        await gate.requireForConfigChange(
          "admin.reload.escalation",
          approved ?? candidate,
          next,
          claimedActor,
        );
        if (JSON.stringify(reloaded.assistant) !== JSON.stringify(assistantConfig)) {
          logger.warn({}, "assistant config changed on disk; it takes effect after a daemon restart");
        }
        assistantConfig = reloaded.assistant;
        await adopt(reloaded);
        logger.info({ mode: reloaded.policy.mode, dryRun: reloaded.policy.dryRun }, "config reloaded");
        return reloaded.policy;
      });

    // Same design as `policyUpdate` (gate outside the queue, check that nothing changed while waiting). The list is
    // read live by the assistant (`openList.current`), so there is no restart.
    updateOpenList = async (requested: string[]): Promise<{ openSessions: string[] }> => {
      const openSessions = [...new Set(requested.map((entry) => entry.trim().toLowerCase()))];
      const prepared = await serialized(async () => {
        const current = await loadDaemonConfig(paths);
        const assistant = parseAssistantConfig({
          ...current.assistant,
          inbox: { ...current.assistant.inbox, openSessions },
        });
        return { current, assistant, base: approved ?? candidate };
      });
      const { current, assistant, base } = prepared;
      const next: EffectiveConfig = { policy: current.policy, assistant };
      const diff = await gate.requireForConfigChange("inbox.open.update", base, next, "cli");
      const askedOnWhatsApp = diff.requiresGate && currentCallHasNoTerminal();
      return serialized(async () => {
        const fresh = await loadDaemonConfig(paths);
        const unchanged =
          (approved ?? candidate) === base &&
          JSON.stringify({ policy: fresh.policy, assistant: fresh.assistant }) ===
            JSON.stringify({ policy: current.policy, assistant: current.assistant });
        if (!unchanged && openListAlreadyApplied(fresh.assistant.inbox.openSessions, openSessions)) {
          // The list in effect is already the requested one; nothing to write and nothing to report as a failure.
          logger.info(
            { count: fresh.assistant.inbox.openSessions.length },
            "inbox open list already as requested",
          );
          return { openSessions: fresh.assistant.inbox.openSessions };
        }
        if (!unchanged) {
          if (askedOnWhatsApp) {
            wa?.sendSelfText({
              text: t("daemon.main.inboxListChangedWhileWaiting"),
              messageId: newSelfMessageId(),
              purpose: "notice",
            }).catch(() => logger.warn({}, "could not deliver the stale open-list notice to the self chat"));
          }
          throw new WaError(
            "POLICY_DENIED",
            "The configuration changed while this update was waiting; nothing was applied. Run it again.",
            { reason: "open_list_update_stale" },
          );
        }
        await saveAssistantInboxOpenSessions(paths, assistant.inbox.openSessions);
        assistantConfig = assistant;
        await adopt({ policy: current.policy, assistant });
        logger.info({ count: assistant.inbox.openSessions.length }, "inbox open list updated");
        return { openSessions: assistant.inbox.openSessions };
      });
    };

    // Same design as `updateOpenList` (gate outside the queue, check that nothing changed while waiting). The
    // groups only apply with the new assistant runtime, so it is restarted after writing.
    const updateGroups = async (requested: unknown[]): Promise<{ groups: AssistantConfig["groups"] }> => {
      const prepared = await serialized(async () => {
        const current = await loadDaemonConfig(paths);
        const assistant = parseAssistantConfig({ ...current.assistant, groups: requested });
        return { current, assistant, base: approved ?? candidate };
      });
      const { current, assistant, base } = prepared;
      const next: EffectiveConfig = { policy: current.policy, assistant };
      const diff = await gate.requireForConfigChange("assistant.groups.update", base, next, "cli");
      const askedOnWhatsApp = diff.requiresGate && currentCallHasNoTerminal();
      return serialized(async () => {
        const fresh = await loadDaemonConfig(paths);
        const unchanged =
          (approved ?? candidate) === base &&
          JSON.stringify({ policy: fresh.policy, assistant: fresh.assistant }) ===
            JSON.stringify({ policy: current.policy, assistant: current.assistant });
        if (!unchanged) {
          if (askedOnWhatsApp) {
            wa?.sendSelfText({
              text: t("daemon.main.groupsChangedWhileWaiting"),
              messageId: newSelfMessageId(),
              purpose: "notice",
            }).catch(() => logger.warn({}, "could not deliver the stale groups notice to the self chat"));
          }
          throw new WaError(
            "POLICY_DENIED",
            "The configuration changed while this update was waiting; nothing was applied. Run it again.",
            { reason: "groups_update_stale" },
          );
        }
        await saveAssistantGroups(paths, assistant.groups);
        assistantConfig = assistant;
        await adopt({ policy: current.policy, assistant });
        await stopAssistant();
        if (assistantConfig.enabled) await startAssistant();
        logger.info({ count: assistant.groups.length }, "assistant groups updated");
        return { groups: assistant.groups };
      });
    };

    // Same design as `updateGroups`: the panel chat only exists in the new assistant runtime, so it restarts after
    // writing. Turning it off is the stricter direction and needs no code.
    const updateWebChannel = async (enabled: boolean): Promise<{ enabled: boolean }> => {
      const prepared = await serialized(async () => {
        const current = await loadDaemonConfig(paths);
        const assistant = parseAssistantConfig({
          ...current.assistant,
          webChannel: { ...current.assistant.webChannel, enabled },
        });
        return { current, assistant, base: approved ?? candidate };
      });
      const { current, assistant, base } = prepared;
      const next: EffectiveConfig = { policy: current.policy, assistant };
      const diff = await gate.requireForConfigChange("assistant.webChannel.update", base, next, "cli");
      const askedOnWhatsApp = diff.requiresGate && currentCallHasNoTerminal();
      return serialized(async () => {
        const fresh = await loadDaemonConfig(paths);
        const unchanged =
          (approved ?? candidate) === base &&
          JSON.stringify({ policy: fresh.policy, assistant: fresh.assistant }) ===
            JSON.stringify({ policy: current.policy, assistant: current.assistant });
        if (!unchanged) {
          if (askedOnWhatsApp) {
            wa?.sendSelfText({
              text: t("daemon.main.webChannelChangedWhileWaiting"),
              messageId: newSelfMessageId(),
              purpose: "notice",
            }).catch(() =>
              logger.warn({}, "could not deliver the stale web channel notice to the self chat"),
            );
          }
          throw new WaError(
            "POLICY_DENIED",
            "The configuration changed while this update was waiting; nothing was applied. Run it again.",
            { reason: "web_channel_update_stale" },
          );
        }
        await saveAssistantWebChannel(paths, enabled);
        assistantConfig = assistant;
        await adopt({ policy: current.policy, assistant });
        await stopAssistant();
        if (assistantConfig.enabled) await startAssistant();
        logger.info({ enabled }, "assistant web channel updated");
        return { enabled };
      });
    };

    // Same design as `updateGroups`, without a restart (the doctor reads the file on every run). The key is `neutral`:
    // the gate records "no escalation" and does not ask for a code.
    const updateAcceptedWarnings = async (requested: unknown[]): Promise<{ acceptedWarnings: unknown[] }> => {
      const prepared = await serialized(async () => {
        const current = await loadDaemonConfig(paths);
        const assistant = parseAssistantConfig({
          ...current.assistant,
          doctor: { ...current.assistant.doctor, acceptedWarnings: requested },
        });
        return { current, assistant, base: approved ?? candidate };
      });
      const { current, assistant, base } = prepared;
      await gate.requireForConfigChange(
        "doctor.accept.update",
        base,
        { policy: current.policy, assistant },
        "cli",
      );
      return serialized(async () => {
        await saveAssistantAcceptedWarnings(paths, assistant.doctor.acceptedWarnings);
        assistantConfig = assistant;
        await adopt({ policy: current.policy, assistant });
        logger.info({ count: assistant.doctor.acceptedWarnings.length }, "doctor accepted warnings updated");
        return { acceptedWarnings: assistant.doctor.acceptedWarnings };
      });
    };

    // Bound after the settings parts exist (further down); the route only runs once the daemon is serving.
    let settingUpdater: ((key: string, value: SettingChangeValue) => Promise<SettingUpdateResult>) | null =
      null;
    bindDaemonAdmin({
      // The gate runs OUTSIDE the config queue: the WhatsApp request for a terminal-less command
      // waits up to 10 minutes and must not block reloads and other changes. After the yes, inside the queue, the
      // change is only written if neither the disk nor the approved baseline changed during the wait.
      policyUpdate: async (patch) => {
        const prepared = await serialized(async () => {
          const current = await loadDaemonConfig(paths);
          const merged = await mergePolicyPatch(current.policy, patch as PolicyPatch, paths.stateDir);
          return { current, merged, base: approved ?? candidate };
        });
        const { current, merged, base } = prepared;
        const next: EffectiveConfig = { policy: merged, assistant: current.assistant };
        const diff = await gate.requireForConfigChange("policy.update", base, next, "cli");
        const askedOnWhatsApp = diff.requiresGate && currentCallHasNoTerminal();
        return serialized(async () => {
          const fresh = await loadDaemonConfig(paths);
          const unchanged =
            (approved ?? candidate) === base &&
            JSON.stringify({ policy: fresh.policy, assistant: fresh.assistant }) ===
              JSON.stringify({ policy: current.policy, assistant: current.assistant });
          if (!unchanged) {
            if (askedOnWhatsApp) {
              wa?.sendSelfText({
                text: t("daemon.main.policyChangedWhileWaiting"),
                messageId: newSelfMessageId(),
                purpose: "notice",
              }).catch(() => logger.warn({}, "could not deliver the stale policy notice to the self chat"));
            }
            throw new WaError(
              "POLICY_DENIED",
              "The configuration changed while this policy update was waiting; nothing was applied. Run it again.",
              { reason: "policy_update_stale" },
            );
          }
          await savePolicyConfig(paths, merged);
          await adopt({ policy: merged, assistant: current.assistant });
          logger.info({ mode: merged.mode, dryRun: merged.dryRun }, "policy updated");
          return merged;
        });
      },
      agentEnable: () =>
        serialized(async () => {
          await gate.require("assistant.enable", { operation: "enable the assistant" }, "cli");
          const base = approved ?? candidate;
          await saveAssistantEnabled(paths, true);
          // Only the `enabled` field may change here: any other difference between the disk and the approved baseline
          // is adopted through the reload path (with the gate), never as a side effect of enable.
          const expected: EffectiveConfig = {
            policy: base.policy,
            assistant: { ...base.assistant, enabled: true },
          };
          let fresh: DaemonConfig;
          try {
            fresh = await loadDaemonConfig(paths);
          } catch (error) {
            await saveAssistantEnabled(paths, base.assistant.enabled).catch(() => undefined);
            throw error;
          }
          const freshEffective: EffectiveConfig = { policy: fresh.policy, assistant: fresh.assistant };
          if (JSON.stringify(freshEffective) !== JSON.stringify(expected)) {
            await saveAssistantEnabled(paths, base.assistant.enabled).catch(() => undefined);
            const paths_ = diffConfigs(expected, freshEffective).changes.map((change) => change.path);
            throw new WaError(
              "POLICY_DENIED",
              "config.json differs from the approved configuration; enabling was refused. Reload the daemon configuration (SIGHUP; looser changes ask for confirmation) and enable again.",
              { changed: paths_.slice(0, 20) },
            );
          }
          assistantConfig = expected.assistant;
          approved = expected;
          candidate = expected;
          await saveApprovedConfig(approvedPath, approved);
          if (!assistant) await startAssistant();
          return { enabled: true as const, running: assistant !== null };
        }),
      agentDisable: () =>
        serialized(async () => {
          await saveAssistantEnabled(paths, false);
          assistantConfig = { ...assistantConfig, enabled: false };
          if (approved) {
            approved = { ...approved, assistant: { ...approved.assistant, enabled: false } };
            await saveApprovedConfig(approvedPath, approved);
          }
          await stopAssistant();
          return { enabled: false as const };
        }),
      decideApproval: (id, approve) => composition.approvals()?.decideLocal(id, approve) ?? null,
      assistantConfig: () => assistantConfig,
      runningBackends: () => (assistant === null ? null : assistantBackends),
      inboxOpenUpdate: (requested) => updateOpenList(requested),
      groupsUpdate: (requested) => updateGroups(requested),
      webChannelUpdate: (enabled) => updateWebChannel(enabled),
      settingUpdate: (key, value) => {
        if (settingUpdater === null) throw new WaError("INTERNAL", "The settings area is not available.");
        return settingUpdater(key, value);
      },
      doctorAcceptedUpdate: (requested) => updateAcceptedWarnings(requested),
    });

    // Settings area (owner only, through the panel): the limits are read, tightened or neutral changes applied at once,
    // and a loosening held until the authenticator code is confirmed. The direction and the code come from the gate.
    const settingsParts: SettingsPartsOptions = {
      paths,
      now: () => systemClock.now(),
      gate,
      gateStatus: () => gateAuthenticator.terminalGateStatus?.() ?? Promise.resolve(null),
      diffOptions: { defaultTierOf },
      approved: () => approved ?? candidate,
      serialized,
      adopt: async (next) => {
        assistantConfig = next.assistant;
        await adopt(next);
      },
      runtime: () => assistant,
      accountAdvisor: composition.accountAdvisor,
      audit: (row) => {
        try {
          openStore.appendAudit({
            at: systemClock.now(),
            action: row.action,
            chatJid: null,
            actor: "cli",
            outcome: "ok",
            detail: row.detail,
          });
        } catch (error) {
          logger.error(
            { err: error instanceof Error ? error.message : String(error) },
            "settings audit failed",
          );
        }
      },
    };
    bindSettings(new SettingsService(createSettingsDeps(settingsParts)));
    settingUpdater = createSettingUpdater(settingsParts);

    if (assistantConfig.enabled) createAssistant();
    // Fixed modules (late-bound) plus the own descriptor of a custom factory (tests).
    const custom = (assistant as AssistantRuntime | null)?.module;
    const extraModules =
      custom && !DAEMON_MODULES.some((m) => m.name === custom.name)
        ? [...DAEMON_MODULES, custom]
        : DAEMON_MODULES;
    server = createDaemonServer({
      api: host,
      socketPath: paths.socketPath,
      reloadConfig: async (actor) => {
        const config = await reloadConfig(actor);
        return { mode: config.mode, dryRun: config.dryRun };
      },
      humanGate: gate,
      ...(options.heartbeatMs ? { heartbeatMs: options.heartbeatMs } : {}),
      shutdown: options.onShutdownRequest,
      runTokens,
      onAssistantUntrustedRead: (runId) => composition.markRunTainted(runId),
      modules: extraModules,
      logger,
    });
    pruneTimer = setInterval(() => {
      try {
        const removed = openStore.pruneRaw(Date.now());
        if (removed > 0) logger.info({ removed }, "raw messages pruned");
      } catch (error) {
        logger.error({ err: error instanceof Error ? error.message : String(error) }, "raw prune failed");
      }
    }, RAW_PRUNE_INTERVAL_MS);
    pruneTimer.unref();
    if (options.watchdog !== false) {
      // An outage that continues after a restart keeps counting (without repeating the notice nor restarting every 10 min).
      const carryPath = join(paths.stateDir, "watchdog.json");
      let carried: unknown = null;
      try {
        carried = JSON.parse(readFileSync(carryPath, "utf8"));
      } catch {
        carried = null;
      }
      const watchdog = new ConnectionWatchdog(
        options.watchdog ?? DEFAULT_WATCHDOG,
        Date.now(),
        parseWatchdogCarry(carried, Date.now()),
      );
      const saveCarry = (): void => {
        const carry = watchdog.carry(Date.now());
        try {
          if (carry) writeFileSync(carryPath, JSON.stringify(carry), { mode: 0o600 });
          else rmSync(carryPath, { force: true });
        } catch (error) {
          logger.warn(
            { err: error instanceof Error ? error.message : String(error) },
            "watchdog state not saved",
          );
        }
      };
      let carryCleared = false;
      const notify = options.notify ?? (() => undefined);
      watchdogTimer = setInterval(() => {
        void host
          .status()
          .then((status) => {
            const actions = watchdog.tick(status.state, status.lastDisconnectReason ?? undefined, Date.now());
            const down = status.state !== "connected";
            if (down || actions.length > 0 || !carryCleared) {
              saveCarry();
              carryCleared = !down;
            }
            for (const action of actions) {
              const notice = watchdogNotice(action);
              logger.warn(
                { event: `watchdog_${action.kind}`, downForMs: action.downForMs, state: status.state },
                notice.title,
              );
              notify(notice.title, notice.body);
              if (action.kind === "restart") {
                saveCarry();
                if (options.onRestartRequest) options.onRestartRequest();
                else logger.error({}, "watchdog wants a restart but nobody owns the process");
              }
            }
          })
          .catch((error: unknown) =>
            logger.error(
              { err: error instanceof Error ? error.message : String(error) },
              "watchdog tick failed",
            ),
          );
      }, WATCHDOG_TICK_MS);
      watchdogTimer.unref();
    }
    await server.listen();
    await chmod(paths.socketPath, 0o600);
    // A stretch of synchronous work leaves every client (and `/health`) waiting: say when and for how long.
    loopLag = startLoopLagMonitor({
      onStall: (lagMs) =>
        logger.warn(
          { event: "event_loop_stall", lagMs },
          "the daemon event loop was blocked and could not answer",
        ),
    });
    if (options.autoStartDriver !== false) {
      await wa.start().catch((error: unknown) => {
        logger.error(
          { err: error instanceof Error ? error.message : String(error) },
          "driver failed to start",
        );
      });
    }
    // Pending deletions of temporary secret messages: re-armed from the ledger (overdue ones are deleted at once).
    ephemeralReaper?.resume();
    if (assistantConfig.enabled) await startAssistant();
    logger.info({ mode: currentPolicy.mode, assistant: assistant !== null }, "daemon started");

    // Asynchronous code request for the escalation left out (never blocks startup).
    const escalation = pendingEscalation as { baseline: EffectiveConfig; proposed: EffectiveConfig } | null;
    if (escalation) {
      // A new account in the queue only goes through the code in the chat, even with the popup on: waits for WhatsApp.
      const codeOnly = needsAuthenticatorCode(
        diffConfigs(escalation.baseline, escalation.proposed, { defaultTierOf }).looser,
      );
      escalationRun = raiseBootEscalation({
        gate,
        baseline: escalation.baseline,
        proposed: escalation.proposed,
        stateDir: paths.stateDir,
        diffOptions: { defaultTierOf },
        now: () => systemClock.now(),
        ...(options.escalationReadyTimeoutMs !== undefined
          ? { readyTimeoutMs: options.escalationReadyTimeoutMs }
          : {}),
        ready: async () => {
          if (stopping || (useMacDialog() && !codeOnly)) return true;
          const status = await host.status().catch(() => null);
          return status?.state === "connected" && gateBridge.isBound();
        },
        reloadDisk: async () => {
          const fresh = await loadDaemonConfig(paths);
          return { policy: fresh.policy, assistant: fresh.assistant };
        },
        apply: (next) =>
          serialized(async () => {
            const assistantChanged = JSON.stringify(next.assistant) !== JSON.stringify(assistantConfig);
            assistantConfig = next.assistant;
            await adopt({ policy: next.policy, assistant: next.assistant });
            if (assistantChanged) {
              await stopAssistant();
              if (assistantConfig.enabled) await startAssistant();
            }
          }),
        tell: (text) => {
          host
            .sendSelfText({ text, messageId: newSelfMessageId(), purpose: "notice" })
            .catch(() => logger.warn({}, "could not deliver the escalation notice to the self chat"));
        },
        log: logger,
      })
        .then((result) => logger.info({ result }, "boot escalation finished"))
        .catch((error: unknown) =>
          logger.error(
            { err: error instanceof Error ? error.message : String(error) },
            "boot escalation failed; keeping the approved values",
          ),
        );
    }

    return {
      paths,
      service: host,
      logger,
      get assistant() {
        return assistant;
      },
      reloadConfig,
      whenEscalationSettled: () => escalationRun,
      stop: async () => {
        stopping = true;
        gateBridge.cancelAll();
        clearInterval(pruneTimer);
        clearInterval(watchdogTimer);
        loopLag?.stop();
        // The assistant stops first: cancels runs and releases subscriptions before the service and the server exit.
        bindDaemonAdmin(null);
        bindSettings(null);
        await stopAssistant();
        stopReaper();
        await host.stop().catch(() => undefined);
        await server?.close();
        if (!options.store) openStore.close();
        session?.close();
        await lock.release();
        logger.info({}, "daemon stopped");
        fileLogger?.close();
      },
    };
  } catch (error) {
    clearInterval(pruneTimer);
    clearInterval(watchdogTimer);
    loopLag?.stop();
    bindDaemonAdmin(null);
    bindSettings(null);
    stopReaper();
    await (assistant as AssistantRuntime | null)?.stop().catch(() => undefined);
    await service?.stop().catch(() => undefined);
    await server?.close().catch(() => undefined);
    if (!options.store) store?.close();
    session?.close();
    await lock.release();
    fileLogger?.close();
    throw error;
  }
}

/**
 * Name saved in the owner's address book for an entry of the recipient list (only the address-book name, never the
 * profile name, which the person chooses). A Brazilian number with the 9 also looks up the old form, without it.
 */
export function savedContactName(
  store: Pick<Store, "getContact"> & Partial<Pick<Store, "getGroup">>,
  entry: string,
): string | null {
  const trimmed = entry.trim().toLowerCase();
  // A group is referred to by its current name (the same the owner sees on WhatsApp), never by the address book.
  if (trimmed.endsWith("@g.us")) {
    try {
      return store.getGroup?.(trimmed)?.subject?.trim() || null;
    } catch {
      return null;
    }
  }
  const jids: string[] = [];
  if (trimmed.includes("@")) jids.push(trimmed);
  else {
    const digits = trimmed.replace(/\D/g, "");
    if (digits) jids.push(`${digits}@s.whatsapp.net`);
    if (digits.startsWith("55") && digits.length === 13 && digits[4] === "9") {
      jids.push(`${digits.slice(0, 4)}${digits.slice(5)}@s.whatsapp.net`);
    }
  }
  for (const jid of jids) {
    try {
      const name = store.getContact(jid)?.name?.trim();
      if (name) return name;
    } catch {
      return null;
    }
  }
  return null;
}

/** Reload by SIGHUP: a failure is logged (error level) and the previous policy stays in force. */
export async function reloadOnSighup(daemon: Pick<DaemonHandle, "reloadConfig" | "logger">): Promise<void> {
  try {
    // SIGHUP has no terminal: an escalation asks the owner for the code on WhatsApp ("unknown").
    await daemon.reloadConfig("unknown");
  } catch (error) {
    daemon.logger.error(
      { err: error instanceof Error ? error.message : String(error) },
      "config reload on SIGHUP failed; keeping the previous policy",
    );
  }
}

/** Shutdown cap: after it the process exits by force (the runner was already aborted and WhatsApp saved). */
export const SHUTDOWN_TIMEOUT_MS = 15_000;

export interface ShutdownControllerOptions {
  stop: () => Promise<void>;
  logger: Pick<Logger, "warn" | "error">;
  timeoutMs?: number;
  /** Forced exit (default: `process.exit`). */
  forceExit?: (code: number) => void;
  clock?: Pick<typeof systemClock, "setTimer">;
}

/**
 * Process shutdown: a rejection of `stop` is logged (never dropped), there is a time cap and a
 * second signal during shutdown forces the exit, so a stuck `stop` does not require `kill -9`.
 * Returns `request()` (idempotent after the first call) and the `done` promise, which resolves when it finishes.
 */
export function createShutdownController(options: ShutdownControllerOptions): {
  request: () => void;
  done: Promise<void>;
} {
  const timeoutMs = options.timeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  const forceExit = options.forceExit ?? ((code: number) => process.exit(code));
  const clock = options.clock ?? systemClock;
  let resolveDone: () => void = () => undefined;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  let stopping = false;
  const request = (): void => {
    if (stopping) {
      options.logger.warn({}, "second stop signal while shutting down; forcing exit");
      forceExit(1);
      return;
    }
    stopping = true;
    const cancel = clock.setTimer(() => {
      options.logger.error({ timeoutMs }, "shutdown did not finish in time; forcing exit");
      forceExit(1);
    }, timeoutMs);
    options
      .stop()
      .catch((error: unknown) => {
        options.logger.error(
          { err: error instanceof Error ? error.message : String(error) },
          "daemon stop failed",
        );
      })
      .finally(() => {
        cancel();
        resolveDone();
      });
  };
  return { request, done };
}

/**
 * Process safety net: an unhandled rejection is logged instead of taking down the daemon,
 * which owns the WhatsApp session. Returns the function that removes the listener.
 */
export function installUnhandledRejectionLogger(logger: Pick<Logger, "error">): () => void {
  const listener = (reason: unknown): void => {
    logger.error(
      { err: reason instanceof Error ? (reason.stack ?? reason.message) : String(reason) },
      "unhandled promise rejection",
    );
  };
  process.on("unhandledRejection", listener);
  return () => {
    process.off("unhandledRejection", listener);
  };
}

/** Process entry point: stop and config-reload signals. Resolves on shutdown. */
export async function runDaemon(options: StartDaemonOptions = {}): Promise<void> {
  let requestShutdown = (): void => undefined;
  let restartRequested = false;
  const daemon = await startDaemon({
    ...productionDefaults(options.userHome, options.homeDir),
    ...options,
    onShutdownRequest: () => requestShutdown(),
    onRestartRequest: () => {
      restartRequested = true;
      requestShutdown();
    },
  });
  const removeRejectionLogger = installUnhandledRejectionLogger(daemon.logger);
  const controller = createShutdownController({ stop: () => daemon.stop(), logger: daemon.logger });
  requestShutdown = controller.request;
  // `on` (not `once`): a second signal during shutdown forces the exit.
  process.on("SIGINT", controller.request);
  process.on("SIGTERM", controller.request);
  const onHup = (): void => {
    void reloadOnSighup(daemon);
  };
  process.on("SIGHUP", onHup);
  await controller.done;
  process.off("SIGHUP", onHup);
  removeRejectionLogger();
  // Non-zero exit = launchd (KeepAlive SuccessfulExit=false) starts a new process.
  if (restartRequested) process.exit(WATCHDOG_RESTART_EXIT_CODE);
}

/** Exit code of the restart requested by the watchdog (EX_TEMPFAIL). */
export const WATCHDOG_RESTART_EXIT_CODE = 75;

function pickLaunch(launch: { command: string; args: string[] }): { command: string; args: string[] } {
  return { command: launch.command, args: launch.args };
}
