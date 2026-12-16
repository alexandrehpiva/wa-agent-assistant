import { act, screen, waitFor } from "@testing-library/react";
import {
  CHAT_FLAGS,
  type ChatFileEntry,
  type ChatFlag,
  type ChatMessage,
  type ChatPin,
  type ChatSearchResult,
  type ChatSseData,
  type ChatStateOutput,
  type ChatSummary,
  type OwnerRequestDetail,
} from "@wa-agent/contracts";
import type { ReactNode } from "react";
import { vi } from "vitest";
import {
  createFakeFetch,
  FakeEventSource,
  type FakeFetch,
  FakeXhr,
  fakeXhrFactory,
  json,
  type RouteHandler,
} from "../../test/fakes.js";
import { renderApp } from "../../test/render-app.js";
import { baseRoutes } from "../../test/routes.js";
import { chatState, event, message, page } from "./chat-fixtures.js";

/**
 * A fake assistant behind the panel's chat routes, and the helpers that drive the screen against it. The routes answer
 * like the real ones (the contract's shapes and error codes); the tests read what the browser sent from `sent`, `cancels`
 * and so on, and push events to the page the way the panel's stream would.
 */
export interface FakeChat {
  routes: Record<string, RouteHandler>;
  state: ChatStateOutput;
  messages: ChatMessage[];
  sent: Array<Record<string, unknown>>;
  decisions: Array<{ id: string; decision: unknown }>;
  codes: string[];
  cancels: number;
  newConversations: number;
  /** What `POST /api/chat/messages` answers; by default it stores the message as the assistant would. */
  failSend: boolean;
  decideAnswer: { status: number; code?: string; state?: string };
  gateAnswer: {
    status: number;
    code?: string;
    result?: "accepted" | "rejected";
    attemptsLeft?: number;
    details?: unknown;
  };
  /** `GET /api/chat/state` answers this error instead of the state (the channel is off, the assistant is down). */
  stateError: { status: number; code: string } | null;
  commands: Array<{ name: string; description: string; kind?: "command" | "skill"; origin?: string }>;
  /** What `GET /api/chat/messages?around=` answers, by message id (the page around a quote's original). */
  around: Record<string, ChatMessage[]>;
  /** Pins kept by the fake: `POST` and `DELETE /api/chat/messages/:id/pin` change them. */
  pins: ChatPin[];
  pinsMax: number;
  /** `GET /api/chat/files` answers these by direction. */
  files: { received: ChatFileEntry[]; sent: ChatFileEntry[] };
  fileQueries: Array<Record<string, string>>;
  /** The newest page holds at most this many messages (a test makes it small to have older ones to fetch). */
  pageSize: number;
  /** The queries `GET /api/chat/messages` received, in order. */
  historyQueries: Array<Record<string, string>>;
  /** `GET /api/chat/messages?before=` answers this error instead of the page (to try again afterwards). */
  olderError: boolean;
  /** The summary the fake holds, and what `GET`, `PUT` and `DELETE /api/chat/summary` did to it. */
  summary: ChatSummary | null;
  summaryPuts: string[];
  summaryDeletes: number;
  summaryError: boolean;
  /** `GET /api/chat/search` answers by the query (the words are matched as a plain substring). */
  searches: string[];
  searchError: boolean;
  /** The flag calls the fake received (`PUT` and `DELETE /api/chat/messages/:id/flags/:flag`) and the flags asked to `GET /api/chat/flagged`. */
  flagCalls: Array<{ id: string; flag: string; on: boolean }>;
  flaggedQueries: string[];
  /** The flag routes answer a 503 instead. */
  flagFail: boolean;
  /** The requests the daemon holds for the owner, by key (`GET /api/owner-requests/:key`), and the decisions the fake received. */
  ownerRequests: Record<string, OwnerRequestDetail>;
  ownerDecisions: Array<{ key: string; decision: string; code?: string }>;
  /** What `POST /api/owner-requests/:key/decide` answers. */
  ownerDecideAnswer: { status: number; code?: string; details?: Record<string, unknown> };
}

