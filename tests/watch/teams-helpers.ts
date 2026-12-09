/**
 * Test pieces for the Teams source: a SQLite database in a temporary file (reopenable), an event builder and an
 * in-memory `TeamsClient` that implements the port (the third-party text only exists here, never in the engine).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SqliteWatchStore } from "../../src/watch/store.js";
import {
  type TeamsChatInfo,
  type TeamsClient,
  type TeamsEventBatch,
  type TeamsInboundEvent,
  type TeamsMessageView,
  teamsChatRef,
} from "../../src/watch/teams/contract.js";

export const ACCOUNT = "work";
export const CHAT_CAROL = "19:carol-oneonone@unq.gbl.spaces";
export const CHAT_GROUP = "19:project-group@thread.v2";
export const REF_CAROL = teamsChatRef(ACCOUNT, CHAT_CAROL);
export const REF_GROUP = teamsChatRef(ACCOUNT, CHAT_GROUP);

export interface TempWatchDb {
  path: string;
  /** Opens (or reopens) the SAME file, like a daemon that restarts. */
  open(): { db: DatabaseSync; store: SqliteWatchStore };
  cleanup(): void;
}

export function tempWatchDb(): TempWatchDb {
  const dir = mkdtempSync(join(tmpdir(), "watch-teams-"));
  const path = join(dir, "agent.sqlite");
  const opened: DatabaseSync[] = [];
  return {
    path,
    open() {
      const db = new DatabaseSync(path);
      opened.push(db);
      return { db, store: new SqliteWatchStore(db) };
    },
    cleanup() {
      for (const db of opened) if (db.isOpen) db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

let counter = 0;

export function teamsEvent(over: Partial<TeamsInboundEvent> = {}): TeamsInboundEvent {
  counter += 1;
  return {
    id: `${ACCOUNT}|${over.chatId ?? CHAT_CAROL}|m${counter}|1|created`,
    kind: "message.created",
    account: ACCOUNT,
    chatId: CHAT_CAROL,
    chatType: "oneOnOne",
    occurredAt: 1_800_000_000_000,
    fromSelf: false,
    mentionsSelf: false,
    ...over,
  };
}

export function teamsBatch(
  events: TeamsInboundEvent[],
  over: Partial<TeamsEventBatch> = {},
): TeamsEventBatch {
  return { account: ACCOUNT, events, cursor: `cursor-${counter}`, gap: false, ...over };
}

/** In-memory Teams: returns the chat's messages from newest to oldest, like the Teams CLI. */
export class FakeTeamsClient implements TeamsClient {
  readonly messages = new Map<string, TeamsMessageView[]>();
  readonly calls: { account: string; chatId: string; limit: number }[] = [];
  failWith: Error | null = null;

  add(chatId: string, message: TeamsMessageView): void {
    this.messages.set(chatId, [...(this.messages.get(chatId) ?? []), message]);
  }

  async listChats(): Promise<TeamsChatInfo[]> {
    return [];
  }

  async listMessages(account: string, chatId: string, limit: number): Promise<TeamsMessageView[]> {
    this.calls.push({ account, chatId, limit });
    if (this.failWith) throw this.failWith;
    return [...(this.messages.get(chatId) ?? [])].sort((a, b) => b.at - a.at).slice(0, limit);
  }
}
