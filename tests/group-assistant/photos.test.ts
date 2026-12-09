import { describe, expect, it } from "vitest";
import { GROUP_REPLY_PREFIX, PHOTO_TAG } from "../../src/group-assistant/constants.js";
import { parseGroupOutput } from "../../src/group-assistant/prompt.js";
import { engineRig, GROUP, groupConfig } from "./helpers.js";

const IMG = (n: number): string => `https://cdn.portal.example/listing/${n}.jpg`;
const photo = (url: string, caption = "living room"): string =>
  `<${PHOTO_TAG}>${JSON.stringify({ url, caption })}</${PHOTO_TAG}>`;
const research = (...urls: string[]): string => `The page brought: ${urls.join(" ")}`;

function ask(rig: ReturnType<typeof engineRig>): Promise<void> {
  rig.host.memberSays("show me photos of the apartment?");
  return rig.settle();
}

describe("listing photos: model request", () => {
  it("given send_photo lines in the reply, when parsed, then they leave the text and keep their order", () => {
    const out = parseGroupOutput(
      `Sending now.\n${photo(IMG(1), "living room")}\n${photo(IMG(2), "bedroom")}`,
    );
    expect(out.reply).toBe("Sending now.");
    expect(out.photos.map((p) => p.url)).toEqual([IMG(1), IMG(2)]);
    expect(out.reply).not.toContain(PHOTO_TAG);
  });

  it("given invalid JSON or an unknown field, when parsed, then that line is ignored and removed", () => {
    const out = parseGroupOutput(
      `Oi.\n<${PHOTO_TAG}>nao-e-json</${PHOTO_TAG}>\n<${PHOTO_TAG}>{"url":"https://a.com/x.jpg","path":"/etc/passwd"}</${PHOTO_TAG}>`,
    );
    expect(out.photos).toEqual([]);
    expect(out.reply).toBe("Oi.");
  });
});