export function createFakeChat(
  initial: { state?: Partial<ChatStateOutput>; messages?: ChatMessage[] } = {},
): FakeChat {
  const chat: FakeChat = {
    routes: baseRoutes(),
    state: chatState(initial.state),
    messages: initial.messages ?? [],
    sent: [],
    decisions: [],
    codes: [],
    cancels: 0,
    newConversations: 0,
    failSend: false,
    decideAnswer: { status: 200, state: "approved" },
    gateAnswer: { status: 200, result: "accepted", attemptsLeft: 3 },
    stateError: null,
    commands: [
      { name: "new", description: "Começar uma conversa nova" },
      { name: "cancel", description: "Parar o que está rodando" },
    ],
    around: {},
    pins: [],
    pinsMax: 3,
    files: { received: [], sent: [] },
    fileQueries: [],
    pageSize: 1000,
    historyQueries: [],
    olderError: false,
    summary: null,
    summaryPuts: [],
    summaryDeletes: 0,
    summaryError: false,
    searches: [],
    searchError: false,
    flagCalls: [],
    flaggedQueries: [],
    flagFail: false,
    ownerRequests: {},
    ownerDecisions: [],
    ownerDecideAnswer: { status: 200 },
  };
  const fail = (status: number, code: string, details: Record<string, unknown> = {}) =>
    json({ error: { code, message: code, details } }, status);
  chat.routes["GET /api/chat/state"] = () =>
    chat.stateError ? fail(chat.stateError.status, chat.stateError.code) : json(chat.state);
  chat.routes["GET /api/chat/messages"] = ({ url }) => {
    chat.historyQueries.push(Object.fromEntries(url.searchParams));
    const around = url.searchParams.get("around");
    const limit = Math.min(Number(url.searchParams.get("limit") ?? chat.pageSize), chat.pageSize);
    if (around !== null) {
      const found = chat.around[around];
      if (found) return json(page(found));
      const index = chat.messages.findIndex((known) => known.id === around);
      if (index < 0) return fail(404, "message_not_found");
      const from = Math.max(0, index - Math.floor(limit / 2));
      const to = Math.min(chat.messages.length, index + Math.floor(limit / 2) + 1);
      return json(
        page(chat.messages.slice(from, to), {
          hasMoreBefore: from > 0,
          hasMoreAfter: to < chat.messages.length,
        }),
      );
    }
    const before = url.searchParams.get("before");
    if (before !== null && chat.olderError) return fail(503, "daemon_unavailable");
    const older =
      before === null ? chat.messages : chat.messages.filter((known) => known.seq < Number(before));
    const slice = older.slice(Math.max(0, older.length - limit));
    return json(page(slice, { hasMoreBefore: slice.length < older.length }));
  };
  chat.routes["GET /api/chat/search"] = ({ url }) => {
    const q = url.searchParams.get("q") ?? "";
    chat.searches.push(q);
    if (chat.searchError) return fail(503, "daemon_unavailable");
    const results: ChatSearchResult[] = chat.messages
      .filter((known) => known.text.toLowerCase().includes(q.toLowerCase()))
      .sort((x, y) => y.seq - x.seq)
      .map((known) => ({
        messageId: known.id,
        seq: known.seq,
        at: known.at,
        role: known.role,
        excerpt: known.text.slice(0, 300),
      }));
    return json({ results });
  };
  chat.routes["GET /api/chat/summary"] = () =>
    chat.summaryError ? fail(503, "daemon_unavailable") : json({ summary: chat.summary });
  chat.routes["PUT /api/chat/summary"] = ({ body }) => {
    const text = (body as { text: string }).text;
    chat.summaryPuts.push(text);
    if (chat.summaryError) return fail(503, "daemon_unavailable");
    chat.summary = { text, at: chat.summary?.at ?? 1_700_000_000_000, edited: true };
    return json({ summary: chat.summary });
  };
  chat.routes["DELETE /api/chat/summary"] = () => {
    chat.summaryDeletes += 1;
    if (chat.summaryError) return fail(503, "daemon_unavailable");
    chat.summary = null;
    return json({ summary: null });
  };
  chat.routes["GET /api/chat/commands"] = () => json({ commands: chat.commands });
  chat.routes["POST /api/chat/messages"] = ({ body }) => {
    chat.sent.push(body as Record<string, unknown>);
    if (chat.failSend) return fail(503, "daemon_unavailable");
    const input = body as {
      clientId: string;
      text: string;
      subjectId?: string;
      replyToId?: string;
      replyToIds?: string[];
      attachmentIds?: string[];
      ownerRequestKey?: string;
    };
    const about = input.ownerRequestKey === undefined ? undefined : chat.ownerRequests[input.ownerRequestKey];
    const originals = (input.replyToIds ?? (input.replyToId ? [input.replyToId] : [])).flatMap((id) => {
      const found = chat.messages.find((known) => known.id === id);
      return found ? [{ id: found.id, excerpt: found.text.slice(0, 300) }] : [];
    });
    const stored = message({
      id: `m${chat.messages.length + 1}`,
      seq: chat.messages.length + 1,
      role: "owner",
      text: input.text,
      clientId: input.clientId,
      subjectId: input.subjectId ?? null,
      replyTo: originals[0] ?? null,
      replyTos: originals,
      ...(about === undefined ? {} : { ownerRequest: { key: about.key, title: about.title } }),
    });
    chat.messages.push(stored);
    return json({ message: stored }, 202);
  };
  chat.routes["POST /api/chat/messages/:id/pin"] = ({ params }) => {
    if (chat.pins.length >= chat.pinsMax) return fail(409, "too_many_pins");
    const target = chat.messages.find((known) => known.id === params.id);
    chat.pins.push({
      messageId: params.id ?? "",
      seq: target?.seq ?? 1,
      role: target?.role ?? "assistant",
      excerpt: target?.text ?? "",
      pinnedAt: chat.pins.length + 1,
    });
    return json({ pins: chat.pins });
  };
  chat.routes["DELETE /api/chat/messages/:id/pin"] = ({ params }) => {
    chat.pins = chat.pins.filter((pin) => pin.messageId !== params.id);
    return json({ pins: chat.pins });
  };
  const changeFlag = (id: string | undefined, flag: string | undefined, on: boolean) => {
    const index = chat.messages.findIndex((known) => known.id === id);
    const target = chat.messages[index];
    if (target === undefined) return fail(404, "message_not_found");
    if (!CHAT_FLAGS.some((known) => known === flag)) return fail(400, "invalid_input");
    const wanted = on ? [...target.flags, flag as ChatFlag] : target.flags.filter((known) => known !== flag);
    const flags = CHAT_FLAGS.filter((known) => wanted.includes(known));
    chat.messages[index] = { ...target, flags };
    chat.flagCalls.push({ id: id ?? "", flag: flag ?? "", on });
    return json({ messageId: target.id, flags });
  };
  chat.routes["PUT /api/chat/messages/:id/flags/:flag"] = ({ params }) =>
    chat.flagFail ? fail(503, "daemon_unavailable") : changeFlag(params.id, params.flag, true);
  chat.routes["DELETE /api/chat/messages/:id/flags/:flag"] = ({ params }) =>
    chat.flagFail ? fail(503, "daemon_unavailable") : changeFlag(params.id, params.flag, false);
  chat.routes["GET /api/chat/flagged"] = ({ url }) => {
    const flag = url.searchParams.get("flag") ?? "";
    chat.flaggedQueries.push(flag);
    if (chat.flagFail) return fail(503, "daemon_unavailable");
    const results = chat.messages
      .filter((known) => known.flags.some((held) => held === flag))
      .sort((x, y) => y.seq - x.seq)
      .map((known) => ({
        messageId: known.id,
        seq: known.seq,
        at: known.at,
        role: known.role,
        excerpt: known.text.slice(0, 300),
        flags: known.flags,
      }));
    return json({ results });
  };
  chat.routes["GET /api/chat/files"] = ({ url }) => {
    chat.fileQueries.push(Object.fromEntries(url.searchParams));
    const direction = url.searchParams.get("direction") === "sent" ? "sent" : "received";
    const before = url.searchParams.get("before");
    const all = chat.files[direction];
    const older = before === null ? all : all.filter((file) => file.createdAt < Number(before));
    return json({ files: older.slice(0, Number(url.searchParams.get("limit") ?? 50)) });
  };
  chat.routes["GET /api/owner-requests/:key"] = ({ params }) => {
    const held = chat.ownerRequests[params.key ?? ""];
    return held === undefined ? fail(404, "not_found") : json(held);
  };
  chat.routes["POST /api/owner-requests/:key/decide"] = ({ params, body }) => {
    const { decision, code } = body as { decision: string; code?: string };
    chat.ownerDecisions.push({ key: params.key ?? "", decision, ...(code === undefined ? {} : { code }) });
    const answer = chat.ownerDecideAnswer;
    if (answer.status !== 200) return fail(answer.status, answer.code ?? "internal", answer.details ?? {});
    return json({ state: decision === "approve" ? "approved" : "denied" });
  };
  chat.routes["POST /api/chat/cancel"] = () => {
    chat.cancels += 1;
    return json({ cancelled: true });
  };
  chat.routes["POST /api/chat/new"] = () => {
    chat.newConversations += 1;
    return json({ rotatedAt: 1 });
  };
  chat.routes["POST /api/chat/approvals/:id/decision"] = ({ params, body }) => {
    chat.decisions.push({ id: params.id ?? "", decision: (body as { decision: unknown }).decision });
    if (chat.decideAnswer.status !== 200)
      return fail(chat.decideAnswer.status, chat.decideAnswer.code ?? "internal");
    return json({ state: chat.decideAnswer.state ?? "approved" });
  };
  chat.routes["POST /api/chat/gates/:id/code"] = ({ body }) => {
    chat.codes.push((body as { code: string }).code);
    const answer = chat.gateAnswer;
    if (answer.status !== 200) {
      return fail(
        answer.status,
        answer.code ?? "internal",
        (answer.details as Record<string, unknown>) ?? {},
      );
    }
    return json({ result: answer.result ?? "accepted", attemptsLeft: answer.attemptsLeft ?? 3 });
  };
  return chat;
}

