/**
 * Group assistant composition in the daemon: store in `agent.sqlite`, scheduling controller on top of
 * `amesh`, reading of the context files, execution through the pipeline with the restricted profile (only
 * `WebSearch` and `WebFetch`), and the engine. Without `assistant.groups` in the configuration, nothing is
 * created and nothing listens to WhatsApp.
 */
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConfigHumanGate } from "../agent/human-gate/human-gate.js";
import type { AgentPipeline } from "../agent/pipeline.js";
import { isAudioError } from "../audio/errors.js";
import type { AudioPipeline } from "../audio/pipeline.js";
import type { ClaudeEvent, Clock, InboundListener, OutboundLedger } from "../core/agent-ports.js";
import type { WaApi } from "../core/api.js";
import type { SqlDatabase } from "../core/sql.js";
import { BrowserHub, type LoggedProfile } from "../group-assistant/browser/hub.js";
import { findChromium } from "../group-assistant/browser/launcher.js";
import {
  CookieCloneError,
  cloneCookies,
  defaultBrowserFlavor,
} from "../group-assistant/browser/profile-clone.js";
import { sweepStaleGroupTempDirs } from "../group-assistant/browser/tmp-sweep.js";
import { GROUP_LIMITS, HOUR_MS } from "../group-assistant/constants.js";
import {
  createAmeshPort,
  createContextFiles,
  createSkills,
  fetchPhoto,
  GroupAssistantEngine,
  type GroupBrowserPort,
  type GroupPhotos,
  type GroupRun,
  type GroupRunOptions,
  type GroupTranscriber,
  inputFileName,
  type PhotoMime,
  type PreparedPhoto,
  resizePhoto,
  resolveAmeshCommand,
  ScheduleController,
  ScheduleUndoCards,
  type SessionDenial,
  SqliteGroupStore,
} from "../group-assistant/index.js";
import { sniffImage } from "../group-assistant/photo-fetch.js";
import { createResearchCollector } from "../group-assistant/research.js";
import { SqliteShoppingListStore } from "../group-assistant/shopping-list.js";
import { createFileTracer, TRACE_RETENTION_DAYS, traceModelEvent } from "../group-assistant/trace.js";
import { type GroupAssistantConfig, groupPurpose } from "../policy/group-assistant-config.js";

export interface GroupAssistantPartsDeps {
  db: SqlDatabase;
  clock: Clock;
  host: WaApi & {
    onInbound(listener: InboundListener): () => void;
    selfJid(): string | null;
    selfName?(): string | null;
    setOutboundLedgerChats?(jids: ReadonlySet<string>): void;
  };
  ledger: Pick<OutboundLedger, "has">;
  pipeline: () => AgentPipeline | null;
  /** Own-chat audio (download with caps, Whisper, coverage check); `null` = audio disabled. */
  audio: () => Pick<AudioPipeline, "transcribeMessage"> | null;
  /** Media folder the send service accepts (`policy.mediaRoots`); ad photos go through it. */
  mediaDir: string;
  /** Path of ffmpeg (or `null`: without it there is no downscaling, and the photo is skipped). */
  ffmpeg: () => Promise<string | null>;
  groups: () => readonly GroupAssistantConfig[];
  /** Human gate: the logged-in session request asks the owner for the authenticator code. */
  humanGate?: ConfigHumanGate;
  /** Test: temporary folder for browser profiles (default: the system one). */
  browserTmpRoot?: string;
  /** Fixed daemon text to the owner (own chat, `notice` purpose). */
  sendSelf(text: string): Promise<void>;
  audit(entry: { action: string; chatJid: string; outcome: "ok" | "denied" | "error"; detail: string }): void;
  home: string;
  stateDir: string;
  parentEnv: NodeJS.ProcessEnv;
  logger: {
    debug(obj: object | string, msg?: string): void;
    info(obj: object | string, msg?: string): void;
    warn(obj: object | string, msg?: string): void;
    error(obj: object | string, msg?: string): void;
  };
}

export interface GroupAssistantParts {
  engine: GroupAssistantEngine;
  /** "Undo" cards of the schedule-change notices (the assistant cycle reads them for the card interpreter). */
  undoCards: ScheduleUndoCards;
  start(): void;
  stop(): void;
}

/** Cap on the research text kept for the answer check (per run). */
const RESEARCH_CAP_CHARS = 200_000;

