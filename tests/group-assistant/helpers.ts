/**
 * Test pieces of the group assistant: fake host (live events, history, sending with an outbound ledger and echo),
 * in-memory fake `amesh` and the owner's group configuration. What runs is the real engine code.
 */
import { DatabaseSync } from "node:sqlite";
import type { InboundListener } from "../../src/core/agent-ports.js";
import type { ListMessagesInput } from "../../src/core/api.js";
import type { Message } from "../../src/core/types.js";
import type { ContextFilesPort } from "../../src/group-assistant/context-files.js";
import {
  GroupAssistantEngine,
  type GroupBrowserPort,
  type GroupEngineDeps,
  type GroupPhotos,
  type GroupRun,
  type GroupRunOptions,
  type GroupTranscriber,
  type HeardVoice,
  type PreparedPhoto,
} from "../../src/group-assistant/engine.js";
import {
  type AmeshPort,
  type AmeshRoutine,
  type NewRoutine,
  ScheduleController,
} from "../../src/group-assistant/schedule.js";
import { SqliteShoppingListStore } from "../../src/group-assistant/shopping-list.js";
import type { SkillsPort } from "../../src/group-assistant/skills.js";
import { SqliteGroupStore } from "../../src/group-assistant/store.js";
import { ScheduleUndoCards } from "../../src/group-assistant/undo-cards.js";
import type { GroupAssistantConfig } from "../../src/policy/group-assistant-config.js";
import { FakeClock } from "../helpers/fake-clock.js";

export const OWNER = "5511900000001@s.whatsapp.net";
export const MEMBER = "5511900000002@s.whatsapp.net";
export const STRANGER = "5511955550000@s.whatsapp.net";
export const GROUP = "120363000000000001@g.us";
export const OTHER_GROUP = "120363999999999999@g.us";
export const ROUTINE = "apartment-search-8am";
export const ROUTINE_COMMAND = 'claude -p --resume abc --dangerously-skip-permissions "$(cat prompt.md)"';

export const quietLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

export function groupConfig(over: Partial<GroupAssistantConfig> = {}): GroupAssistantConfig {
  return {
    jid: GROUP,
    name: "Product and apartment research",
    allowedSenders: [OWNER, MEMBER],
    contextFiles: ["/vault/Criteria.md"],
    schedules: [ROUTINE],
    maxRepliesPerHour: 12,
    maxPhotosPerHour: 20,
    browser: false,
    skills: [],
    enabled: true,
    ...over,
  };
}

export class FakeGroupHost {
  readonly messages: Message[] = [];
  readonly sent: { chat: string; text: string; replyToMessageId?: string }[] = [];
  readonly ledger = new Set<string>();
  ledgerChats: ReadonlySet<string> = new Set();
  readonly media: { chat: string; path: string; caption?: string; sentAfterText: number }[] = [];
  failMedia = false;
  failSend = false;
  private listeners: InboundListener[] = [];
  private seq = 100;
  private sentCount = 0;

  constructor(private readonly clock: FakeClock) {}

  onInbound(listener: InboundListener): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  setOutboundLedgerChats(jids: ReadonlySet<string>): void {
    this.ledgerChats = jids;
  }

  has(chat: string, id: string): boolean {
    return this.ledger.has(`${chat.toLowerCase()}|${id}`);
  }

  async listMessages(input: ListMessagesInput): Promise<{ items: Message[]; nextCursor: string | null }> {
    const all = this.messages
      .filter((m) => m.chatJid === input.chat && (input.after === undefined || m.timestamp > input.after))
      .sort((a, b) => b.timestamp - a.timestamp || b.seq - a.seq);
    const offset = input.cursor ? Number(input.cursor) : 0;
    const limit = input.limit ?? 30;
    const items = all.slice(offset, offset + limit);
    return { items, nextCursor: offset + limit < all.length ? String(offset + limit) : null };
  }

  async sendText(input: {
    chat: string;
    text: string;
    replyToMessageId?: string;
  }): Promise<{ outcome: string }> {
    if (this.failSend) throw new Error("send failed");
    this.sentCount += 1;
    const id = `3EB0BOT${this.sentCount}`;
    // Like WaService: the outbound ledger receives the id BEFORE sending, so the echo is recognized.
    if (this.ledgerChats.has(input.chat.toLowerCase())) this.ledger.add(`${input.chat.toLowerCase()}|${id}`);
    this.sent.push(input);
    // The echo comes back as a fromMe message of the group itself.
    this.push({ id, chatJid: input.chat, fromMe: true, senderJid: OWNER, text: input.text });
    return { outcome: "sent" };
  }