export interface Page {
  fake: FakeFetch;
  chat: FakeChat;
  user: ReturnType<typeof renderApp>["user"];
  /** Opens the live stream (the panel then reads the chat) and waits for the floating button. */
  openStream(): Promise<void>;
  /** Pushes an event to the page as the panel's stream would. */
  push(data: ChatSseData | Record<string, unknown>, id?: number): void;
}

/** Renders the panel against a fake chat. The stream is not open until `openStream` (the chat waits for it). */
export function renderChat(chat: FakeChat, hash = "", beside?: ReactNode): Page {
  const fake = createFakeFetch(chat.routes);
  FakeXhr.reset();
  const { user } = renderApp(fake, hash, beside, fakeXhrFactory());
  return {
    fake,
    chat,
    user,
    async openStream() {
      act(() => FakeEventSource.last().open());
      await screen.findByRole("button", { name: /Abrir o chat com o assistente/ });
    },
    push(data, id) {
      const stored = (data as { id?: number }).id;
      act(() =>
        FakeEventSource.last().emitChat(data, id ?? (typeof stored === "number" ? stored : undefined)),
      );
    },
  };
}

/** Opens the sheet from the floating button and waits for the conversation. */
export async function openSheet(page: Page): Promise<void> {
  await page.user.click(await screen.findByRole("button", { name: /Abrir o chat com o assistente/ }));
  await screen.findByText("Pronto");
}

/** Makes the screen a phone (the chat is then a sheet and the system back button closes it). */
export function pretendPhone(): () => void {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query.includes("max-width: 860px"),
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
    onchange: null,
  })) as typeof window.matchMedia;
  return () => {
    window.matchMedia = original;
  };
}

export { act, event, FakeXhr, message, screen, vi, waitFor };
