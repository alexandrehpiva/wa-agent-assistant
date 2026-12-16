import { describe, expect, it } from "vitest";
import { NoteKind } from "../../src/core/owner-channel.js";
import {
  OwnerChannelBroker,
  type OwnerChannelPorts,
  RECENT_MS,
  type RequestSink,
  requestFrame,
  VERDICT_WAIT_MS,
} from "../../src/owner-channel/broker.js";
import {
  ChannelClosedReason,
  ErrorCode,
  EventType,
  type OpenRequestParams,
  RequestKind,
  type ServerEvent,
  VerdictOutcome,
} from "../../src/owner-channel/protocol.js";

const NOW = 1_800_000_000_000;
const TEAMS = { id: "teams-cli", label: "Teams" };
const hhmm = (ms: number) => new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

const PARAMS: OpenRequestParams = {
  kind: RequestKind.ApprovalCode,
  title: "Allow sending on Teams",
  lines: [
    "Account: work (organization example.com)",
    "Target: 1:1 conversation with Alice Smith",
    "What changes: the agent will be able to send messages to this conversation through this account.",
  ],
  authenticatorItem: "teams-cli",
  ttlSeconds: 600,
};

interface FakeTimer {
  fn: () => void;
  ms: number;
  cancelled: boolean;
}

function rig(options: { sequence?: number[] } = {}) {
  let now = NOW;
  const sent: string[] = [];
  const logs: string[] = [];
  const timers: FakeTimer[] = [];
  const state = { gate: false, vaultOpen: [] as string[], vaultRecent: [] as string[], sendFails: false };
  const ports: OwnerChannelPorts = {
    sendToOwner: async (text) => {
      if (state.sendFails) throw new Error("offline");
      sent.push(text);
    },
    gateRequestPending: () => state.gate,
    vaultOpenCodes: () => state.vaultOpen,
    vaultRecentCodes: () => state.vaultRecent,
  };
  const sequence = options.sequence ? [...options.sequence] : null;
  let ids = 0;
  const write = (obj: object | string, msg?: string) => logs.push(JSON.stringify([obj, msg]));
  const broker = new OwnerChannelBroker({
    now: () => now,
    logger: { info: write, warn: write },
    setTimer: (fn, ms) => {
      const timer: FakeTimer = { fn, ms, cancelled: false };
      timers.push(timer);
      return {
        cancel: () => {
          timer.cancelled = true;
        },
      };
    },
    newRequestId: () => `req-${++ids}`,
    ...(sequence ? { random: () => sequence.shift() ?? 0 } : {}),
  });
  const events: ServerEvent[] = [];
  const sink: RequestSink = { emit: (event) => void events.push(event) };
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 2));
  return {
    broker,
    ports,
    sent,
    logs,
    timers,
    events,
    sink,
    state,
    settle,
    advance: (ms: number) => {
      now += ms;
    },
    /** Fires the first live timer with this delay. */
    fire: (ms: number) => {
      const timer = timers.find((t) => !t.cancelled && t.ms === ms);
      if (!timer) throw new Error(`no live timer of ${ms} ms`);
      timer.cancelled = true;
      timer.fn();
    },
    live: () => timers.filter((t) => !t.cancelled).length,
    open: async (params: Partial<OpenRequestParams> = {}) => {
      const result = await broker.openRequest(TEAMS, { ...PARAMS, ...params }, sink);
      if (!result.ok) throw new Error(`open failed: ${result.code}`);
      return result.value;
    },
  };
}

