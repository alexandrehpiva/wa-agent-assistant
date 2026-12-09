/**
 * Cursor sessions service for the WhatsApp assistant.
 */

import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { processEnv } from "../core/env.js";
import { WaError } from "../core/types.js";
import { desktopBridgeListThreads, desktopBridgeSendMessage, desktopBridgeStatus } from "./bridge.js";
import { type CursorSessionSummary, filterCursorSessions, scanCursorSessions } from "./catalog.js";
import {
  assertCursorSessionId,
  cursorInboxListPending,
  cursorInboxMarkDelivered,
  cursorInboxPreview,
  cursorInboxSend,
} from "./inbox.js";
import { type AgentCliPorts, createChatId, launchCursorSession, realAgentCliPorts } from "./launch.js";
import { DEFAULT_CURSOR_PROJECT_ROOTS } from "./project-path.js";

export interface CursorSessionsConfig {
  enabled: boolean;
  projectsRoots: string[] | null;
  agentCommand: string | null;
  defaultForce: boolean;
  maxConcurrent: number;
}

export interface CursorSessionsServiceDeps {
  config: () => CursorSessionsConfig;
  workspaceCandidates: () => readonly string[];
  resolveAgentCommand: () => string;
  /** Root of the Cursor inbox (`~/.wa-agent/cursor-inbox`). */
  inboxRoot: () => string;
  ports?: AgentCliPorts;
  /** Desktop Bridge port (default: the real one, read from `home`). Injectable in tests. */
  bridge?: DesktopBridgePorts;
  home?: string;
  scrubEnv?: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
}

export interface DesktopBridgePorts {
  status: () => Promise<{ available: boolean }>;
  listThreads: () => Promise<unknown>;
  sendMessage: (input: { threadId: string; text: string; force?: boolean }) => Promise<unknown>;
}

/** State of the chat tab on the owner's screen, according to the bridge: `unknown` when it cannot be known. */
export type CursorTabState = "open" | "closed" | "unknown";

export type CursorWakeResult =
  | { mode: "bridge"; sessionId: string; bridgeStatus: string; inboxDelivered: number }
  | { mode: "headless"; sessionId: string; pid: number; workspace: string; inboxDelivered: number }
  | { mode: "note_only"; sessionId: string; warning: string; inboxDelivered: 0 };

const BRIDGE_ACCEPTED = new Set(["submitted", "queued"]);

/**
 * `sendMessage` is expected to return one of `submitted|queued|not-found|not-sendable|error|timeout`. The exact
 * response shape is not confirmed against a live Cursor desktop bridge, so a bare string and an object with
 * `status` or `result` are both accepted.
 */
function bridgeOutcome(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (typeof raw === "object" && raw !== null) {
    const record = raw as { status?: unknown; result?: unknown };
    if (typeof record.status === "string") return record.status;
    if (typeof record.result === "string") return record.result;
  }
  return "unknown";
}

export class CursorSessionsService {
  private readonly running = new Map<string, { pid: number; startedAt: number }>();

  constructor(private readonly deps: CursorSessionsServiceDeps) {}

  private assertEnabled(): void {
    if (!this.deps.config().enabled) {
      throw new WaError(
        "UNSUPPORTED",
        "cursor session control is disabled (assistant.cursorSessions.enabled)",
      );
    }
  }

  private ports(): AgentCliPorts {
    return this.deps.ports ?? realAgentCliPorts(this.deps.resolveAgentCommand());
  }

  private home(): string {
    return this.deps.home ?? homedir();
  }

  async list(input: { query?: string; limit?: number }): Promise<CursorSessionSummary[]> {
    this.assertEnabled();
    const cfg = this.deps.config();
    const sessions = await scanCursorSessions({
      home: this.home(),
      projectRoots: cfg.projectsRoots ?? [...DEFAULT_CURSOR_PROJECT_ROOTS],
      workspaceCandidates: this.deps.workspaceCandidates(),
    });
    return filterCursorSessions(sessions, input.query, input.limit ?? 30);
  }

  async status(sessionId: string): Promise<CursorSessionSummary & { pendingInbox: number }> {
    this.assertEnabled();
    const id = sessionId.toLowerCase();
    const all = await this.list({ limit: 500 });
    const hit = all.find((s) => s.sessionId === id);
    if (!hit) throw new WaError("NOT_FOUND", "no Cursor session with that id");
    const pending = await cursorInboxListPending(this.deps.inboxRoot(), id);
    return { ...hit, pendingInbox: pending.length };
  }