  async sendMedia(input: {
    chat: string;
    kind: "image";
    path: string;
    caption?: string;
  }): Promise<{ outcome: string }> {
    if (this.failMedia) throw new Error("media send failed");
    this.sentCount += 1;
    const id = `3EB0IMG${this.sentCount}`;
    // Like WaService: the outbound ledger receives the id BEFORE sending (the bot's image never becomes a request).
    if (this.ledgerChats.has(input.chat.toLowerCase())) this.ledger.add(`${input.chat.toLowerCase()}|${id}`);
    this.media.push({ ...input, sentAfterText: this.sent.length });
    this.push({
      id,
      chatJid: input.chat,
      fromMe: true,
      senderJid: OWNER,
      kind: "image",
      text: input.caption ?? null,
    });
    return { outcome: "sent" };
  }

  /** Stores the message (like the daemon) and notifies the listeners. */
  push(over: Partial<Message> & { chatJid?: string }, live = true): Message {
    this.seq += 1;
    const message: Message = {
      id: `P${this.seq}`,
      chatJid: GROUP,
      senderJid: MEMBER,
      senderName: "Bob (Spouse)",
      fromMe: false,
      timestamp: this.clock.now(),
      kind: "text",
      text: "hi",
      quotedMessageId: null,
      forwarded: false,
      media: null,
      starred: false,
      edited: false,
      deleted: false,
      reactions: {},
      ...over,
      seq: this.seq,
    };
    this.messages.push(message);
    if (live) {
      for (const l of this.listeners) l({ message, history: false, receivedAt: this.clock.now() });
    }
    return message;
  }

  /** Message the owner typed on the phone (same account as the bot, `fromMe`). */
  ownerSays(text: string): Message {
    return this.push({ fromMe: true, senderJid: OWNER, senderName: "Alice", text });
  }

  /** Voice note from the member (no text, as it arrives from WhatsApp). */
  memberSendsVoice(over: Partial<Message> = {}): Message {
    return this.push({ senderJid: MEMBER, kind: "voice", text: null, ...over });
  }

  memberSays(text: string): Message {
    return this.push({ fromMe: false, senderJid: MEMBER, text });
  }
}

/** In-memory `amesh` with the same shape as `routine list --json`. */
export class FakeAmesh implements AmeshPort {
  readonly routines: AmeshRoutine[] = [];
  readonly calls: string[] = [];
  failOn: ((call: string) => boolean) | null = null;
  private n = 0;

  constructor(initial: Partial<AmeshRoutine>[] = [baseRoutine()]) {
    for (const r of initial) this.routines.push({ ...baseRoutine(), ...r });
  }

  async list(): Promise<AmeshRoutine[]> {
    return this.routines.map((r) => ({ ...r, task: { ...r.task } }));
  }

  async add(routine: NewRoutine): Promise<void> {
    const call = `add ${routine.name} ${routine.cron}${routine.enabled ? "" : " disabled"}`;
    if (this.failOn?.(call)) throw new Error("amesh refused");
    this.calls.push(call);
    this.n += 1;
    this.routines.push({
      id: `id-${this.n}-aaaaaaaa`,
      name: routine.name,
      cron: routine.cron,
      enabled: routine.enabled,
      overlap: routine.overlap,
      catch_up: routine.catchUp ? "once" : false,
      task: { ...routine.task },
    });
  }

  async remove(id: string): Promise<void> {
    const found = this.routines.find((r) => r.id === id);
    const call = `rm ${found?.name ?? id}`;
    if (this.failOn?.(call)) throw new Error("amesh refused");
    this.calls.push(call);
    const at = this.routines.findIndex((r) => r.id === id);
    if (at >= 0) this.routines.splice(at, 1);
  }

  crons(): string[] {
    return this.routines.map((r) => `${r.name}|${r.cron}|${r.enabled ? "on" : "off"}`).sort();
  }
}

export function baseRoutine(): AmeshRoutine {
  return {
    id: "01a222af-e904-72dd-9ba5-49c72eb1d695",
    name: ROUTINE,
    cron: "0 8 * * *",
    enabled: true,
    overlap: "skip",
    catch_up: "once",
    task: { kind: "shell", command: ROUTINE_COMMAND, cwd: "/vault" },
  };
}

export const FILES: ContextFilesPort = {
  expand: async (entry) => [entry],
  read: async () => "Criteria: 3 bedrooms, up to $4,500 rent, Springfield or Shelbyville.",
};

export interface EngineRig {
  clock: FakeClock;
  host: FakeGroupHost;
  store: SqliteGroupStore;
  /** Shopping list of the groups with purpose `shopping_list`. */
  list: SqliteShoppingListStore;
  amesh: FakeAmesh;
  engine: GroupAssistantEngine;
  /** "Undo" cards of the schedule-change notices. */
  undoCards: ScheduleUndoCards;
  /** Messages the fake transcriber received, and its answer (change `result` to simulate a failure). */
  heard: { ids: string[]; result: (message: Message) => HeardVoice };
  /** Photos prepared by the fake port, by URL, and what it answers (default: all fine). */
  photos: { urls: string[]; cleaned: string[]; result: (url: string) => PreparedPhoto };
  prompts: string[];
  /** Options passed to the model runner on each call (`browser`, session window). */
  runOptions: (GroupRunOptions | undefined)[];
  runs: { next: Partial<GroupRun> | null };
  owner: string[];
  audits: { action: string; outcome: string; detail: string }[];
  paused: { value: boolean };
  groups: { value: GroupAssistantConfig[] };
  /** Recorded outcome of a message (`null` if never seen). */
  outcomeOf(messageId: string): string | null;
  /** Advances the clock past the end of the burst and waits for the run to finish. */
  settle(): Promise<void>;
}