describe("OwnerChannelBroker: opening a request", () => {
  it("Given no ports (assistant stopped), When a request opens, Then channel_unavailable and channel is not ready", async () => {
    const r = rig();
    expect(r.broker.channelReady).toBe(false);
    expect(await r.broker.openRequest(TEAMS, PARAMS, r.sink)).toEqual({
      ok: false,
      code: ErrorCode.ChannelUnavailable,
    });
    expect(r.sent).toEqual([]);
  });

  it("Given one open request, When it is announced, Then the owner gets exactly the fixed frame", async () => {
    const r = rig({ sequence: [17, 11, 16] }); // T, M, S
    r.broker.bind(r.ports);
    const opened = await r.open();
    expect(opened).toEqual({ requestId: "req-1", shortCode: "TMS", expiresAt: NOW + 600_000 });
    expect(r.sent).toEqual([
      [
        "Request TMS from a program on your Mac that identifies itself as: Teams (teams-cli)",
        "It was made by a command or an agent session, not by you here in the chat.",
        "Allow sending on Teams",
        "▸ Account: work (organization example . com)",
        "▸ Target: 1:1 conversation with Alice Smith",
        "▸ What changes: the agent will be able to send messages to this conversation through this account.",
        `If you asked for this and it is exactly what you expect, reply with only the 6-digit code for the 'teams-cli' item in your authenticator (not the WhatsApp one). To refuse, reply deny. Valid until ${hhmm(NOW + 600_000)}.`,
        "If you do not recognize the request, do not reply: it expires on its own and nothing changes.",
      ].join("\n"),
    ]);
  });

  it("Given a vault request already open, When a request opens, Then the frame asks for the short code in front", async () => {
    const r = rig({ sequence: [17, 11, 16] });
    r.broker.bind(r.ports);
    r.state.vaultOpen = ["KQE"];
    await r.open();
    const lines = (r.sent[0] as string).split("\n");
    expect(lines[6]).toBe(
      `There are 2 open requests: reply with TMS and the code (e.g. TMS 123456), or deny TMS. The code is the one for the 'teams-cli' item in your authenticator. Valid until ${hhmm(NOW + 600_000)}.`,
    );
    expect(lines).toHaveLength(8);
  });

  it("Given a pending WhatsApp gate request and an open channel request, When another opens, Then three are counted", async () => {
    const r = rig();
    r.broker.bind(r.ports);
    await r.open();
    r.state.gate = true;
    const second = await r.broker.openRequest({ id: "other-tool", label: "Other" }, PARAMS, r.sink);
    expect(second.ok).toBe(true);
    expect(r.sent[1]).toContain("There are 3 open requests");
  });

  it("Given untrusted text with links and control characters, When announced, Then it is one safe line each", async () => {
    const r = rig();
    r.broker.bind(r.ports);
    await r.open({
      title: 'Open "https://evil.example/x"\u0007',
      lines: ["Line with\nbreak and www.example.com"],
    });
    const text = r.sent[0] as string;
    expect(text).not.toContain("https://");
    expect(text).not.toContain('"');
    expect(text).toContain("Open 'evil . example/x'");
    expect(text).toContain("▸ Line with break and www example . com");
  });

  it("Given a title that is only control characters, When opened, Then bad_request and nothing is sent", async () => {
    const r = rig();
    r.broker.bind(r.ports);
    expect(await r.broker.openRequest(TEAMS, { ...PARAMS, title: "\u0007\u0007" }, r.sink)).toEqual({
      ok: false,
      code: ErrorCode.BadRequest,
    });
    expect(r.sent).toEqual([]);
  });

  it("Given the WhatsApp send fails, When a request opens, Then channel_unavailable and no request stays open", async () => {
    const r = rig();
    r.broker.bind(r.ports);
    r.state.sendFails = true;
    const result = await r.broker.openRequest(TEAMS, PARAMS, r.sink);
    expect(result).toEqual({ ok: false, code: ErrorCode.ChannelUnavailable });
    expect(r.broker.openCodes(NOW)).toEqual([]);
    expect(r.live()).toBe(0);
  });
});

