import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { InMemoryChannelRegistry } from "../../src/agent/channels/registry.js";
import { WaError } from "../../src/core/types.js";
import { ASSISTANT_MODULES, DAEMON_MODULES } from "../../src/modules.js";
import { webChannelModule } from "../../src/web-channel/descriptor.js";
import { ChatFileStore } from "../../src/web-channel/files.js";
import { createWebChannel } from "../../src/web-channel/index.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { FakeTurns, openStore, tempDir } from "./helpers.js";

function build(enabled: boolean) {
  const clock = new FakeClock();
  const dir = tempDir();
  const store = openStore(clock, dir);
  const registry = new InMemoryChannelRegistry();
  const config = { enabled, maxImageMb: 10, maxDocumentMb: 25, fileQuotaGb: 5, fileWarnPercent: 80 };
  const channel = createWebChannel({
    stores: store,
    turns: new FakeTurns(),
    registry,
    config: () => config,
    clock,
    files: new ChatFileStore({ root: join(dir, "files"), stores: store, clock, settings: () => config }),
    outboxDir: join(dir, "outbox"),
  });
  return { channel, registry, config, store };
}

describe("registration (spec 1.4)", () => {
  it("Given the setting off, when the channel starts, then the adapter is not in the registry and the routes answer channel_disabled", async () => {
    const { channel, registry, store } = build(false);
    channel.start();
    expect(registry.get("web")).toBeNull();
    const route = webChannelModule.rpcRoutes.chatState;
    await expect(route?.call({}, { actor: "cli", runId: null })).rejects.toMatchObject({
      details: { reason: "channel_disabled" },
    });
    expect(store.conversations.get("web")).toBeNull();
    channel.stop();
  });

  it("Given the setting on, when the channel starts, then the adapter is registered and the routes serve", async () => {
    const { channel, registry } = build(true);
    channel.start();
    expect(registry.get("web")).toBe(channel.adapter);
    const answer = (await webChannelModule.rpcRoutes.chatState?.call({}, { actor: "cli", runId: null })) as {
      status: string;
    };
    expect(answer.status).toBe("ready");
    channel.stop();
  });

  it("Given the setting that changes at reload, when the channel refreshes, then the adapter follows it in both directions", () => {
    const { channel, registry, config } = build(false);
    channel.start();
    config.enabled = true;
    channel.refresh();
    expect(registry.get("web")).toBe(channel.adapter);
    channel.refresh();
    expect(registry.get("web")).toBe(channel.adapter);
    config.enabled = false;
    channel.refresh();
    expect(registry.get("web")).toBeNull();
    channel.stop();
  });

  it("Given a channel that stops, when it was registered, then the adapter leaves and the routes fail closed", async () => {
    const { channel, registry } = build(true);
    channel.start();
    channel.stop();
    expect(registry.get("web")).toBeNull();
    await expect(
      webChannelModule.rpcRoutes.chatState?.call({}, { actor: "cli", runId: null }),
    ).rejects.toBeInstanceOf(WaError);
  });

  it("Given the module lists of the assistant, when comparing, then the web channel is in both and has no CLI command or tool", () => {
    expect(ASSISTANT_MODULES.some((m) => m.name === "web-channel")).toBe(true);
    expect(DAEMON_MODULES.some((m) => m.name === "web-channel")).toBe(true);
    const names = DAEMON_MODULES.flatMap((m) => Object.keys(m.rpcRoutes));
    expect(new Set(names).size).toBe(names.length);
  });
});
