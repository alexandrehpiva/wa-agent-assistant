import type { ChangeView, GroupView, HealthResponse, PanelEvent, Subject, View } from "../api/types.js";

/** Test doubles for the browser boundaries (fetch and EventSource). They live only in tests. */

export interface FakeRequest {
  method: string;
  url: URL;
  body: unknown;
  /** Values of the `:name` parts of a pattern route such as `PATCH /api/subjects/:id`. */
  params: Record<string, string>;
}

export interface FakeReply {
  status?: number;
  json: unknown;
}

export type RouteHandler = (request: FakeRequest) => FakeReply | Promise<FakeReply>;

export interface FakeFetch {
  fetchFn: typeof fetch;
  calls: FakeRequest[];
  /** Replaces the handler of one route, for example to simulate a failure from now on. */
  setRoute(route: string, handler: RouteHandler): void;
  count(route: string): number;
}

/** Finds the pattern route (`METHOD /path/:name/...`) that matches, with the values of its `:name` parts. */
function matchPattern(
  routes: Map<string, RouteHandler>,
  method: string,
  pathname: string,
): { handler: RouteHandler; params: Record<string, string> } | null {
  const parts = pathname.split("/");
  for (const [key, handler] of routes) {
    const [routeMethod, routePath] = key.split(" ");
    if (routeMethod !== method || !routePath?.includes(":")) continue;
    const pattern = routePath.split("/");
    if (pattern.length !== parts.length) continue;
    const params: Record<string, string> = {};
    const fits = pattern.every((piece, index) => {
      const actual = parts[index] ?? "";
      if (!piece.startsWith(":")) return piece === actual;
      params[piece.slice(1)] = decodeURIComponent(actual);
      return true;
    });
    if (fits) return { handler, params };
  }
  return null;
}