describe("OwnerChannelBroker: short code", () => {
  it("Given many requests, When codes are drawn, Then each has 3 letters without I and O", async () => {
    const r = rig();
    r.broker.bind(r.ports);
    for (let i = 0; i < 30; i++) {
      const result = await r.broker.openRequest({ id: `tool-${i}`, label: "T" }, PARAMS, r.sink);
      expect(result.ok && /^[A-HJ-NP-Z]{3}$/.test(result.value.shortCode)).toBe(true);
    }
    expect(new Set(r.broker.openCodes(NOW)).size).toBe(30);
  });

  it("Given the draw lands on an open vault code, a recent vault code and an own code, When opening, Then it draws again", async () => {
    // A=0 B=1 C=2 ...; draws: AAA (open vault code), BBB (recent vault code), CCC (channel code), then DDD
    const r = rig({ sequence: [0, 0, 0, 1, 1, 1, 2, 2, 2, 2, 2, 2, 3, 3, 3] });
    r.broker.bind(r.ports);
    r.state.vaultOpen = ["AAA"];
    r.state.vaultRecent = ["bbb"];
    const own = await r.open();
    expect(own.shortCode).toBe("CCC");
    const next = await r.broker.openRequest({ id: "other-tool", label: "Other" }, PARAMS, r.sink);
    expect(next.ok && next.value.shortCode).toBe("DDD");
  });

  it("Given a code closed a moment ago, When opening, Then it is not reused while it is recent", async () => {
    const r = rig({ sequence: [0, 0, 0, 0, 0, 0, 1, 1, 1] });
    r.broker.bind(r.ports);
    const first = await r.open();
    expect(first.shortCode).toBe("AAA");
    r.broker.cancelRequest(first.requestId);
    const second = await r.broker.openRequest(TEAMS, PARAMS, r.sink);
    expect(second.ok && second.value.shortCode).toBe("BBB");
  });

  it("Given the alphabet, When inspected through many draws, Then I and O never appear", async () => {
    const r = rig();
    r.broker.bind(r.ports);
    for (let i = 0; i < 40; i++) {
      const result = await r.broker.openRequest({ id: `tool-${i}`, label: "T" }, PARAMS, r.sink);
      expect(result.ok && /[IO]/.test(result.value.shortCode)).toBe(false);
    }
  });
});

describe("OwnerChannelBroker: owner reply", () => {
  it("Given an open request, When the owner's code is submitted, Then only the sink gets it and the owner text never has it", async () => {
    const r = rig();
    r.broker.bind(r.ports);
    const opened = await r.open();
    r.broker.submit(opened.shortCode, "739104");
    expect(r.events).toEqual([{ type: EventType.Code, requestId: "req-1", code: "739104" }]);
    expect(r.sent.join("\n")).not.toContain("739104");
    expect(r.logs.join("\n")).not.toContain("739104");
  });

  it("Given a code waiting for the verdict, When another code arrives, Then the owner is told it is still checking and the sink gets only one", async () => {
    const r = rig();
    r.broker.bind(r.ports);
    const opened = await r.open();
    r.broker.submit(opened.shortCode, "111111");
    r.broker.submit(opened.shortCode, "222222");
    await r.settle();
    expect(r.events).toHaveLength(1);
    expect(r.sent.at(-1)).toBe(
      `Teams: I am still checking the previous code for request ${opened.shortCode}. Wait for the result before sending another.`,
    );
  });

  it("Given an open request, When the owner denies, Then the provider gets denied, the owner a fixed text and it closes", async () => {
    const r = rig();
    r.broker.bind(r.ports);
    const opened = await r.open();
    r.broker.deny(opened.shortCode);
    expect(r.events).toEqual([{ type: EventType.Denied, requestId: "req-1" }]);
    expect(r.sent.at(-1)).toBe(`Teams: request ${opened.shortCode} denied. Nothing was released.`);
    expect(r.broker.isOpen("req-1")).toBe(false);
    expect(r.live()).toBe(0);
  });

  it("Given a request closed a moment ago, When the owner answers it, Then a fixed late-answer text and the code goes nowhere", async () => {
    const r = rig();
    r.broker.bind(r.ports);
    const opened = await r.open();
    r.broker.deny(opened.shortCode);
    r.broker.submit(opened.shortCode, "739104");
    await r.settle();
    expect(r.events).toHaveLength(1);
    expect(r.sent.at(-1)).toBe(
      `Teams: request ${opened.shortCode} was already closed (expired, denied or completed). Your code was not used.`,
    );
  });

  it("Given a closed request older than ten minutes, When time passes, Then it is no longer recent", async () => {
    const r = rig();
    r.broker.bind(r.ports);
    const opened = await r.open();
    r.broker.deny(opened.shortCode);
    expect(r.broker.recentCodes(NOW)).toEqual([opened.shortCode]);
    r.advance(RECENT_MS + 1);
    expect(r.broker.recentCodes(NOW + RECENT_MS + 1)).toEqual([]);
  });

  it("Given an ambiguity note, When delivered, Then the owner gets the open codes", async () => {
    const r = rig();
    r.broker.bind(r.ports);
    r.broker.note({ kind: NoteKind.Ambiguous, codes: ["TMS", "KQE"] });
    expect(r.sent[0]).toBe(
      "Owner channel: more than one request is open (TMS, KQE). I deleted your reply without using it. Send it again with the short code in front, for example: TMS 123456, or deny TMS.",
    );
  });
});

