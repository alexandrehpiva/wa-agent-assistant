import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkOwnerMessage, ownerRelayBody } from "../../src/agent/inbox/owner-messages.js";
import { attachmentsContextText, saveOwnerImage } from "../../src/inbox/attachments.js";
import { MAX_CONTEXT_CHARS } from "../../src/inbox/envelope.js";

/** The owner wanted to send a screenshot to a session and the inbox only carried text. */
let home: string;
let src: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "wa-attach-"));
  mkdirSync(join(home, "media"));
  src = join(home, "media", "photo.jpg");
  writeFileSync(src, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const base = () => ({
  home,
  sessionId: "Abc-123",
  messageId: "3EB0AA11",
  sourcePath: src,
  mime: "image/jpeg",
  now: 1_800_000_000_000,
});

describe("owner image copied for a session", () => {
  it("Given an owner photo, when saved, then a private 0600 copy lands in ~/.wa-attachments/<session> with its sha256", () => {
    const saved = saveOwnerImage(base());

    expect(saved?.path).toBe(join(home, ".wa-attachments", "abc-123", "1800000000000-3EB0AA11.jpg"));
    expect(readFileSync(saved?.path as string)).toEqual(readFileSync(src));
    expect(statSync(saved?.path as string).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, ".wa-attachments", "abc-123")).mode & 0o777).toBe(0o700);
    expect(saved?.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("Given a non-image type, a symlink or an odd id, when saved, then nothing is copied", () => {
    expect(saveOwnerImage({ ...base(), mime: "application/pdf" })).toBeNull();
    const link = join(home, "media", "link.jpg");
    symlinkSync(src, link);
    expect(saveOwnerImage({ ...base(), sourcePath: link })).toBeNull();
    expect(saveOwnerImage({ ...base(), messageId: "../x" })).toBeNull();
  });

  it("Given saved images and an earlier notice, when the daemon block is written, then the paths come first and it fits the context cap", () => {
    const saved = [
      { path: "/h/.wa-attachments/s/1-A.jpg", sha256: "a".repeat(64), bytes: 2048 },
      { path: "/h/.wa-attachments/s/2-B.png", sha256: "b".repeat(64), bytes: 10 },
    ];
    const text = attachmentsContextText(saved, "Last notice: ".concat("x".repeat(900)));

    expect(text.startsWith("The owner sent 2 images along with this message. Open with the Read tool")).toBe(
      true,
    );
    expect(text).toContain("Image 1: /h/.wa-attachments/s/1-A.jpg (sha256 aaaaaaaaaaaa, 2 KB)");
    expect([...text].length).toBeLessThanOrEqual(MAX_CONTEXT_CHARS);
  });
});

describe("earlier owner messages with a photo", () => {
  const SELF = "5511900000000@s.whatsapp.net";
  const msg = (id: string, kind: string, text: string | null) => ({
    id,
    chatJid: SELF,
    fromMe: true,
    forwarded: false,
    deleted: false,
    kind,
    text,
    timestamp: 1_000,
  });
  const messages: Record<string, ReturnType<typeof msg>> = {
    p: msg("p", "image", null),
    t: msg("t", "text", "send this screenshot to the reports session"),
  };
  const sources = {
    selfJid: SELF,
    now: 2_000,
    maxAgeMs: 3_600_000,
    message: (id: string) => (messages[id] ?? null) as never,
    inboxRow: () => ({ source: "phone", status: "done", reason: null }) as never,
    sentByDaemon: () => false,
    voiceText: () => null,
  };

  it("Given a photo id, when checked, then it is accepted as an image with no text", () => {
    expect(checkOwnerMessage("p", sources)).toMatchObject({ ok: true, kind: "image", text: "" });
  });

  it("Given a photo and their request, when relayed, then the body is only their words", () => {
    expect(ownerRelayBody(["p", "t"], sources)).toMatchObject({
      ok: true,
      body: "send this screenshot to the reports session",
    });
  });

  it("Given only a photo, when relayed, then it is refused (a note always carries their words)", () => {
    expect(ownerRelayBody(["p"], sources)).toMatchObject({ ok: false });
  });
});