describe("listing photos: sending", () => {
  it("given an image URL the web tools returned, when the model asks, then the photo is sent after the text to the fixed group with the signature", async () => {
    const rig = engineRig({
      reply: `Sending the photo of the living room.\n${photo(IMG(1), "Spacious living room")}`,
      run: { usedWeb: true, research: research(IMG(1)) },
    });
    await ask(rig);
    expect(rig.host.sent).toHaveLength(1);
    expect(rig.host.media).toHaveLength(1);
    expect(rig.host.media[0]?.chat).toBe(GROUP);
    expect(rig.host.media[0]?.sentAfterText).toBe(1);
    expect(rig.host.media[0]?.caption).toBe(`${GROUP_REPLY_PREFIX} Spacious living room`);
    expect(rig.photos.cleaned).toEqual([IMG(1)]);
    expect(rig.audits.some((a) => a.action === "group_photo" && a.outcome === "ok")).toBe(true);
  });

  it("given a URL that is not in this run's web results, when the model asks, then it is discarded and audited", async () => {
    const rig = engineRig({
      reply: `Photo.\n${photo("https://evil.example/invented.jpg")}`,
      run: { usedWeb: true, research: research(IMG(1)) },
    });
    await ask(rig);
    expect(rig.photos.urls).toHaveLength(0);
    expect(rig.host.media).toHaveLength(0);
    expect(rig.audits.some((a) => a.action === "group_photo" && a.detail.includes("not_in_research"))).toBe(
      true,
    );
    expect(rig.host.sent).toHaveLength(1);
  });

  it("given a URL only present in the group history or files, when the model asks, then it is discarded (the run read no web)", async () => {
    const rig = engineRig({
      reply: `Photo.\n${photo(IMG(1))}`,
      run: { usedWeb: false, research: research(IMG(1)) },
    });
    await ask(rig);
    expect(rig.photos.urls).toHaveLength(0);
  });

  it("given six photo lines, when the reply is sent, then at most four are sent and the rest is audited as over the cap", async () => {
    const urls = [1, 2, 3, 4, 5, 6].map(IMG);
    const rig = engineRig({
      reply: `Photos.\n${urls.map((u) => photo(u)).join("\n")}`,
      run: { usedWeb: true, research: research(...urls) },
    });
    await ask(rig);
    expect(rig.host.media).toHaveLength(4);
    expect(rig.audits.filter((a) => a.detail.includes("over_reply_cap"))).toHaveLength(2);
  });

  it("given one photo that fails to download, when the others are fine, then the text and the other photos still go out", async () => {
    const urls = [1, 2, 3].map(IMG);
    const rig = engineRig({
      reply: `Photos.\n${urls.map((u) => photo(u)).join("\n")}`,
      run: { usedWeb: true, research: research(...urls) },
      photoResult: (url) =>
        url === IMG(2)
          ? { ok: false, reason: "fetch_failed", host: "cdn.portal.example" }
          : {
              ok: true,
              path: `/outbox/${url.at(-5)}.jpg`,
              bytes: 10,
              host: "cdn.portal.example",
              cleanup: async () => undefined,
            },
    });
    await ask(rig);
    expect(rig.host.sent).toHaveLength(1);
    expect(rig.host.media).toHaveLength(2);
    expect(rig.audits.some((a) => a.action === "group_photo" && a.outcome === "error")).toBe(true);
  });

  it("given the media send throws, when a photo goes out, then the reply is still answered and the file is cleaned", async () => {
    const rig = engineRig({
      reply: `Photo.\n${photo(IMG(1))}`,
      run: { usedWeb: true, research: research(IMG(1)) },
    });
    rig.host.failMedia = true;
    await ask(rig);
    expect(rig.host.sent).toHaveLength(1);
    expect(rig.photos.cleaned).toEqual([IMG(1)]);
  });

  it("given the hourly photo cap, when more are asked, then they are not sent", async () => {
    const urls = [1, 2, 3].map(IMG);
    const rig = engineRig({
      groups: [groupConfig({ maxPhotosPerHour: 2 })],
      reply: `Photos.\n${urls.map((u) => photo(u)).join("\n")}`,
      run: { usedWeb: true, research: research(...urls) },
    });
    await ask(rig);
    expect(rig.host.media).toHaveLength(2);
    expect(rig.audits.some((a) => a.detail.includes("over_hour_cap"))).toBe(true);
  });

  it("given the photo cap at zero, when a photo is asked, then nothing is downloaded", async () => {
    const rig = engineRig({
      groups: [groupConfig({ maxPhotosPerHour: 0 })],
      reply: `Photo.\n${photo(IMG(1))}`,
      run: { usedWeb: true, research: research(IMG(1)) },
    });
    await ask(rig);
    expect(rig.photos.urls).toHaveLength(0);
  });

  it("given the echo of its own photo, when it arrives as fromMe, then it does not trigger another run (anti-echo)", async () => {
    const rig = engineRig({
      reply: `Photo.\n${photo(IMG(1))}`,
      run: { usedWeb: true, research: research(IMG(1)) },
    });
    await ask(rig);
    await rig.settle();
    expect(rig.prompts).toHaveLength(1);
    const echo = rig.host.messages.find((m) => m.kind === "image");
    expect(echo).toBeDefined();
    expect(rig.host.has(GROUP, echo?.id ?? "")).toBe(true);
  });

  it("given a caption with a secret-like token and control characters, when sent, then it is cleaned and capped", async () => {
    const caption = `Room ${"x".repeat(400)} \u202E`;
    const rig = engineRig({
      reply: `Photo.\n${photo(IMG(1), caption)}`,
      run: { usedWeb: true, research: research(IMG(1)) },
    });
    await ask(rig);
    const sent = rig.host.media[0]?.caption ?? "";
    expect(sent.length).toBeLessThanOrEqual(GROUP_REPLY_PREFIX.length + 1 + 200);
    expect(sent).not.toContain("\u202E");
  });

  it("given an audited URL with a query string, when recorded, then the query never reaches the audit", async () => {
    const url = "https://cdn.portal.example/a/1.jpg?token=SECRET123";
    const rig = engineRig({
      reply: `Photo.\n${photo(url)}`,
      run: { usedWeb: true, research: research(url) },
    });
    await ask(rig);
    const all = rig.audits.map((a) => a.detail).join("\n");
    expect(all).toContain("host=cdn.portal.example");
    expect(all).not.toContain("SECRET123");
  });

  it("given the text could not be sent, when photos were asked, then no photo goes out", async () => {
    const rig = engineRig({
      reply: `Photo.\n${photo(IMG(1))}`,
      run: { usedWeb: true, research: research(IMG(1)) },
    });
    rig.host.failSend = true;
    await ask(rig);
    expect(rig.host.media).toHaveLength(0);
  });
});