describe("OwnerChannelBroker: verdict", () => {
  async function checking() {
    const r = rig();
    r.broker.bind(r.ports);
    const opened = await r.open();
    r.broker.submit(opened.shortCode, "739104");
    return { r, opened };
  }

  it("Given accepted, When the verdict arrives, Then the request closes and the owner is told", async () => {
    const { r, opened } = await checking();
    expect(r.broker.verdict(opened.requestId, VerdictOutcome.Accepted)).toBeNull();
    expect(r.broker.isOpen(opened.requestId)).toBe(false);
    expect(r.sent.at(-1)).toBe(
      `Teams: request ${opened.shortCode} approved. The program checked the code itself and the change has been applied.`,
    );
    expect(r.live()).toBe(0);
  });

  it.each([
    [VerdictOutcome.Locked, /locked after repeated wrong codes/],
    [VerdictOutcome.Failed, /could not apply the change/],
  ])("Given %s, When the verdict arrives, Then the request closes", async (outcome, text) => {
    const { r, opened } = await checking();
    expect(r.broker.verdict(opened.requestId, outcome)).toBeNull();
    expect(r.broker.isOpen(opened.requestId)).toBe(false);
    expect(r.sent.at(-1)).toMatch(text);
  });

  it.each([
    [VerdictOutcome.Wrong, /the code did not match for request/],
    [VerdictOutcome.Replayed, /that code was already used for request/],
  ])(
    "Given %s, When the verdict arrives, Then the request stays open and the owner can send another",
    async (outcome, text) => {
      const { r, opened } = await checking();
      expect(r.broker.verdict(opened.requestId, outcome)).toBeNull();
      expect(r.broker.isOpen(opened.requestId)).toBe(true);
      expect(r.sent.at(-1)).toMatch(text);
      expect(r.sent.at(-1)).toContain(`by ${hhmm(NOW + 600_000)}`);
      r.broker.submit(opened.shortCode, "555555");
      expect(r.events.filter((event) => event.type === EventType.Code)).toHaveLength(2);
    },
  );

  it("Given no code was delivered yet, When a verdict arrives, Then no_request", async () => {
    const r = rig();
    r.broker.bind(r.ports);
    const opened = await r.open();
    expect(r.broker.verdict(opened.requestId, VerdictOutcome.Accepted)).toBe(ErrorCode.NoRequest);
    expect(r.broker.verdict("nope", VerdictOutcome.Accepted)).toBe(ErrorCode.NoRequest);
  });

  it("Given the verdict wait of 30 s, When it runs out, Then the owner is told, the provider gets expired and it closes", async () => {
    const { r, opened } = await checking();
    r.fire(VERDICT_WAIT_MS);
    expect(r.events.at(-1)).toEqual({ type: EventType.Expired, requestId: opened.requestId });
    expect(r.sent.at(-1)).toBe(
      `Teams: the program did not answer request ${opened.shortCode} after receiving the code. I do not know whether the change was applied: check in the program itself before trying again.`,
    );
    expect(r.broker.isOpen(opened.requestId)).toBe(false);
    expect(r.broker.verdict(opened.requestId, VerdictOutcome.Accepted)).toBe(ErrorCode.NoRequest);
  });

  it("Given the verdict arrives in time, When it is handled, Then the 30 s timer is cancelled", async () => {
    const { r, opened } = await checking();
    r.broker.verdict(opened.requestId, VerdictOutcome.Wrong);
    expect(r.timers.filter((t) => t.ms === VERDICT_WAIT_MS && !t.cancelled)).toHaveLength(0);
  });

  it("Given a wrong verdict that arrives after the deadline, When handled, Then the request expires right away", async () => {
    const { r, opened } = await checking();
    r.advance(600_001);
    r.fire(600_000); // deadline passes while checking: waits for the verdict
    expect(r.broker.isOpen(opened.requestId)).toBe(true);
    r.broker.verdict(opened.requestId, VerdictOutcome.Wrong);
    expect(r.broker.isOpen(opened.requestId)).toBe(false);
    expect(r.events.at(-1)).toEqual({ type: EventType.Expired, requestId: opened.requestId });
  });
});

