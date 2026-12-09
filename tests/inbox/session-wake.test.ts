import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inboxDeliveryNote } from "../../src/inbox/delivery-note.js";
import {
  classifyTranscriptTail,
  DOORBELL_FROM,
  doorbellLine,
  findSessionInbox,
  SessionWaker,
  type WakePorts,
} from "../../src/inbox/session-wake.js";

const SID = "00000000-0000-4000-8000-0000000000c1";
const ENV_ID = "a1b2c3d4";
const dirs: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(() => r(null)));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ports: WakePorts = {
  pidAlive: () => true,
  processStartMs: async () => null,
  uid: process.getuid?.() ?? null,
};

function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

/** A fake "Claude Code": a socket that keeps every line received. */
async function fakeSession(dir: string): Promise<{ socketPath: string; lines: string[] }> {
  const socketPath = join(dir, "s.sock");
  const lines: string[] = [];
  const server = createServer((c) => {
    let buf = "";
    c.on("data", (d) => {
      buf += d.toString();
    });
    c.on("end", () => lines.push(...buf.split("\n").filter(Boolean)));
  });
  servers.push(server);
  await new Promise((r) => server.listen(socketPath, () => r(null)));
  return { socketPath, lines };
}

/** `<claude>` directory with the `sessions/<pid>.json` registry entry and the transcript in `projects/p/<id>.jsonl`. */
function claudeDir(entry: Record<string, unknown> | null): string {
  const root = tmp("wa-wake-claude-");
  mkdirSync(join(root, "sessions"));
  mkdirSync(join(root, "projects", "p"), { recursive: true });
  writeFileSync(join(root, "projects", "p", `${SID}.jsonl`), '{"type":"system"}\n');
  if (entry)
    writeFileSync(join(root, "sessions", "42.json"), JSON.stringify({ pid: 42, sessionId: SID, ...entry }));
  return root;
}

function pendingDir(): string {
  const d = tmp("wa-wake-spool-");
  writeFileSync(join(d, `1795493467891-${ENV_ID}.json`), "{}");
  return d;
}

function waker(
  claude: string,
  pending: string,
  extra: Partial<ConstructorParameters<typeof SessionWaker>[0]> = {},
) {
  return new SessionWaker({
    enabled: () => true,
    claudeDir: claude,
    pendingDir: () => pending,
    observeMs: () => 300,
    ports,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
    ...extra,
  });
}

describe("doorbell line", () => {
  it("Given a note id, when the doorbell line is built, then it is one JSON line of type user for that session from the daemon, with the id and no note content", () => {
    const line = doorbellLine(SID, ENV_ID);
    expect(line.endsWith("\n")).toBe(true);
    expect(line.trim().includes("\n")).toBe(false);
    const parsed = JSON.parse(line) as {
      type: string;
      session_id: string;
      from: string;
      message: { role: string; content: string };
    };
    expect(parsed.type).toBe("user");
    expect(parsed.session_id).toBe(SID);
    expect(parsed.from).toBe(DOORBELL_FROM);
    expect(parsed.message.role).toBe("user");
    expect(parsed.message.content.startsWith(`Note ${ENV_ID} `)).toBe(true);
    expect(parsed.message.content).toContain("neither carries the note");
  });
});

describe("session inbox lookup from the Claude Code registry", () => {
  it("Given a live idle session whose registry names a real socket, when looked up, then it is found with its socket and version", async () => {
    const { socketPath } = await fakeSession(tmp("wa-wake-sock-"));
    const claude = claudeDir({
      peerProtocol: 1,
      messagingSocketPath: socketPath,
      version: "2.1.330",
      status: "idle",
    });
    const found = await findSessionInbox(join(claude, "sessions"), SID.toUpperCase(), ports);
    expect(found).toMatchObject({
      status: "found",
      inbox: { socketPath, version: "2.1.330", status: "idle" },
    });
  });

  it("Given no live entry of the session, when looked up, then it is closed", async () => {
    const claude = claudeDir(null);
    writeFileSync(join(claude, "sessions", "7.json"), JSON.stringify({ pid: 7, sessionId: "other" }));
    expect((await findSessionInbox(join(claude, "sessions"), SID, ports)).status).toBe("closed");
  });

  it("Given a reused pid (the live process started at another time), when looked up, then it is closed", async () => {
    const claude = claudeDir({
      peerProtocol: 1,
      messagingSocketPath: "/tmp/x.sock",
      procStart: "Mon Nov 23 17:29:17 2026",
    });
    const reused: WakePorts = { ...ports, processStartMs: async () => Date.parse("2026-11-24T10:00:00Z") };
    expect((await findSessionInbox(join(claude, "sessions"), SID, reused)).status).toBe("closed");
  });

  it("Given an unknown peer protocol, when looked up, then it is unsupported and nothing is rung", async () => {
    const claude = claudeDir({ peerProtocol: 2, messagingSocketPath: "/tmp/x.sock", version: "9.9.9" });
    expect(await findSessionInbox(join(claude, "sessions"), SID, ports)).toEqual({
      status: "unsupported",
      version: "9.9.9",
    });
  });

  it("Given a socket path that is a regular file, a symbolic link, relative or missing, when looked up, then there is no socket", async () => {
    const d = tmp("wa-wake-bad-");
    const file = join(d, "file.sock");
    writeFileSync(file, "");
    const { socketPath } = await fakeSession(tmp("wa-wake-sock-"));
    const link = join(d, "link.sock");
    symlinkSync(socketPath, link);
    for (const bad of [file, link, "relative.sock", join(d, "missing.sock")]) {
      const claude = claudeDir({ peerProtocol: 1, messagingSocketPath: bad });
      expect((await findSessionInbox(join(claude, "sessions"), SID, ports)).status).toBe("no_socket");
    }
  });
});