/** First name of the account profile (how the owner is addressed in the prompt). */
function firstName(name: string | null | undefined): string {
  return name?.trim().split(/\s+/)[0] ?? "";
}

/** Late bridge for the CLI (`wa agent group replay`): the live engine, or `null` with the group assistant stopped. */
let live: GroupAssistantParts | null = null;

export function bindGroupAssistant(parts: GroupAssistantParts | null): void {
  live = parts;
}

export function liveGroupAssistant(): GroupAssistantParts | null {
  return live;
}

export function createGroupAssistantParts(deps: GroupAssistantPartsDeps): GroupAssistantParts | null {
  if (deps.groups().length === 0) return null;
  const store = new SqliteGroupStore(deps.db);
  let command: Promise<string | null> | null = null;
  const amesh = createAmeshPort({
    command: () => {
      command ??= resolveAmeshCommand(deps.home, deps.parentEnv.PATH);
      return command;
    },
  });
  const schedule = new ScheduleController({ amesh, store, now: () => deps.clock.now() });
  const undoCards = new ScheduleUndoCards(() => deps.clock.now());

  const emptyRun: GroupRun = { ok: false, text: "", runId: null, usedWeb: false, research: "" };
  const list = new SqliteShoppingListStore(deps.db);
  // The hub serves the browser and the shopping list: it starts if any group has one of the two (the config is
  // reread on every message, but the hub only exists if there was something to serve at startup; changing the
  // config needs a restart, like the browser).
  const needsHub = deps.groups().some((g) => g.browser || groupPurpose(g) === "shopping_list");
  const hub = needsHub
    ? new BrowserHub({
        executable: () => findChromium(deps.parentEnv),
        ...(deps.browserTmpRoot ? { tmpRoot: deps.browserTmpRoot } : {}),
        logger: deps.logger,
      })
    : null;
  if (hub && deps.groups().some((g) => g.browser) && !hub.available())
    deps.logger.warn({}, "group browser is on but no Chromium browser was found");

  /** Copies ONLY the cookies of the given domains from the owner's default browser into a temporary profile (0700), deleted at the end. */
  const openLoggedProfile = async (
    domains: readonly string[],
  ): Promise<
    | { profile: LoggedProfile; error?: undefined }
    | { profile?: undefined; error: "no_default_browser" | "no_cookies" | "error" }
  > => {
    const flavor = await defaultBrowserFlavor(deps.home);
    if (!flavor) return { error: "no_default_browser" };
    try {
      const cloned = await cloneCookies({
        flavor,
        home: deps.home,
        domains,
        ...(deps.browserTmpRoot ? { tmpRoot: deps.browserTmpRoot } : {}),
      });
      return {
        profile: {
          dir: cloned.dir,
          profileDirectory: cloned.profileDirectory,
          domains,
          executable: flavor.executable,
          cleanup: cloned.cleanup,
        },
      };
    } catch (error) {
      return {
        error: error instanceof CookieCloneError && error.reason === "no_cookies" ? "no_cookies" : "error",
      };
    }
  };

  const browserPort: GroupBrowserPort | undefined = deps.humanGate
    ? {
        async requestSession(ask) {
          const flavor = await defaultBrowserFlavor(deps.home);
          if (!flavor) return { ok: false, reason: "no_default_browser" };
          try {
            await (deps.humanGate as ConfigHumanGate).requireBrowserSession({
              groupName: ask.groupName,
              domains: ask.domains,
              minutes: ask.minutes,
              reason: ask.reason,
              browser: flavor.name,
            });
            return { ok: true };
          } catch (error) {
            const reason = (error as { details?: { reason?: unknown } }).details?.reason;
            const map: Record<string, SessionDenial> = {
              gate_whatsapp_denied: "denied",
              gate_whatsapp_recently_denied: "denied",
              gate_whatsapp_timeout: "timeout",
              gate_whatsapp_busy: "busy",
              gate_whatsapp_rate_limited: "rate_limited",
              gate_whatsapp_unavailable: "unavailable",
              gate_no_channel: "unavailable",
            };
            return { ok: false, reason: map[String(reason)] ?? "error" };
          }
        },
      }
    : undefined;

  const skills = createSkills({
    home: deps.home,
    stateDir: deps.stateDir,
    log: (message) => deps.logger.warn({}, message),
  });

  const runner = {
    async run(prompt: string, signal: AbortSignal, options: GroupRunOptions = {}): Promise<GroupRun> {
      const pipeline = deps.pipeline();
      if (!pipeline) return { ok: false, text: "", runId: null, usedWeb: false, research: "" };
      const trace = options.trace ?? null;
      // Group browser: one session per run; with the logged-in window, the profile is the cookie copy.
      let browser: Awaited<ReturnType<BrowserHub["openRun"]>> | null = null;
      let logged: LoggedProfile | null = null;
      // With a browser and a list in the same run, both go through the same server and the same token.
      const listBinding =
        options.list && hub
          ? { store: list, binding: { groupJid: options.list.groupJid, now: () => deps.clock.now() } }
          : null;
      let listRun: Awaited<ReturnType<BrowserHub["openListRun"]>> | null = null;
      if (options.browser && hub?.available()) {
        if (options.session) {
          const made = await openLoggedProfile(options.session.domains);
          if (made.error) return { ...emptyRun, ok: true, sessionError: made.error };
          logged = made.profile;
        }
        try {
          browser = await hub.openRun(logged, trace, listBinding);
        } catch (error) {
          await logged?.cleanup().catch(() => undefined);
          deps.logger.warn(
            { err: error instanceof Error ? error.message : String(error) },
            "group browser did not start",
          );
          logged = null;
        }
      }
      // No browser in this run (group without one, or it did not start): the shopping list goes alone.
      if (listBinding && !browser && hub) listRun = await hub.openListRun(listBinding, trace);
      const tools = browser ?? listRun;
      const collector = createResearchCollector(RESEARCH_CAP_CHARS);
      const started = new Map<string, { name: string; input: unknown; at: number }>();
      const startedAt = Date.now();
      const onEvent = (event: ClaudeEvent): void => {
        if (trace) traceModelEvent(trace, started, event);
        collector.onEvent(event);
      };
      // Tainted run (third-party text), group profile, text returned to the daemon (never directly to the group).
      const handle = pipeline.startDetached({
        prompt,
        kind: "group_reply",
        tainted: true,
        returnText: true,
        group: true,
        onEvent,
        ...(tools ? { groupBrowser: { url: tools.url, token: tools.token } } : {}),
        ...(listBinding ? { groupList: true } : {}),
        ...(tools && !browser ? { groupBrowserTools: false } : {}),
      });
      const cancel = (): void => handle.cancel();
      signal.addEventListener("abort", cancel, { once: true });
      try {
        const outcome = await handle.outcome;
        trace?.event("model_end", {
          status: outcome.status,
          run_id: handle.runId,
          backend: "claude-cli",
          ...outcome.run,
          took_ms: Date.now() - startedAt,
          browser: browser ? browser.session.stats() : undefined,
        });
        return {
          ok: outcome.status === "completed",
          text: outcome.text ?? "",
          runId: handle.runId,
          usedWeb: collector.usedWeb,
          research: collector.research,
          screenshots: browser?.session.allScreenshots() ?? new Map(),
          logged: logged !== null,
        };
      } finally {
        signal.removeEventListener("abort", cancel);
        await browser?.close().catch(() => undefined);
        await listRun?.close().catch(() => undefined);
      }
    },
  };

  // Same path as the own chat: already stored text, otherwise download + Whisper + name corrector.
  const transcriber: GroupTranscriber = {
    async transcribe(message, signal) {
      const pipeline = deps.pipeline();
      const saved = pipeline?.voice.stored(message.chatJid, message.id) ?? null;
      if (saved !== null) return { ok: true, text: saved };
      const audio = deps.audio();
      if (!audio || !pipeline) return { ok: false, reason: "unavailable" };
      try {
        const result = await audio.transcribeMessage(
          { id: message.id, chatJid: message.chatJid, kind: message.kind, media: message.media },
          signal,
        );
        const raw = result.text.trim();
        if (raw === "") return { ok: false, reason: "empty_transcript" };
        const fixed = await pipeline.voice.correct(raw, signal);
        pipeline.voice.record(message.chatJid, message.id, raw, fixed);
        return { ok: true, text: fixed.text };
      } catch (error) {
        deps.logger.warn(
          { reason: isAudioError(error) ? error.reason : "unexpected" },
          "group voice note not transcribed",
        );
        return { ok: false, reason: isAudioError(error) ? error.reason : "unexpected" };
      }
    },
  };

  // Ad photos: downloaded with SSRF protection, downscaled with ffmpeg, and the JPEG is left in the media folder.
  const finishPhoto = async (
    bytes: Buffer,
    mime: PhotoMime,
    host: string,
    signal: AbortSignal,
  ): Promise<PreparedPhoto> => {
    const ffmpeg = await deps.ffmpeg();
    if (!ffmpeg) return { ok: false, reason: "resize_failed", host };
    await mkdir(deps.mediaDir, { recursive: true, mode: 0o700 });
    const dir = await mkdtemp(join(deps.mediaDir, "group-photo-"));
    const cleanup = (): Promise<void> => rm(dir, { recursive: true, force: true });
    try {
      await writeFile(join(dir, inputFileName(mime)), bytes, { mode: 0o600 });
      const path = await resizePhoto({ ffmpeg, dir, mime, signal });
      return { ok: true, path, bytes: (await stat(path)).size, host, cleanup };
    } catch {
      await cleanup();
      return { ok: false, reason: "resize_failed", host };
    }
  };
  const photos: GroupPhotos = {
    async prepare(url, signal) {
      const got = await fetchPhoto(url, {}, signal);
      if (!got.ok) {
        const reason = {
          blocked: "fetch_blocked",
          failed: "fetch_failed",
          not_image: "not_image",
          too_large: "too_large",
        } as const;
        return { ok: false, reason: reason[got.reason], host: got.host };
      }
      return finishPhoto(got.bytes, got.mime, got.host, signal);
    },
    async prepareBytes(bytes, signal) {
      const mime = sniffImage(bytes);
      if (!mime) return { ok: false, reason: "not_image", host: null };
      return finishPhoto(bytes, mime, "browser", signal);
    },
  };

  const engine = new GroupAssistantEngine({
    clock: deps.clock,
    host: deps.host,
    groups: deps.groups,
    store,
    list,
    ledger: deps.ledger,
    isPaused: () => deps.pipeline()?.isPaused() ?? false,
    runner,
    transcriber,
    photos,
    skills,
    ...(browserPort ? { browser: browserPort } : {}),
    tracer: createFileTracer({
      dir: join(deps.stateDir, "traces", "group"),
      now: () => deps.clock.now(),
      index: {
        start: (row) => store.traceStart(row),
        end: (id, endedAt, outcome, tools) => store.traceEnd(id, endedAt, outcome, tools),
      },
      logger: deps.logger,
    }),
    files: createContextFiles({ home: deps.home, stateDir: deps.stateDir }),
    schedule,
    undoCards,
    ownerName: () => firstName(deps.host.selfName?.()) || "owner",
    sayOwner: (text) => deps.sendSelf(text),
    audit: (entry) => deps.audit(entry),
    logger: deps.logger,
  });

  // Maintenance: pruning of the database and the trace index (retention from the constants) and browser leftovers in
  // `$TMPDIR`. Runs at startup and every `maintenanceIntervalMs`, not only at startup.
  let cancelMaintenance: (() => void) | null = null;
  const maintain = async (): Promise<void> => {
    const now = deps.clock.now();
    store.prune(now - GROUP_LIMITS.seenRetentionMs);
    store.traceForget(now - TRACE_RETENTION_DAYS * 24 * HOUR_MS);
    const removed = await sweepStaleGroupTempDirs(deps.browserTmpRoot ?? tmpdir(), now);
    if (removed > 0) deps.logger.warn({ removed }, "group browser leftovers removed from the temp folder");
  };
  const scheduleMaintenance = (): void => {
    cancelMaintenance = deps.clock.setTimer(() => {
      void maintain()
        .catch((error) =>
          deps.logger.warn(
            { err: error instanceof Error ? error.message : String(error) },
            "group maintenance failed",
          ),
        )
        .finally(() => {
          if (cancelMaintenance) scheduleMaintenance();
        });
    }, GROUP_LIMITS.maintenanceIntervalMs);
  };

  const parts: GroupAssistantParts = {
    engine,
    undoCards,
    start: () => {
      void maintain().catch((error) =>
        deps.logger.warn(
          { err: error instanceof Error ? error.message : String(error) },
          "group maintenance failed",
        ),
      );
      scheduleMaintenance();
      engine.start();
      deps.logger.info({ groups: deps.groups().filter((g) => g.enabled).length }, "group assistant started");
    },
    stop: () => {
      cancelMaintenance?.();
      cancelMaintenance = null;
      engine.stop();
      void hub?.stop();
    },
  };
  return parts;
}