describe("OwnerChannelBroker: while checking", () => {
  async function checking() {
    const r = rig();
    r.broker.bind(r.ports);
    const opened = await r.open();
    r.broker.submit(opened.shortCode, "739104");
    return { r, opened };
  }

  it("Given the code already went to the provider, When the owner denies, Then the fixed 'still checking' text is sent and nothing is refused", async () => {
    const { r, opened } = await checking();
    r.broker.deny(opened.shortCode);
    await r.settle();
    expect(r.broker.isOpen(opened.requestId)).toBe(true);
    expect(r.events.map((event) => event.type)).toEqual([EventType.Code]);
    expect(r.sent.at(-1)).toContain("I am still checking the previous code");
    expect(r.broker.verdict(opened.requestId, VerdictOutcome.Accepted)).toBeNull();
  });

  it("Given the code already went to the provider, When the owner sends /cancel, Then the text says to check in the program and never 'Nothing was released'", async () => {
    const { r, opened } = await checking();
    r.broker.cancelAll();
    expect(r.sent.at(-1)).toBe(
      `Teams: request ${opened.shortCode} cancelled, but the code had already gone to the program. Check there whether the change was applied.`,
    );
    expect(r.sent.at(-1)).not.toContain("Nothing was released");
    expect(r.events.at(-1)).toEqual({ type: EventType.Denied, requestId: opened.requestId });
    expect(r.broker.isOpen(opened.requestId)).toBe(false);
  });

  it("Given no verdict in 30 s, When the owner is told, Then the text never says nothing was released", async () => {
    const { r } = await checking();
    r.fire(VERDICT_WAIT_MS);
    expect(r.sent.at(-1)).not.toContain("Nothing was released");
    expect(r.sent.at(-1)).toContain("I do not know whether the change was applied");
  });

  it.each([
    ["the provider connection drops", (r: ReturnType<typeof rig>, id: string) => r.broker.providerGone(id)],
    ["the provider cancels", (r: ReturnType<typeof rig>, id: string) => void r.broker.cancelRequest(id)],
  ])(
    "Given the code already went to the provider, When %s, Then the owner is told to check in the program and never that nothing changed",
    async (_label, leave) => {
      const { r, opened } = await checking();
      leave(r, opened.requestId);
      expect(r.sent.at(-1)).toBe(
        `Teams: the program gave up or closed request ${opened.shortCode} after receiving the code, without reporting a result. I do not know whether the change was applied: check in the program itself before trying again.`,
      );
      expect(r.sent.at(-1)).not.toContain("nothing changed");
      expect(r.broker.isOpen(opened.requestId)).toBe(false);
    },
  );
});

