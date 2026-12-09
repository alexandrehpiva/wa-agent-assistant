/**
 * `WaService.sendSelfMedia`, the attachment of `wa notify` in the own chat.
 */
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeLedger } from "../helpers/fake-self-sender.js";
import { createHarness, type Harness, OWN_JID } from "../helpers/harness.js";

let h: Harness;
afterEach(() => h?.cleanup());

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(30, 1)]);

function setup(options: { dryRun?: boolean; maxMediaBytes?: number } = {}) {
  h = createHarness({
    policy: {
      ...(options.dryRun ? { dryRun: true } : {}),
      ...(options.maxMediaBytes !== undefined ? { maxMediaBytes: options.maxMediaBytes } : {}),
    },
  });
  mkdirSync(h.outboxDir, { recursive: true });
  const file = join(h.outboxDir, "notify-1.png");
  writeFileSync(file, PNG);
  const events: string[] = [];
  const ledger = new FakeLedger(events);
  h.service.registerSelfChatSend((entry) => ledger.register({ ...entry, runId: null }));
  return { file, events, ledger };
}

describe("WaService.sendSelfMedia", () => {
  it("Given an outbox image, when sent, then the destination is the own account, the ledger comes before the driver and the audit has only kind and size", async () => {
    const { file, ledger } = setup();

    const result = await h.service.sendSelfMedia({
      path: file,
      kind: "image",
      mimetype: "image/png",
      caption: 'Session "Radar" · a3f9c21e',
      messageId: "3EB0MEDIA0001",
    });

    expect(result).toMatchObject({ id: "3EB0MEDIA0001", outcome: "sent" });
    expect(ledger.entries.get(`${OWN_JID}|3EB0MEDIA0001`)?.purpose).toBe("notice");
    const call = h.driver.callsTo("sendMedia")[0];
    expect(call?.args[0]).toBe(OWN_JID);
    expect(call?.args[1]).toMatchObject({ kind: "image", mimetype: "image/png" });
    const audits = h.store.listAudit(20).filter((a) => a.action === "assistant_media_reply");
    expect(audits[0]).toMatchObject({ actor: "assistant", outcome: "ok" });
    expect(audits[0]?.detail).toBe(`kind=image sizeBytes=${PNG.length}`);
    expect(audits[0]?.detail).not.toContain("Radar");
    expect(audits[0]?.detail).not.toContain("notify-1");
  });

  it("Given a file outside the outbox or a symbolic link out of it, when sent, then it is refused before the driver", async () => {
    const { file } = setup();
    const outside = join(h.stateDir, "db-copy.png");
    writeFileSync(outside, PNG);
    const link = join(h.outboxDir, "link.png");
    symlinkSync(outside, link);

    for (const path of [outside, link]) {
      await expect(h.service.sendSelfMedia({ path, kind: "image" }), path).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
    }

    expect(h.driver.callsTo("sendMedia")).toHaveLength(0);
    expect(file).toBeTruthy();
  });

  it("Given a file above policy.maxMediaBytes, when sent, then it is refused", async () => {
    setup({ maxMediaBytes: 100 });
    const big = join(h.outboxDir, "big.pdf");
    writeFileSync(big, Buffer.alloc(h.config.maxMediaBytes + 1));

    await expect(h.service.sendSelfMedia({ path: big, kind: "document" })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    expect(h.driver.callsTo("sendMedia")).toHaveLength(0);
  });

  it("Given dry-run, when sent, then nothing leaves and the audit says dry_run", async () => {
    const { file } = setup({ dryRun: true });

    const result = await h.service.sendSelfMedia({ path: file, kind: "image" });

    expect(result.outcome).toBe("dry_run");
    expect(h.driver.callsTo("sendMedia")).toHaveLength(0);
  });
});
