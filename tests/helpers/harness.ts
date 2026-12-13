/**
 * Assembles a real service + SqliteStore(":memory:") + PolicyEngine with the FakeDriver, in a temporary directory.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message, PolicyConfig } from "../../src/core/types.js";
import { createEnginePolicy } from "../../src/daemon/engine-policy.js";
import { defaultPolicyConfig } from "../../src/policy/index.js";
import type { Logger, PolicyPort } from "../../src/service/ports.js";
import { WaService } from "../../src/service/wa-service.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { FakeDriver } from "./fake-driver.js";

export const ALLOWED_PHONE = "5511999990001";
export const ALLOWED_JID = `${ALLOWED_PHONE}@s.whatsapp.net`;
export const OTHER_JID = "5511999990002@s.whatsapp.net";
export const GROUP_JID = "120363000000000001@g.us";
export const OWN_JID = "5511900000000@s.whatsapp.net";

export interface Harness {
  service: WaService;
  driver: FakeDriver;
  store: SqliteStore;
  policy: PolicyPort;
  config: PolicyConfig;
  stateDir: string;
  outboxDir: string;
  now: { value: number };
  cleanup(): void;
}

export interface HarnessOptions {
  policy?: Partial<PolicyConfig>;
  connected?: boolean;
  logger?: Logger;
  /** Gives the service the ledger of ephemeral secret messages (the store implements it). */
  ephemeralLedger?: boolean;
}

export function createHarness(options: HarnessOptions = {}): Harness {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "wa-")));
  const outboxDir = join(stateDir, "outbox");
  mkdirSync(outboxDir, { recursive: true });
  const config: PolicyConfig = {
    ...defaultPolicyConfig(stateDir),
    mode: "send",
    allowedRecipients: [ALLOWED_JID],
    ...options.policy,
  };
  const store = new SqliteStore(":memory:");
  const now = { value: 1_700_000_100_000 };
  const clock = () => now.value;
  const policy = createEnginePolicy(config, store, { clock, sleep: async () => undefined });
  const driver = new FakeDriver();
  const service = new WaService({
    driver,
    store,
    policy,
    paths: { stateDir, mediaDir: join(stateDir, "media"), qrPngPath: join(stateDir, "qr.png") },
    clock,
    logger: options.logger,
    ...(options.ephemeralLedger ? { ephemeralLedger: store } : {}),
  });
  if (options.connected !== false)
    driver.setState("connected", { accountJid: "5511900000000:3@s.whatsapp.net", accountName: "Me" });
  return {
    service,
    driver,
    store,
    policy,
    config,
    stateDir,
    outboxDir,
    now,
    cleanup: () => {
      store.close();
      rmSync(stateDir, { recursive: true, force: true });
    },
  };
}

let counter = 0;
/** Incoming test message. */
export function incoming(
  chatJid: string,
  text: string,
  overrides: Partial<Omit<Message, "seq">> = {},
): Omit<Message, "seq"> {
  counter += 1;
  return {
    id: `MSG${counter}`,
    chatJid,
    senderJid: chatJid,
    senderName: null,
    fromMe: false,
    timestamp: 1_700_000_000_000 + counter * 1000,
    kind: "text",
    text,
    quotedMessageId: null,
    forwarded: false,
    media: null,
    starred: false,
    edited: false,
    deleted: false,
    reactions: {},
    ...overrides,
  };
}