export function createFakeFetch(initial: Record<string, RouteHandler>): FakeFetch {
  const routes = new Map(Object.entries(initial));
  const calls: FakeRequest[] = [];

  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(String(input), "http://panel.test");
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    const exact = routes.get(`${method} ${url.pathname}`);
    const pattern = exact ? null : matchPattern(routes, method, url.pathname);
    const request = { method, url, body, params: pattern?.params ?? {} };
    calls.push(request);
    const handler = exact ?? pattern?.handler;
    const reply = handler
      ? await handler(request)
      : { status: 404, json: { error: { code: "not_found", message: "not found" } } };
    return new Response(JSON.stringify(reply.json), {
      status: reply.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };

  return {
    fetchFn,
    calls,
    setRoute: (route, handler) => routes.set(route, handler),
    count: (route) => calls.filter((call) => `${call.method} ${call.url.pathname}` === route).length,
  };
}

export class FakeEventSource {
  static instances: FakeEventSource[] = [];
  static reset() {
    FakeEventSource.instances = [];
  }
  static last(): FakeEventSource {
    const last = FakeEventSource.instances.at(-1);
    if (!last) throw new Error("no EventSource was opened");
    return last;
  }

  readyState = 0;
  private listeners = new Map<string, Array<(event: Event) => void>>();

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  close(): void {
    this.readyState = 2;
  }

  open(): void {
    this.readyState = 1;
    this.dispatch("open", new Event("open"));
  }

  emitChange(change: unknown): void {
    this.dispatch("change", new MessageEvent("change", { data: JSON.stringify(change) }));
  }

  /** A `chat` event as the panel sends it: the JSON in `data` and, when it has one, the id in `lastEventId`. */
  emitChat(data: unknown, id?: number): void {
    this.dispatch(
      "chat",
      new MessageEvent("chat", {
        data: JSON.stringify(data),
        ...(id === undefined ? {} : { lastEventId: String(id) }),
      }),
    );
  }

  fail(closed: boolean): void {
    this.readyState = closed ? 2 : 0;
    this.dispatch("error", new Event("error"));
  }

  private dispatch(type: string, event: Event): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

export const minutesAgo = (minutes: number) => Date.now() - minutes * 60_000;

export function makeSubject(overrides: Partial<Subject> & Pick<Subject, "id" | "title">): Subject {
  return {
    status: "",
    state: "open",
    sessions: [],
    openPendingCount: 0,
    lastActivityAt: minutesAgo(5),
    createdAt: minutesAgo(600),
    updatedAt: minutesAgo(5),
    createdBy: "classifier",
    groupId: null,
    locked: false,
    description: null,
    mergedInto: null,
    version: 1,
    ...overrides,
  };
}

export function makeGroup(overrides: Partial<GroupView> & Pick<GroupView, "id" | "title">): GroupView {
  return {
    description: null,
    color: "slate",
    order: 100,
    state: "active",
    locked: false,
    createdBy: "owner",
    createdAt: minutesAgo(900),
    updatedAt: minutesAgo(900),
    version: 1,
    subjectCount: 0,
    ...overrides,
  };
}

export function makeChange(
  overrides: Partial<ChangeView> & Pick<ChangeView, "id" | "op" | "target">,
): ChangeView {
  return {
    actor: "owner",
    reason: null,
    fields: [],
    before: {},
    after: {},
    subjectIds: [],
    groupIds: [],
    affectedEventIds: [],
    affectedEventCount: 0,
    batchId: null,
    causedBy: null,
    undoOf: null,
    undoneBy: null,
    proposalId: null,
    at: minutesAgo(3),
    undone: false,
    ...overrides,
  };
}

export function makeEvent(overrides: Partial<PanelEvent> & Pick<PanelEvent, "id" | "summary">): PanelEvent {
  return {
    subjectId: "s-kitchen",
    kind: "owner_message",
    at: minutesAgo(10),
    sessions: [],
    pending: null,
    source: { type: "whatsapp", messageId: `m-${overrides.id}`, seq: 1 },
    viewId: null,
    movedFrom: null,
    createdBy: "classifier",
    createdAt: minutesAgo(10),
    ...overrides,
  };
}

export function makeView(overrides: Partial<View> & Pick<View, "id" | "title">): View {
  return {
    subjectId: "s-kitchen",
    format: "markdown",
    body: "",
    createdBy: "agent",
    createdAt: minutesAgo(30),
    updatedAt: minutesAgo(30),
    ...overrides,
  };
}

export const healthyHealth: HealthResponse = {
  ok: true,
  version: "0.1.0",
  contractVersion: "0.4.0",
  daemon: { reachable: true, state: "connected" },
  ingest: { lastSeq: 10, lastBatchAt: minutesAgo(2), lastError: null, backfilled: true },
};

export const kitchen = makeSubject({
  id: "s-kitchen",
  title: "Reforma da cozinha",
  status: "Orçamento do marceneiro em análise.",
  sessions: [{ code: "a1b2c3d4", name: "Orçamento" }],
  openPendingCount: 2,
  lastActivityAt: minutesAgo(5),
});
export const trip = makeSubject({
  id: "s-trip",
  title: "Viagem de fim de ano",
  status: "Voos comparados.",
  lastActivityAt: minutesAgo(90),
});
export const contract = makeSubject({
  id: "s-contract",
  title: "Contrato do apartamento",
  status: "Aguardando revisão.",
  openPendingCount: 1,
  lastActivityAt: minutesAgo(1500),
});

export function json(value: unknown, status?: number): FakeReply {
  return { status, json: value };
}

/**
 * A stand-in for the request of an upload. The test decides how it goes: `progress`, `succeed` or `fail`; nothing is
 * sent anywhere. `body` is the form the page built, so a test can read the file and its name.
 */
export class FakeXhr {
  static instances: FakeXhr[] = [];
  static reset() {
    FakeXhr.instances = [];
  }
  static last(): FakeXhr {
    const last = FakeXhr.instances.at(-1);
    if (!last) throw new Error("no upload was started");
    return last;
  }

  method = "";
  url = "";
  withCredentials = false;
  body: FormData | null = null;
  status = 0;
  statusText = "";
  responseText = "";
  aborted = false;
  upload: {
    onprogress: ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null;
  } = {
    onprogress: null,
  };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;

  constructor() {
    FakeXhr.instances.push(this);
  }

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  send(body: FormData): void {
    this.body = body;
  }

  abort(): void {
    this.aborted = true;
    this.onabort?.();
  }

  /** The part of the body that was sent so far, as a fraction. */
  progress(fraction: number): void {
    this.upload.onprogress?.({ lengthComputable: true, loaded: fraction * 1000, total: 1000 });
  }

  succeed(file: unknown): void {
    this.status = 200;
    this.responseText = JSON.stringify({ file });
    this.onload?.();
  }

  fail(status: number, code: string): void {
    this.status = status;
    this.responseText = JSON.stringify({ error: { code, message: code, details: {} } });
    this.onload?.();
  }

  networkError(): void {
    this.onerror?.();
  }

  /** The file the page put in the form. */
  get sentFile(): File | null {
    const value = this.body?.get("file");
    return value instanceof File ? value : null;
  }
}

export const fakeXhrFactory = (): (() => XMLHttpRequest) => () => new FakeXhr() as unknown as XMLHttpRequest;