describe("OwnerChannelBroker: deadline, cancellation and shutdown", () => {
  it("Given the deadline, When the timer fires, Then the provider gets expired and the owner a fixed text", async () => {
    const r = rig();
    r.broker.bind(r.ports);
    const opened = await r.open({ ttlSeconds: 120 });
    r.advance(120_000);
    r.fire(120_000);
    expect(r.events).toEqual([{ type: EventType.Expired, requestId: opened.requestId }]);
    expect(r.sent.at(-1)).toBe(
      `Teams: request ${opened.shortCode} expired without a reply. Nothing was released.`,
    );
    expect(r.broker.isOpen(opened.requestId)).toBe(false);
  });

  it("Given the clock passed the deadline but the timer did not fire, When the screen asks for open codes, Then it is expired", async () => {
    const r = rig();
    r.broker.bind(r.ports);
    const opened = await r.open({ ttlSeconds: 60 });
    expect(r.broker.openCodes(NOW + 59_000)).toEqual([opened.shortCode]);
    expect(r.broker.openCodes(NOW + 60_000)).toEqual([]);
    expect(r.broker.recentCodes(NOW + 60_000)).toEqual([opened.shortCode]);
    expect(r.events).toEqual([{ type: EventType.Expired, requestId: opened.requestId }]);
  });

  it("Given an open request, When the provider cancels, Then the owner is told it gave up and nothing changed", async () => {
    const r = rig();
    r.broker.bind(r.ports);
    const opened = await r.open();
    expect(r.broker.cancelRequest(opened.requestId)).toBe(true);
    expect(r.sent.at(-1)).toBe(`Teams: the program gave up on request ${opened.shortCode}; nothing changed.`);
    expect(r.broker.cancelRequest(opened.requestId)).toBe(false);
    expect(r.events).toEqual([]);
  });

  it("Given an open request, When the provider connection drops, Then the request closes and the owner is told", async () => {
    const r = rig();
    r.broker.bind(r.ports);
    const opened = await r.open();
    r.broker.providerGone(opened.requestId);
    expect(r.sent.at(-1)).toBe(
      `Teams: the program gave up or closed before finishing request ${opened.shortCode}; nothing changed.`,
    );
    expect(r.broker.isOpen(opened.requestId)).toBe(false);
  });

  it("Given two open requests, When the owner sends /cancel, Then both get denied", async () => {
    const r = rig();
    r.broker.bind(r.ports);
    await r.open();
    await r.broker.openRequest({ id: "other-tool", label: "Other" }, PARAMS, r.sink);
    r.broker.cancelAll();
    expect(r.events.map((event) => event.type)).toEqual([EventType.Denied, EventType.Denied]);
    expect(r.broker.openCodes(NOW)).toEqual([]);
  });

  it("Given open requests, When the assistant stops, Then each provider gets channel_closed and the channel is not ready", async () => {
    const r = rig();
    r.broker.bind(r.ports);
    await r.open();
    await r.broker.openRequest({ id: "other-tool", label: "Other" }, PARAMS, r.sink);
    r.broker.bind(null);
    expect(r.events).toEqual([
      { type: EventType.ChannelClosed, reason: ChannelClosedReason.AssistantStopped },
      { type: EventType.ChannelClosed, reason: ChannelClosedReason.AssistantStopped },
    ]);
    expect(r.broker.channelReady).toBe(false);
    expect(r.broker.openCodes(NOW)).toEqual([]);
    expect(r.live()).toBe(0);
    expect(await r.broker.openRequest(TEAMS, PARAMS, r.sink)).toEqual({
      ok: false,
      code: ErrorCode.ChannelUnavailable,
    });
  });

  it("Given an open request, When the broker asks if the channel has requests, Then hasOpen is true until it closes", async () => {
    const r = rig();
    r.broker.bind(r.ports);
    expect(r.broker.hasOpen(NOW)).toBe(false);
    const opened = await r.open();
    expect(r.broker.hasOpen(NOW)).toBe(true);
    r.broker.cancelRequest(opened.requestId);
    expect(r.broker.hasOpen(NOW)).toBe(false);
  });
});

describe("OwnerChannelBroker: the requests the panel mirror lists", () => {
  it("Given an open request, When the mirror asks, Then it gets the id, the provider label and the deadline and nothing the program wrote", async () => {
    const r = rig();
    r.broker.bind(r.ports);
    const opened = await r.open({ ttlSeconds: 120 });

    expect(r.broker.openRequests(NOW)).toEqual([
      { requestId: opened.requestId, providerLabel: "Teams", expiresAt: NOW + 120_000 },
    ]);
    r.broker.cancelRequest(opened.requestId);
    expect(r.broker.openRequests(NOW)).toEqual([]);
  });

  it("Given a request past its deadline, When the mirror asks, Then it is not listed", async () => {
    const r = rig();
    r.broker.bind(r.ports);
    await r.open({ ttlSeconds: 60 });

    expect(r.broker.openRequests(NOW + 60_001)).toEqual([]);
  });
});

describe("OwnerChannelBroker: what goes to the log", () => {
  it("Given a full flow, When logged, Then only providerId, kind, shortCode and outcome appear (no title, lines, item or code)", async () => {
    const r = rig();
    r.broker.bind(r.ports);
    const opened = await r.open();
    r.broker.submit(opened.shortCode, "739104");
    r.broker.verdict(opened.requestId, VerdictOutcome.Accepted);
    const log = r.logs.join("\n");
    expect(log).toContain("owner_channel_request_opened");
    expect(log).toContain("teams-cli");
    expect(log).toContain(opened.shortCode);
    expect(log).toContain('"outcome":"accepted"');
    for (const secret of ["739104", "Allow sending", "Alice", "Account: work"]) {
      expect(log).not.toContain(secret);
    }
  });
});

describe("requestFrame", () => {
  it("Given the inputs, When built, Then the title and lines sit between the header and the instruction", () => {
    const frame = requestFrame({
      shortCode: "ABC",
      providerId: "x-tool",
      providerLabel: "X",
      title: "T",
      lines: ["L1", "L2"],
      item: "item",
      expiresAt: NOW,
      openCount: 1,
    }).split("\n");
    expect(frame.slice(2, 5)).toEqual(["T", "▸ L1", "▸ L2"]);
  });
});