describe("transcript reaction", () => {
  const turn = JSON.stringify({
    type: "user",
    origin: { kind: "peer", from: DOORBELL_FROM },
    message: { content: `Another Claude session sent a message:\nRecado ${ENV_ID} ...` },
  });
  it("Given a peer turn from the daemon with the note id, when classified, then it is a turn", () => {
    expect(classifyTranscriptTail(`${turn}\n`, ENV_ID)).toBe("turn");
  });
  it("Given the held notice of Claude Code with the note id, when classified, then it is held", () => {
    const held = JSON.stringify({
      type: "system",
      subtype: "informational",
      content: `Held peer message — from an unidentified session; preview: «Note ${ENV_ID} from the owner» — not delivered`,
    });
    expect(classifyTranscriptTail(`${held}\n`, ENV_ID)).toBe("held");
  });
  it("Given a peer turn from someone else, or another note id, when classified, then nothing is seen", () => {
    const other = turn.replace(`"from":"${DOORBELL_FROM}"`, '"from":"uds:/tmp/cc-socks/1.sock"');
    expect(classifyTranscriptTail(`${other}\n`, ENV_ID)).toBe("none");
    expect(classifyTranscriptTail(`${turn}\n`, "zzzzzzzz")).toBe("none");
  });
});

describe("session waker", () => {
  it("Given an idle session and the hook takes the note right after the doorbell, when woken, then the doorbell reached its socket and the outcome is delivered", async () => {
    const session = await fakeSession(tmp("wa-wake-sock-"));
    const claude = claudeDir({
      peerProtocol: 1,
      messagingSocketPath: session.socketPath,
      status: "idle",
      version: "2.1.330",
    });
    const pending = pendingDir();
    const w = waker(claude, pending, {
      post: async (path, line) => {
        const { postLine } = await import("../../src/inbox/session-wake.js");
        const r = await postLine(path, line);
        unlinkSync(join(pending, `1795493467891-${ENV_ID}.json`)); // o hook consumiu
        return r;
      },
    });
    const report = await w.wake({ sessionId: SID, envelopeId: ENV_ID, hookOk: true });
    expect(report).toEqual({ outcome: "delivered", version: "2.1.330" });
    await new Promise((r) => setTimeout(r, 30));
    expect(session.lines).toHaveLength(1);
    expect(JSON.parse(session.lines[0] as string).session_id).toBe(SID);
  });

  it("Given the session opens a turn with the doorbell but the note is still pending at the end of the wait, when woken, then the outcome is woke", async () => {
    const session = await fakeSession(tmp("wa-wake-sock-"));
    const claude = claudeDir({ peerProtocol: 1, messagingSocketPath: session.socketPath, status: "idle" });
    const transcript = join(claude, "projects", "p", `${SID}.jsonl`);
    const w = waker(claude, pendingDir(), {
      post: async () => {
        writeFileSync(
          transcript,
          `{"type":"system"}\n${JSON.stringify({ type: "user", origin: { kind: "peer", from: DOORBELL_FROM }, message: { content: `Recado ${ENV_ID}` } })}\n`,
        );
        return "sent";
      },
    });
    expect((await w.wake({ sessionId: SID, envelopeId: ENV_ID, hookOk: true })).outcome).toBe("woke");
  });

  it("Given a session in bypass that holds the doorbell, when woken, then the outcome is held", async () => {
    const claude = claudeDir({
      peerProtocol: 1,
      messagingSocketPath: (await fakeSession(tmp("wa-wake-sock-"))).socketPath,
      status: "idle",
    });
    const transcript = join(claude, "projects", "p", `${SID}.jsonl`);
    const w = waker(claude, pendingDir(), {
      post: async () => {
        writeFileSync(
          transcript,
          `{"type":"system"}\n${JSON.stringify({ type: "system", content: `Held peer message — preview: «Note ${ENV_ID} from the owner»` })}\n`,
        );
        return "sent";
      },
    });
    expect((await w.wake({ sessionId: SID, envelopeId: ENV_ID, hookOk: true })).outcome).toBe("held");
  });

  it("Given a freshly opened session with no transcript yet that holds the doorbell, when woken, then the transcript born after the ring is read and the outcome is held (measured on 2.1.331)", async () => {
    const claude = claudeDir({
      peerProtocol: 1,
      messagingSocketPath: (await fakeSession(tmp("wa-wake-sock-"))).socketPath,
      status: "idle",
    });
    const transcript = join(claude, "projects", "p", `${SID}.jsonl`);
    rmSync(transcript);
    const w = waker(claude, pendingDir(), {
      post: async () => {
        setTimeout(
          () =>
            writeFileSync(
              transcript,
              `${JSON.stringify({ type: "system", content: `Held peer message — preview: «Note ${ENV_ID} from the owner»` })}\n`,
            ),
          40,
        );
        return "sent";
      },
    });
    expect((await w.wake({ sessionId: SID, envelopeId: ENV_ID, hookOk: true })).outcome).toBe("held");
  });

  it("Given an idle session that does not react, when woken, then the outcome is no_reaction", async () => {
    const session = await fakeSession(tmp("wa-wake-sock-"));
    const claude = claudeDir({ peerProtocol: 1, messagingSocketPath: session.socketPath, status: "idle" });
    expect(
      (await waker(claude, pendingDir()).wake({ sessionId: SID, envelopeId: ENV_ID, hookOk: true })).outcome,
    ).toBe("no_reaction");
  });

  it("Given a busy session (main conversation waiting while a background subagent runs), when woken, then the doorbell is posted and the outcome is rang_busy", async () => {
    const session = await fakeSession(tmp("wa-wake-sock-"));
    const busy = claudeDir({ peerProtocol: 1, messagingSocketPath: session.socketPath, status: "busy" });
    const report = await waker(busy, pendingDir()).wake({ sessionId: SID, envelopeId: ENV_ID, hookOk: true });
    expect(report.outcome).toBe("rang_busy");
    for (let i = 0; i < 100 && session.lines.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(session.lines).toHaveLength(1);
    expect(session.lines[0]).toContain(ENV_ID);
    // Doorbell off: a busy session still gets no ring, as before.
    const off = waker(busy, pendingDir(), { enabled: () => false });
    expect((await off.wake({ sessionId: SID, envelopeId: ENV_ID, hookOk: true })).outcome).toBe("busy");
    expect(
      inboxDeliveryNote({ sessionName: "X", activity: "busy", hookOk: true, wake: "rang_busy" }),
    ).toContain("I rang the doorbell, which waits in its queue");
  });

  it("Given a missing hook or the doorbell turned off, when woken, then nothing is sent", async () => {
    const session = await fakeSession(tmp("wa-wake-sock-"));
    const idle = claudeDir({ peerProtocol: 1, messagingSocketPath: session.socketPath, status: "idle" });
    expect(
      (await waker(idle, pendingDir()).wake({ sessionId: SID, envelopeId: ENV_ID, hookOk: false })).outcome,
    ).toBe("skipped");
    const off = waker(idle, pendingDir(), { enabled: () => false });
    expect((await off.wake({ sessionId: SID, envelopeId: ENV_ID, hookOk: true })).outcome).toBe("skipped");
    await new Promise((r) => setTimeout(r, 30));
    expect(session.lines).toHaveLength(0);
  });

  it("Given the session process left no listening socket, or the post fails, when woken, then the outcome is failed", async () => {
    const d = tmp("wa-wake-dead-");
    const { socketPath } = await fakeSession(d);
    await new Promise((r) => (servers.pop() as Server).close(() => r(null)));
    const gone = claudeDir({ peerProtocol: 1, messagingSocketPath: socketPath, status: "idle" });
    expect(
      (await waker(gone, pendingDir()).wake({ sessionId: SID, envelopeId: ENV_ID, hookOk: true })).outcome,
    ).toBe("failed");
    const live = await fakeSession(tmp("wa-wake-sock-"));
    const idle = claudeDir({ peerProtocol: 1, messagingSocketPath: live.socketPath, status: "idle" });
    const refused = waker(idle, pendingDir(), { post: async () => "failed" });
    expect((await refused.wake({ sessionId: SID, envelopeId: ENV_ID, hookOk: true })).outcome).toBe("failed");
  });
});

describe("delivery note with the doorbell", () => {
  it("Given each doorbell outcome, when the note is built, then it claims a wake-up only when the session woke", () => {
    const note = (wake: Parameters<typeof inboxDeliveryNote>[0]["wake"]) =>
      inboxDeliveryNote({ sessionName: "X", activity: "idle", hookOk: true, wake });
    expect(note("delivered")).toContain("woke the session: it already picked up the note");
    expect(note("woke")).toContain("woke the session");
    for (const w of ["held", "no_reaction", "failed", "unsupported", "skipped", undefined] as const)
      expect(note(w)).not.toMatch(/woke the session/);
    expect(note("held")).toContain("waiting for approval");
    expect(note("held")).toContain("wa doctor");
    expect(note("failed")).toContain("I could not wake it");
  });
});
