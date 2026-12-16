/**
 * The instructions only one conversation has (the panel chat's pack): they go after the fixed instructions of that
 * conversation's turns only, and a conversation started under another pack starts a new Claude session.
 */
import { describe, expect, it } from "vitest";
import { InMemoryChannelRegistry } from "../../../src/agent/channels/index.js";
import type { LaunchOptions } from "../../../src/agent/pipeline.js";
import { MemoryChannel, webCandidate } from "./channel-helpers.js";
import { candidate, createHarness, turnRequests } from "./helpers.js";

function setup() {
  const channels = new InMemoryChannelRegistry();
  channels.register(new MemoryChannel());
  const pack = { text: "chat pack v1", hash: "hash-v1" };
  const launches: (LaunchOptions | undefined)[] = [];
  const h = createHarness({
    deps: {
      channels,
      conversationInstructions: (id) => (id === "web" ? pack : null),
      buildLaunch: (_runId, _token, options) => {
        launches.push(options);
        return {
          profile: { kind: "assistant", argv: [], settings: {}, env: {} },
          mcpConfig: { wa: { command: "wa-mcp", args: [], env: {} } },
        };
      },
    },
  });
  return { h, pack, launches };
}

type Setup = ReturnType<typeof setup>;

async function web(s: Setup, text: string): Promise<void> {
  await s.h.send(webCandidate({ text, timestamp: s.h.clock.now() - 1000, receivedAt: s.h.clock.now() }));
  await s.h.drain();
}

async function whatsapp(s: Setup, text: string): Promise<void> {
  await s.h.send(candidate({ text, timestamp: s.h.clock.now() - 1000 }, s.h.clock.now()));
  await s.h.drain();
}

describe("instructions of one conversation", () => {
  it("Given a web turn and a WhatsApp turn, when each runs, then only the web turn gets the pack", async () => {
    const s = setup();
    await web(s, "from the chat");
    await whatsapp(s, "from the phone");

    expect(s.launches[0]).toEqual({ extraInstructions: "chat pack v1" });
    expect(s.launches[1]).toBeUndefined();
  });

  it("Given a web session started under the pack, when the next turn runs under the same pack, then it resumes", async () => {
    const s = setup();
    await web(s, "one");
    await web(s, "two");

    const [first, second] = s.h.runner.requests;
    expect(second?.sessionId).toBe(first?.sessionId);
    expect(second?.resume).toBe(true);
    expect(s.h.store.conversations.get("web")?.instructionsHash).toBe("hash-v1");
  });

  it("Given a web session started under one pack, when the pack changes, then the next turn starts a new session and the WhatsApp one is untouched", async () => {
    const s = setup();
    await web(s, "one");
    await whatsapp(s, "phone one");
    s.pack.text = "chat pack v2";
    s.pack.hash = "hash-v2";
    await web(s, "two");
    await whatsapp(s, "phone two");

    const [webOne, phoneOne, webTwo, phoneTwo] = turnRequests(s.h.runner);
    expect(webTwo?.sessionId).not.toBe(webOne?.sessionId);
    expect(webTwo?.resume).toBe(false);
    // The summarizing turn of the rotation launches first, with no tools; the turn itself carries the new pack.
    expect(s.launches[2]).toEqual({ ephemeral: true, noTools: true });
    expect(s.launches[3]).toEqual({ extraInstructions: "chat pack v2" });
    expect(s.h.store.conversations.get("web")?.instructionsHash).toBe("hash-v2");
    expect(phoneTwo?.sessionId).toBe(phoneOne?.sessionId);
    expect(phoneTwo?.resume).toBe(true);
  });
});