  private bridgePorts(): DesktopBridgePorts {
    return (
      this.deps.bridge ?? {
        status: () => desktopBridgeStatus(this.home()),
        listThreads: () => desktopBridgeListThreads(this.home()),
        sendMessage: (input) => desktopBridgeSendMessage(this.home(), input),
      }
    );
  }

  /**
   * Is the chat open on screen? Only the bridge knows (`listThreads` = live tabs). Bridge off, unreadable list
   * or any error = `unknown`, never "closed".
   */
  async tabState(sessionId: string): Promise<CursorTabState> {
    const bridge = this.bridgePorts();
    try {
      if (!(await bridge.status()).available) return "unknown";
      const raw = await bridge.listThreads();
      const threads = (raw as { threads?: unknown } | null)?.threads;
      if (!Array.isArray(threads)) return "unknown";
      const id = sessionId.toLowerCase();
      const open = threads.some((t) => {
        const threadId = (t as { id?: unknown } | null)?.id;
        return typeof threadId === "string" && threadId.toLowerCase() === id;
      });
      return open ? "open" : "closed";
    } catch {
      return "unknown";
    }
  }

  async create(input: {
    workspace: string;
    prompt: string;
    name?: string;
  }): Promise<{ sessionId: string; pid: number; workspace: string }> {
    this.assertEnabled();
    await assertDir(input.workspace);
    const sessionId = await createChatId(this.ports());
    // A chat we just created is not open in any tab: headless is safe.
    const launched = await this.runHeadless({
      sessionId,
      prompt: input.name ? `[session name: ${input.name}]\n\n${input.prompt}` : input.prompt,
      workspace: input.workspace,
      force: this.deps.config().defaultForce,
    });
    return { sessionId, pid: launched.pid, workspace: input.workspace };
  }

  /**
   * Wakes an existing chat. Open tab: through the bridge. Closed tab (the bridge says so): headless. Unknown (bridge
   * off): only the note in the inbox plus a warning, unless the caller explicitly asks for `headless: true`.
   */
  async launch(input: {
    sessionId: string;
    prompt: string;
    workspace?: string;
    force?: boolean;
    headless?: boolean;
  }): Promise<CursorWakeResult> {
    this.assertEnabled();
    const id = assertCursorSessionId(input.sessionId);
    const summary = await this.status(id).catch(() => null);
    return this.wake({
      id,
      prompt: input.prompt,
      workspace: input.workspace ?? summary?.workspace ?? null,
      ...(input.force === undefined ? {} : { force: input.force }),
      explicitHeadless: input.headless === true,
      storePromptAsNote: true,
    });
  }

  async inboxSend(input: { sessionId: string; text: string; wake?: boolean }) {
    this.assertEnabled();
    const id = assertCursorSessionId(input.sessionId);
    // The chat must exist in the catalog: a failed lookup (NOT_FOUND included) stops the send.
    const summary = await this.status(id);
    const note = await cursorInboxSend(this.deps.inboxRoot(), id, input.text);
    if (!input.wake) return { note, woken: false as const, mode: "note_only" as const };
    const wake = await this.wake({
      id,
      prompt:
        "There are new messages in the WhatsApp assistant inbox (already included above). Read and handle them; answer in the chat.",
      workspace: summary?.workspace ?? null,
      explicitHeadless: false,
      storePromptAsNote: false,
    });
    return { note, woken: wake.mode !== "note_only", ...wake };
  }