export function engineRig(
  over: {
    groups?: GroupAssistantConfig[];
    reply?: string | ((prompt: string) => string);
    run?: Partial<GroupRun>;
    voice?: ((message: Message) => HeardVoice) | null;
    photoResult?: (url: string) => PreparedPhoto;
    browser?: GroupBrowserPort;
    skills?: SkillsPort;
    /** Replaces the model runner (to control the instant a run finishes). */
    runner?: GroupEngineDeps["runner"];
    /** Per-run trace (JSONL file), to count the model runs. */
    tracer?: GroupEngineDeps["tracer"];
  } = {},
): EngineRig {
  const clock = new FakeClock();
  const host = new FakeGroupHost(clock);
  const db = new DatabaseSync(":memory:");
  const store = new SqliteGroupStore(db as never);
  const list = new SqliteShoppingListStore(db as never);
  const amesh = new FakeAmesh();
  const prompts: string[] = [];
  const runOptions: (GroupRunOptions | undefined)[] = [];
  const owner: string[] = [];
  const audits: EngineRig["audits"] = [];
  const paused = { value: false };
  const groups = { value: over.groups ?? [groupConfig()] };
  const runs: EngineRig["runs"] = { next: over.run ?? null };
  const heard: EngineRig["heard"] = {
    ids: [],
    result: over.voice ?? (() => ({ ok: true, text: "is there a garage in the second apartment?" })),
  };
  const transcriber: GroupTranscriber = {
    transcribe: async (message) => {
      heard.ids.push(message.id);
      return heard.result(message);
    },
  };
  const photos: EngineRig["photos"] = {
    urls: [],
    cleaned: [],
    result:
      over.photoResult ??
      ((url) => ({
        ok: true,
        path: `/outbox/${url.split("/").at(-1)}.jpg`,
        bytes: 1234,
        host: new URL(url).hostname,
        cleanup: async () => {
          photos.cleaned.push(url);
        },
      })),
  };
  const photoPort: GroupPhotos = {
    prepare: async (url) => {
      photos.urls.push(url);
      return photos.result(url);
    },
    prepareBytes: async (bytes) => {
      const id = `bytes:${bytes.length}`;
      photos.urls.push(id);
      return photos.result(`https://browser.local/${bytes.length}`);
    },
  };
  const undoCards = new ScheduleUndoCards(() => clock.now());
  const deps: GroupEngineDeps = {
    clock,
    host,
    groups: () => groups.value,
    store,
    list,
    ledger: host,
    isPaused: () => paused.value,
    runner: over.runner ?? {
      run: async (prompt, _signal, options) => {
        prompts.push(prompt);
        runOptions.push(options);
        const reply =
          typeof over.reply === "function"
            ? over.reply(prompt)
            : (over.reply ?? "Yes, just open the listing.");
        return {
          ok: true,
          text: reply,
          runId: `run_${prompts.length}`,
          usedWeb: false,
          research: "",
          ...(runs.next ?? {}),
        };
      },
    },
    files: FILES,
    ...(over.voice === null ? {} : { transcriber }),
    photos: photoPort,
    ...(over.skills ? { skills: over.skills } : {}),
    ...(over.browser ? { browser: over.browser } : {}),
    schedule: new ScheduleController({ amesh, store, now: () => clock.now() }),
    undoCards,
    ...(over.tracer ? { tracer: over.tracer } : {}),
    ownerName: () => "Alice",
    sayOwner: async (text) => {
      owner.push(text);
    },
    audit: (entry) => audits.push({ action: entry.action, outcome: entry.outcome, detail: entry.detail }),
    logger: quietLogger,
  };
  const engine = new GroupAssistantEngine(deps);
  engine.start();
  return {
    clock,
    host,
    store,
    list,
    amesh,
    engine,
    undoCards,
    heard,
    photos,
    prompts,
    runOptions,
    runs,
    owner,
    audits,
    paused,
    groups,
    outcomeOf(messageId) {
      const row = db
        .prepare("SELECT outcome FROM group_assistant_seen WHERE message_id = ?")
        .get(messageId) as { outcome?: string } | undefined;
      return row?.outcome ?? null;
    },
    async settle() {
      clock.advance(20_000);
      await engine.flush();
      await engine.flush();
    },
  };
}
