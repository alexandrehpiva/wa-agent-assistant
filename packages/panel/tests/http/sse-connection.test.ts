/** One SSE connection: frames, heartbeat on a hand-driven clock (AC-C-22) and the pending ceiling with a real stalled stream. */
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { SseConnection } from "../../src/http/sse-connection.js";
import { ManualTimers } from "../helpers/chat-manual-timers.js";

/** A writable that records what it was given and says when it was written. */
function recordingSink() {
  const chunks: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk.toString("utf8"));
      callback();
    },
  });
  return { sink, text: () => chunks.join("") };
}

/** A writable that never accepts what it is given: a client that does not read. */
function stalledSink() {
  return new Writable({ highWaterMark: 16, write: () => undefined });
}

function open(sink: Writable, timers: ManualTimers, ceilingBytes = 1_048_576, resumeAllowanceBytes?: number) {
  let closed = 0;
  const connection = new SseConnection(sink, {
    timers,
    heartbeatMs: 25_000,
    ceilingBytes,
    ...(resumeAllowanceBytes === undefined ? {} : { resumeAllowanceBytes }),
    retryMs: 3000,
    onClose: () => {
      closed += 1;
    },
  });
  return { connection, closes: () => closed };
}

describe("SseConnection frames", () => {
  it("Given a new connection, When it opens, Then it says the retry pause and that it is connected", () => {
    const { sink, text } = recordingSink();
    open(sink, new ManualTimers());
    expect(text()).toBe("retry: 3000\n: connected\n\n");
  });

  it("Given a frame with an id and one without, When sent, Then only the first carries an id line", () => {
    const { sink, text } = recordingSink();
    const { connection } = open(sink, new ManualTimers());
    connection.send({ event: "chat", id: 7, data: { type: "turn.started", id: 7 } });
    connection.send({ event: "change", data: { type: "ingest" } });
    expect(text()).toContain('id: 7\nevent: chat\ndata: {"type":"turn.started","id":7}\n\n');
    expect(text()).toContain('event: change\ndata: {"type":"ingest"}\n\n');
    expect(text()).not.toContain("id: undefined");
    expect(text().match(/^id: /gm)).toHaveLength(1);
  });

  it("Given a text with a line break, When sent as data, Then the JSON keeps it on one line of the frame", () => {
    const { sink, text } = recordingSink();
    const { connection } = open(sink, new ManualTimers());
    connection.send({ event: "chat", id: 1, data: { text: "one\ntwo" } });
    expect(text()).toContain('data: {"text":"one\\ntwo"}\n\n');
  });
});

describe("SseConnection heartbeat (AC-C-22)", () => {
  it("Given an idle connection, When 25 s pass on the clock, Then a comment arrives each time and none before", () => {
    // Given an open connection on a hand-driven clock
    const { sink, text } = recordingSink();
    const timers = new ManualTimers();
    open(sink, timers);
    // When 24.999 s pass, Then nothing but the opening was written
    timers.advance(24_999);
    expect(text()).toBe("retry: 3000\n: connected\n\n");
    // And at 25 s, then at 50 s, a comment line each time
    timers.advance(1);
    expect(text().match(/: ping\n\n/g)).toHaveLength(1);
    timers.advance(25_000);
    expect(text().match(/: ping\n\n/g)).toHaveLength(2);
  });

  it("Given a closed connection, When time passes, Then no comment is written and no timer is left", () => {
    const { sink, text } = recordingSink();
    const timers = new ManualTimers();
    const { connection, closes } = open(sink, timers);
    connection.close();
    timers.advance(100_000);
    expect(text()).not.toContain("ping");
    expect(timers.pending).toBe(0);
    expect(closes()).toBe(1);
  });
});

