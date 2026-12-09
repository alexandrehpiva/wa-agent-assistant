import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { groupAssistantPersona } from "../../src/agent/prompt.js";
import { cleanLink, productLink } from "../../src/group-assistant/browser/clean-url.js";
import { toolTrace } from "../../src/group-assistant/browser/hub.js";
import { PHOTO_TAG } from "../../src/group-assistant/constants.js";
import { buildGroupPrompt } from "../../src/group-assistant/prompt.js";
import { SqliteGroupStore } from "../../src/group-assistant/store.js";
import {
  createFileTracer,
  findTrace,
  formatTimeline,
  listTraces,
  pruneTraces,
  readTraceLines,
} from "../../src/group-assistant/trace.js";
import { engineRig } from "./helpers.js";

const NOW = Date.parse("2026-12-05T19:17:00Z");
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wa-trace-test-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("group run trace", () => {
  it("given a run, when events are written, then the JSONL is 0600 inside a 0700 folder of the day and has the timeline", () => {
    const tracer = createFileTracer({ dir, now: () => NOW });
    const run = tracer.begin({ groupJid: "1@g.us", groupName: "Searches" });
    run.event("tool", { name: "browser_open", ok: true });
    run.end("answered");
    const file = findTrace(dir, run.id) as string;
    expect(file).toContain("2026-12-05");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "2026-12-05")).mode & 0o777).toBe(0o700);
    const lines = readTraceLines(file);
    expect(lines.map((l) => l.ev)).toEqual(["start", "tool", "end"]);
    expect(formatTimeline(lines)).toContain("browser_open");
    expect(findTrace(dir, "last")).toBe(file);
  });

  it("given cookies, tokens, passwords and a long page, when traced, then secrets are dropped, text is capped and redacted", () => {
    const tracer = createFileTracer({ dir, now: () => NOW });
    const run = tracer.begin({ groupJid: "1@g.us", groupName: "x" });
    run.event("tool", {
      cookie: "SESSION=abc",
      headers: { authorization: "Bearer zzz" },
      password: "hunter2",
      url: "https://shop.example/p?token=ABCDEF1234567890&q=1",
      head: "x".repeat(5000),
    });
    run.end("answered");
    const raw = JSON.stringify(readTraceLines(findTrace(dir, run.id) as string));
    expect(raw).not.toContain("SESSION=abc");
    expect(raw).not.toContain("hunter2");
    expect(raw).not.toContain("Bearer zzz");
    expect(raw).not.toContain("ABCDEF1234567890");
    expect(raw.length).toBeLessThan(2000);
  });

  it("given the owner's cookie window, when a tool is traced, then only domain, status and size are kept (no text, no query, no title)", () => {
    const out = {
      text: "url: https://bank.example/extrato?id=9\ntitle: Balance $ 10,000\nhttp status: 200\nbalance 10,000",
      isError: false,
    };
    const data = toolTrace(
      true,
      "browser_type",
      { ref: "e1", text: "secret", url: "https://bank.example/extrato?id=9" },
      out,
      5,
    );
    const raw = JSON.stringify(data);
    expect(raw).not.toContain("secret");
    expect(raw).not.toContain("10,000");
    expect(raw).not.toContain("id=9");
    expect(raw).toContain("bank.example");
    expect(data.status).toBe(200);
  });

  it("given the normal window, when a tool is traced, then url, status, title and a short head are kept", () => {
    const out = {
      text: "url: https://shop.example/p\ntitle: Smart Speaker\nhttp status: 403\nblocked",
      isError: false,
    };
    const data = toolTrace(false, "browser_open", { url: "https://shop.example/p" }, out, 7);
    expect(data).toMatchObject({ name: "browser_open", status: 403, title: "Smart Speaker", ok: true });
  });

  it("given old day folders, when pruned, then only the ones older than 14 days go away", () => {
    for (const day of ["2026-11-01", "2026-11-25", "2026-12-05"]) {
      mkdirSync(join(dir, day), { recursive: true });
      writeFileSync(join(dir, day, "g-x.jsonl"), "{}\n");
    }
    expect(pruneTraces(dir, NOW)).toBe(1);
    expect(listTraces(dir).length).toBe(0);
    const tracer = createFileTracer({ dir, now: () => NOW });
    const run = tracer.begin({ groupJid: "1@g.us", groupName: "x" });
    run.end("answered");
    expect(listTraces(dir, NOW - 1000).map((t) => t.id)).toEqual([run.id]);
    utimesSync(dir, new Date(), new Date());
  });

  it("given the sqlite store, when a run starts and ends, then the index lists it and forgets old ones", () => {
    const store = new SqliteGroupStore(new DatabaseSync(":memory:") as never);
    const tracer = createFileTracer({
      dir,
      now: () => NOW,
      index: {
        start: (row) => store.traceStart(row),
        end: (id, at, outcome, tools) => store.traceEnd(id, at, outcome, tools),
      },
    });
    const run = tracer.begin({ groupJid: "1@g.us", groupName: "x" });
    run.event("tool", {});
    run.end("answered");
    const rows = store.traceList(0, 10);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: run.id, outcome: "answered", tools: 1 });
    store.traceForget(NOW + 1);
    expect(store.traceList(0, 10)).toHaveLength(0);
  });

  it("given a write failure, when the run goes on, then it never throws", () => {
    const tracer = createFileTracer({ dir: join(dir, "a\0b"), now: () => NOW });
    const run = tracer.begin({ groupJid: "1@g.us", groupName: "x" });
    expect(() => {
      run.event("tool", {});
      run.end("answered");
    }).not.toThrow();
  });
});