  private async wake(input: {
    id: string;
    prompt: string;
    workspace: string | null;
    force?: boolean;
    explicitHeadless: boolean;
    storePromptAsNote: boolean;
  }): Promise<CursorWakeResult> {
    const root = this.deps.inboxRoot();
    const state = await this.tabState(input.id);
    const noteOnly = async (warning: string): Promise<CursorWakeResult> => {
      if (input.storePromptAsNote) await cursorInboxSend(root, input.id, input.prompt);
      return { mode: "note_only", sessionId: input.id, warning, inboxDelivered: 0 };
    };

    if (state === "open") {
      const { notes, promptBlock } = await cursorInboxPreview(root, input.id);
      const text = promptBlock ? `${promptBlock}\n\n---\n\n${input.prompt}` : input.prompt;
      let outcome = "error";
      try {
        outcome = bridgeOutcome(await this.bridgePorts().sendMessage({ threadId: input.id, text }));
      } catch {
        // falls through to the note below
      }
      if (!BRIDGE_ACCEPTED.has(outcome)) {
        return noteOnly(
          `The chat is open on screen but the Desktop Bridge did not accept the message (${outcome}); the note stays in the box and no parallel headless session was started.`,
        );
      }
      await cursorInboxMarkDelivered(root, input.id, notes);
      return { mode: "bridge", sessionId: input.id, bridgeStatus: outcome, inboxDelivered: notes.length };
    }

    if (state === "unknown" && !input.explicitHeadless) {
      return noteOnly(
        "Could not tell whether this chat is open on screen (Desktop Bridge off or unreadable), so no headless session was started to avoid a parallel run on an open chat; the note is in the box. To run it without a window anyway, repeat with headless=true.",
      );
    }

    if (!input.workspace) {
      throw new WaError(
        "INVALID_INPUT",
        "workspace unknown for this chat; pass workspace explicitly (path of the project folder)",
      );
    }
    await assertDir(input.workspace);
    const { notes, promptBlock } = await cursorInboxPreview(root, input.id);
    const prompt = promptBlock ? `${promptBlock}\n\n---\n\n${input.prompt}` : input.prompt;
    const launched = await this.runHeadless({
      sessionId: input.id,
      prompt,
      workspace: input.workspace,
      force: input.force ?? this.deps.config().defaultForce,
    });
    // Notes count as delivered only after the process is up.
    await cursorInboxMarkDelivered(root, input.id, notes);
    return {
      mode: "headless",
      sessionId: input.id,
      pid: launched.pid,
      workspace: input.workspace,
      inboxDelivered: notes.length,
    };
  }

  private async runHeadless(input: {
    sessionId: string;
    prompt: string;
    workspace: string;
    force: boolean;
  }): Promise<{ pid: number }> {
    const cfg = this.deps.config();
    if (this.running.size >= cfg.maxConcurrent) {
      throw new WaError("RATE_LIMITED", `at most ${cfg.maxConcurrent} Cursor launches may run at once`);
    }
    const id = input.sessionId.toLowerCase();
    const env = this.deps.scrubEnv ? this.deps.scrubEnv(processEnv()) : processEnv();
    let launched: Awaited<ReturnType<typeof launchCursorSession>>;
    try {
      launched = await launchCursorSession(this.ports(), {
        sessionId: id,
        workspace: input.workspace,
        prompt: input.prompt,
        force: input.force,
        env,
      });
    } catch (err) {
      throw new WaError(
        "UNSUPPORTED",
        `could not start the Cursor agent (${err instanceof Error ? err.message : String(err)}); the notes stay in the box`,
      );
    }
    this.running.set(id, { pid: launched.pid, startedAt: Date.now() });
    launched.child.on("exit", () => {
      this.running.delete(id);
    });
    return { pid: launched.pid };
  }

  async inboxList(sessionId: string) {
    this.assertEnabled();
    const notes = await cursorInboxListPending(this.deps.inboxRoot(), assertCursorSessionId(sessionId));
    return { items: notes };
  }

  async bridgeStatus() {
    this.assertEnabled();
    return desktopBridgeStatus(this.home());
  }

  async bridgeListThreads() {
    this.assertEnabled();
    try {
      return await desktopBridgeListThreads(this.home());
    } catch (err) {
      throw new WaError("UNSUPPORTED", err instanceof Error ? err.message : String(err));
    }
  }

  async bridgeSend(input: { threadId: string; text: string; force?: boolean }) {
    this.assertEnabled();
    assertCursorSessionId(input.threadId);
    try {
      return await desktopBridgeSendMessage(this.home(), input);
    } catch (err) {
      throw new WaError("UNSUPPORTED", err instanceof Error ? err.message : String(err));
    }
  }
}

async function assertDir(dir: string): Promise<void> {
  try {
    await access(dir);
  } catch {
    throw new WaError("INVALID_INPUT", `workspace does not exist: ${dir}`);
  }
}
