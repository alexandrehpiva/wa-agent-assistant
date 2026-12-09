import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { maskJidsInText, maskSensitiveText, safeLoggerOptions } from "../../src/core/log-redaction.js";
import { createDaemonLogger } from "../../src/daemon/logging.js";

let dir: string;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const RAW_JID = "5511999990001@s.whatsapp.net";
const SECRET = "super secret body 4242";

describe("daemon log redaction", () => {
  it("given a message-like object, when logged, then the file has no raw JID, phone or text", async () => {
    dir = mkdtempSync(join(tmpdir(), "wa-log-"));
    const path = join(dir, "daemon.log");
    const { logger, close } = await createDaemonLogger(path);
    logger.warn(
      {
        msg: {
          key: { remoteJid: RAW_JID, participant: "5511888887777@lid", id: "ABC" },
          message: { conversation: SECRET },
          pushName: "Maria Silva",
        },
        from: RAW_JID,
        jid: RAW_JID,
        attrs: { from: RAW_JID, participant: "5511888887777@lid" },
        phone: "5511999990001",
        err: new Error(`could not fetch ${RAW_JID}`),
      },
      `failed for ${RAW_JID}`,
    );
    close();
    const content = readFileSync(path, "utf8");
    expect(content).not.toContain("5511999990001");
    expect(content).not.toContain("5511888887777");
    expect(content).not.toContain(SECRET);
    expect(content).not.toContain("Maria Silva");
    expect(content).toContain("5511****0001@s.whatsapp.net");
  });

  it("given the shared safe options, when a custom pino logger writes a nested raw key, then it is censored", () => {
    const lines: string[] = [];
    const logger = pino(
      { ...safeLoggerOptions(), base: null },
      { write: (line: string) => void lines.push(line) },
    );
    logger.info({ deep: { list: [{ participant: RAW_JID }] } });
    expect(lines.join("")).not.toContain("5511999990001");
  });

  it("given free text with several JIDs, when masking, then every JID is masked and other text is untouched", () => {
    const masked = maskJidsInText(`from ${RAW_JID} to 120363000000000001@g.us, order 123456789`);
    expect(masked).not.toContain("5511999990001");
    expect(masked).toContain("order 123456789");
  });

  it("given digit runs of 8+ and JIDs with letters, when masking sensitive text, then they are masked and short numbers stay", () => {
    const masked = maskSensitiveText(
      "call +55 11 99999-0001 or 5511999990002 about order 1234567 (abc123@lid, x.y-z@g.us, 99887766@c.us)",
    );
    expect(masked).not.toContain("5511999990002");
    expect(masked).not.toContain("99999-0001".replace("-", ""));
    expect(masked).not.toContain("abc123@lid");
    expect(masked).not.toContain("x.y-z@g.us");
    expect(masked).not.toContain("99887766");
    expect(masked).toContain("order 1234567");
  });

  it("given unknown keys with loose phone numbers in strings, when logged, then the file has no 8+ digit run", async () => {
    dir = mkdtempSync(join(tmpdir(), "wa-log-"));
    const path = join(dir, "daemon.log");
    const { logger, close } = await createDaemonLogger(path);
    logger.warn(
      {
        content: "reach me at 5511999990003",
        body: { nested: ["+5511999990004", "plain 12345678901"] },
        sender: "5511999990005@lid",
        err: new Error("failed number 5511999990006"),
      },
      "free text 5511999990007 and abc@g.us",
    );
    close();
    const content = readFileSync(path, "utf8").replace(/"time":\d+,/, "");
    expect(content).not.toMatch(/\d{8,}/);
    expect(content).not.toContain("abc@g.us");
  });
});