describe("clean product link", () => {
  it("given an Amazon URL full of tracking, when cleaned, then it becomes /dp/ASIN", () => {
    expect(
      cleanLink("https://www.amazon.com/Smart-Speaker/dp/B09B8VGCR8/ref=sr_1_2?crid=1&sprefix=echo&th=1"),
    ).toBe("https://www.amazon.com/dp/B09B8VGCR8");
  });

  it("given a canonical on the same site, when building the link, then the canonical is used without tracking", () => {
    expect(productLink("https://shop.example/x?utm_source=a", "/p/notebook?utm_medium=b&id=3")).toBe(
      "https://shop.example/p/notebook?id=3",
    );
  });

  it("given a canonical on another site, when building the link, then it is ignored", () => {
    expect(productLink("https://shop.example/x?utm_source=a&id=2", "https://evil.com/y")).toBe(
      "https://shop.example/x?id=2",
    );
  });

  it("given a non-http URL, when cleaned, then it is empty", () => {
    expect(cleanLink("file:///etc/passwd")).toBe("");
  });
});

describe("browser persona and rules", () => {
  it("given the browser is on, when the persona is built, then it names the browser tools, not only two tools", () => {
    const persona = groupAssistantPersona(true);
    expect(persona).toContain("browser_open");
    expect(persona).not.toContain("only two tools");
    expect(groupAssistantPersona(false)).toContain("only two tools");
  });

  it("given the browser is on, when the prompt is built, then it has the postal-code flow, the first-answer rule and no narration", () => {
    const prompt = buildGroupPrompt({
      groupName: "g",
      ownerName: "A",
      now: 0,
      routines: [],
      browser: true,
      skills: [],
      context: { files: [], history: [], scheduleLines: [], corpus: "" },
    });
    expect(prompt).toContain("FIRST answer");
    expect(prompt).toContain("browser_wait");
    expect(prompt).toContain("never accept the CEP the browser or the store assumed");
    expect(prompt).toContain("Never narrate your process");
    expect(prompt).toContain("only that the store blocked");
  });
});

describe("photo read by the browser", () => {
  it("given an image URL that browser_snapshot listed, when the model asks for the photo, then it is accepted like a web one", async () => {
    const url = "https://m.media-amazon.com/images/I/speaker.jpg";
    const research = `--- images on the page (absolute URLs) ---\n${url}`;
    const rig = engineRig({
      reply: `Here it is.\n<${PHOTO_TAG}>${JSON.stringify({ url, caption: "Smart Speaker" })}</${PHOTO_TAG}>`,
      run: { usedWeb: true, research },
    });
    rig.host.memberSays("send the photo of the speaker?");
    await rig.settle();
    expect(rig.audits.some((a) => a.action === "group_photo" && a.detail.includes("not_in_research"))).toBe(
      false,
    );
  });
});