describe("SseConnection back pressure (AC-C-22)", () => {
  it("Given a client that does not read, When more than the ceiling is pending, Then it is cut once and nothing more is written", () => {
    // Given a stalled client and a 1 KB ceiling
    const sink = stalledSink();
    const timers = new ManualTimers();
    const { connection, closes } = open(sink, timers, 1024);
    connection.settle();
    // When events of 400 bytes pile up
    const big = "x".repeat(400);
    connection.send({ event: "chat", id: 1, data: { big } });
    expect(connection.closed).toBe(false);
    connection.send({ event: "chat", id: 2, data: { big } });
    connection.send({ event: "chat", id: 3, data: { big } });
    // Then the connection is cut, its stream destroyed, the close reported once, the heartbeat gone
    expect(connection.closed).toBe(true);
    expect(sink.destroyed).toBe(true);
    expect(closes()).toBe(1);
    expect(timers.pending).toBe(0);
    // And a later send writes nothing and does not report again
    const before = sink.writableLength;
    connection.send({ event: "chat", id: 4, data: { big } });
    connection.close();
    expect(sink.writableLength).toBe(before);
    expect(closes()).toBe(1);
  });

  it("Given a big backlog written before settling, When the client is slow, Then it is not cut for the backlog, only for what piles up after", () => {
    // Given a stalled client and a 1 KB ceiling, and a backlog of 4 KB written while resuming
    const sink = stalledSink();
    const { connection, closes } = open(sink, new ManualTimers(), 1024);
    const big = "x".repeat(400);
    for (let id = 1; id <= 10; id += 1) connection.send({ event: "chat", id, data: { big } });
    expect(connection.closed).toBe(false);
    // When the backlog is done and a little more arrives, Then it stays connected
    connection.settle();
    connection.send({ event: "chat", id: 11, data: { big } });
    expect(connection.closed).toBe(false);
    // And when more than the ceiling piles up beyond the backlog, it is cut
    connection.send({ event: "chat", id: 12, data: { big } });
    connection.send({ event: "chat", id: 13, data: { big } });
    expect(connection.closed).toBe(true);
    expect(closes()).toBe(1);
  });

  it("Given a backlog bigger than the resume allowance, When it is written before settling, Then the client is cut instead of growing without limit", () => {
    // Given a stalled client, a 1 KB ceiling and a 2 KB allowance for the backlog
    const sink = stalledSink();
    const { connection, closes } = open(sink, new ManualTimers(), 1024, 2048);
    const big = "x".repeat(400);
    // When the backlog goes past ceiling plus allowance before settle() was ever called
    for (let id = 1; id <= 12 && !connection.closed; id += 1)
      connection.send({ event: "chat", id, data: { big } });
    // Then it is cut: before settling there is a limit too
    expect(connection.closed).toBe(true);
    expect(closes()).toBe(1);
  });

  it("Given a client that drained its backlog, When it later falls behind, Then it is held to the ceiling, not to the ceiling plus the old backlog", () => {
    // Given a sink whose unread bytes the test controls, and a backlog of about 3 KB written while resuming
    let unread = 0;
    const sink = new Writable({ write: () => undefined });
    Object.defineProperty(sink, "writableLength", { get: () => unread, configurable: true });
    const realWrite = sink.write.bind(sink);
    sink.write = ((chunk: string | Buffer) => {
      unread += Buffer.byteLength(chunk);
      return realWrite(chunk);
    }) as typeof sink.write;
    const { connection } = open(sink, new ManualTimers(), 1024, 8192);
    const big = "x".repeat(400);
    for (let id = 1; id <= 7; id += 1) connection.send({ event: "chat", id, data: { big } });
    expect(connection.closed).toBe(false);
    connection.settle();
    // When the client reads everything, the slack is gone, and 1.5 KB then piles up
    unread = 0;
    connection.send({ event: "chat", id: 8, data: { big } });
    expect(connection.closed).toBe(false);
    connection.send({ event: "chat", id: 9, data: { big } });
    connection.send({ event: "chat", id: 10, data: { big } });
    // Then it is cut by the ceiling alone (it used to be allowed the old 3 KB of backlog on top)
    expect(connection.closed).toBe(true);
  });

  it("Given a client that reads, When much more than the ceiling has gone through, Then it stays connected", () => {
    // Given a sink that drains at once
    const { sink } = recordingSink();
    const { connection } = open(sink, new ManualTimers(), 1024);
    // When 50 KB go through in small frames
    for (let id = 1; id <= 100; id += 1)
      connection.send({ event: "chat", id, data: { pad: "y".repeat(500) } });
    // Then it was never cut
    expect(connection.closed).toBe(false);
  });
});
