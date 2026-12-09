/**
 * `wa notify` / `wa_agent_notify` attachments (photo, screenshot or file for the owner's own chat).
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deliverAttachments } from "../../../src/sessions/notify/attachment-delivery.js";
import {
  createAttachmentStager,
  MAX_NOTIFY_ATTACHMENTS,
  type StagedAttachment,
} from "../../../src/sessions/notify/attachments.js";
import {
  createNotifyServer,
  createNotifyService,
  DEFAULT_NOTIFY_CONFIG,
  MemoryNotifyStore,
  type NotifyAuditEvent,
  NotifyTokenRegistry,
  notifyAuditDetail,
  runNotifyCli,
} from "../../../src/sessions/notify/index.js";
import { FakeClock } from "../../helpers/fake-clock.js";
import { McpTestClient } from "../../helpers/mcp-test-client.js";
import { BINDING } from "./harness.js";

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(40, 7),
]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 3)]);
const PDF = Buffer.from("%PDF-1.4\n conteudo do pdf de teste");

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

function setup(options: { maxBytes?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), "wa-attach-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const stateDir = join(home, ".wa-agent");
  const work = join(root, "work");
  for (const dir of [home, stateDir, join(stateDir, "outbox"), work]) mkdirSync(dir, { recursive: true });
  const stager = createAttachmentStager({ stateDir, home, maxBytes: () => options.maxBytes ?? 1024 * 1024 });
  return { root, home, stateDir, work, stager };
}

describe("attachment stager", () => {
  it("Given a PNG with a wrong extension, when inspected, then it is an image by content and staged with mode 0600 in the outbox", async () => {
    const { work, stager, stateDir } = setup();
    const file = join(work, "print.dat");
    writeFileSync(file, PNG);

    const checked = await stager.inspect([file]);
    expect(checked).toMatchObject({ ok: true });
    if (!checked.ok) return;
    expect(checked.items[0]).toMatchObject({ kind: "image", mimetype: "image/png", sizeBytes: PNG.length });
    const [staged] = await stager.stage(checked.items);

    expect(staged?.stagedPath.startsWith(join(stateDir, "outbox"))).toBe(true);
    expect(statSync(staged?.stagedPath ?? "").mode & 0o777).toBe(0o600);
    expect(readFileSync(staged?.stagedPath ?? "").equals(PNG)).toBe(true);
    expect(staged?.stagedPath.endsWith(".png")).toBe(true);
  });

  it("Given a jpg and a pdf, when inspected, then the jpg is an image and the pdf a document with its mimetype", async () => {
    const { work, stager } = setup();
    writeFileSync(join(work, "a.jpg"), JPG);
    writeFileSync(join(work, "relatorio.pdf"), PDF);

    const checked = await stager.inspect([join(work, "a.jpg"), join(work, "relatorio.pdf")]);

    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.items.map((i) => [i.kind, i.mimetype])).toEqual([
      ["image", "image/jpeg"],
      ["document", "application/pdf"],
    ]);
  });

  it("Given a symbolic link, when inspected, then it is refused with a clear message", async () => {
    const { work, stager } = setup();
    writeFileSync(join(work, "real.png"), PNG);
    symlinkSync(join(work, "real.png"), join(work, "link.png"));

    const checked = await stager.inspect([join(work, "link.png")]);

    expect(checked).toMatchObject({ ok: false, reason: "symlink" });
    expect(!checked.ok && checked.detail).toContain("symbolic links");
  });

  it("Given a file above the media limit, when inspected, then it is refused as too large", async () => {
    const { work, stager } = setup({ maxBytes: 100 });
    writeFileSync(join(work, "grande.pdf"), Buffer.alloc(101, 1));

    const checked = await stager.inspect([join(work, "grande.pdf")]);

    expect(checked).toMatchObject({ ok: false, reason: "too_large" });
    expect(!checked.ok && checked.detail).toContain("policy.maxMediaBytes");
  });

  it("Given obvious sensitive folders, when inspected, then each is refused and the wa outbox is still allowed", async () => {
    const { home, stateDir, stager } = setup();
    const secrets: string[] = [];
    for (const dir of [
      join(home, ".ssh"),
      join(home, ".agent-vault"),
      join(home, ".agent-vault.bak"),
      join(home, "Library", "Keychains"),
      stateDir,
    ]) {
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "x.txt");
      writeFileSync(file, "segredo");
      secrets.push(file);
    }
    const okFile = join(stateDir, "outbox", "ok.png");
    writeFileSync(okFile, PNG);

    for (const file of secrets) {
      const checked = await stager.inspect([file]);
      expect(checked, file).toMatchObject({ ok: false, reason: "sensitive_path" });
      expect(!checked.ok && checked.detail).toContain("refused");
    }
    expect((await stager.inspect([okFile])).ok).toBe(true);
  });

  it("Given a symlinked parent folder pointing into ~/.ssh, when inspected, then it is refused by the real path", async () => {
    const { home, work, stager } = setup();
    mkdirSync(join(home, ".ssh"));
    writeFileSync(join(home, ".ssh", "id.pdf"), PDF);
    symlinkSync(join(home, ".ssh"), join(work, "atalho"));

    const checked = await stager.inspect([join(work, "atalho", "id.pdf")]);

    expect(checked).toMatchObject({ ok: false, reason: "sensitive_path" });
  });

  it("Given a relative path, a missing file, a folder, an empty file and too many files, when inspected, then each is refused", async () => {
    const { work, stager } = setup();
    writeFileSync(join(work, "vazio.txt"), "");
    const reasons: string[] = [];
    for (const path of ["relativo.png", join(work, "nao-existe.png"), work, join(work, "vazio.txt")]) {
      const r = await stager.inspect([path]);
      reasons.push(r.ok ? "ok" : r.reason);
    }
    const many = await stager.inspect(
      Array.from({ length: MAX_NOTIFY_ATTACHMENTS + 1 }, () => join(work, "x")),
    );

    expect(reasons).toEqual(["not_absolute", "not_found", "not_regular_file", "empty_file"]);
    expect(many).toMatchObject({ ok: false, reason: "too_many" });
  });
});

describe("notify service with attachments", () => {
  function makeService(options: { withStager?: boolean } = {}) {
    const env = setup();
    const clock = new FakeClock();
    const tokens = new NotifyTokenRegistry({
      now: () => clock.now(),
      maxCalls: DEFAULT_NOTIFY_CONFIG.maxCallsPerToken,
      graceMs: DEFAULT_NOTIFY_CONFIG.tokenGraceMs,
    });
    const audit: NotifyAuditEvent[] = [];
    const ingested: { attachments?: StagedAttachment[] }[] = [];
    let seq = 0;
    const service = createNotifyService({
      tokens,
      store: new MemoryNotifyStore(),
      observer: { audit: (e) => audit.push(e) },
      ingest: async (e) => {
        ingested.push(e.attachments ? { attachments: e.attachments } : {});
      },
      ...(options.withStager === false ? {} : { attachments: env.stager }),
      config: () => DEFAULT_NOTIFY_CONFIG,
      now: () => clock.now(),
      newId: () => `ntf:${++seq}`,
    });
    return { ...env, tokens, audit, ingested, service };
  }

  it("Given an image and a pdf, when notified, then it is accepted, the copies are handed to the ingest and the audit has only type and size", async () => {
    const h = makeService();
    writeFileSync(join(h.work, "photo.png"), PNG);
    writeFileSync(join(h.work, "doc.pdf"), PDF);
    const token = h.tokens.issue(BINDING);

    const reply = await h.service.handleRaw(token, {
      kind: "final_report",
      text: "Segue a foto e o relatorio.",
      attachments: [join(h.work, "photo.png"), join(h.work, "doc.pdf")],
    });

    expect(reply).toEqual({ accepted: true, notifyId: "ntf:1" });
    const staged = h.ingested[0]?.attachments ?? [];
    expect(staged.map((a) => a.kind)).toEqual(["image", "document"]);
    expect(staged.every((a) => a.stagedPath.startsWith(join(h.stateDir, "outbox")))).toBe(true);
    const accepted = h.audit.find((e) => e.event === "notify_accepted");
    expect(accepted?.attachments).toEqual([
      { kind: "image", sizeBytes: PNG.length },
      { kind: "document", sizeBytes: PDF.length },
    ]);
    const line = JSON.stringify(h.audit) + (notifyAuditDetail(accepted as NotifyAuditEvent) ?? "");
    expect(line).not.toContain("photo.png");
    expect(line).not.toContain(h.work);
    expect(notifyAuditDetail(accepted as NotifyAuditEvent)).toBe(
      `final_report attachments=image:${PNG.length},document:${PDF.length}`,
    );
  });

  it("Given a symbolic link, when notified, then it is denied with the clear detail, audited without the path, and nothing is copied or ingested", async () => {
    const h = makeService();
    writeFileSync(join(h.work, "real.png"), PNG);
    symlinkSync(join(h.work, "real.png"), join(h.work, "link.png"));
    const token = h.tokens.issue(BINDING);

    const reply = await h.service.handleRaw(token, {
      kind: "question",
      text: "olha",
      attachments: [join(h.work, "link.png")],
    });

    expect(reply).toMatchObject({ accepted: false, reason: "attachment_invalid" });
    expect((reply as { detail?: string }).detail).toContain("symbolic links");
    expect(h.ingested).toHaveLength(0);
    expect(JSON.stringify(h.audit)).not.toContain(h.work);
    expect(h.service.deniedCounts().attachment_invalid).toBe(1);
  });

  it("Given a sensitive path, when notified, then it is denied and no copy lands in the outbox", async () => {
    const h = makeService();
    mkdirSync(join(h.home, ".ssh"));
    writeFileSync(join(h.home, ".ssh", "nota.txt"), "x");
    const token = h.tokens.issue(BINDING);

    const reply = await h.service.handleRaw(token, {
      kind: "question",
      text: "olha",
      attachments: [join(h.home, ".ssh", "nota.txt")],
    });

    expect(reply).toMatchObject({ accepted: false, reason: "attachment_invalid" });
    expect((reply as { detail?: string }).detail).toContain("protected folder");
    expect(h.ingested).toHaveLength(0);
  });

  it("Given a daemon without the stager, when notified with a file, then it is denied instead of silently dropping it", async () => {
    const h = makeService({ withStager: false });
    writeFileSync(join(h.work, "photo.png"), PNG);
    const token = h.tokens.issue(BINDING);

    const reply = await h.service.handleRaw(token, {
      kind: "question",
      text: "olha",
      attachments: [join(h.work, "photo.png")],
    });

    expect(reply).toMatchObject({ accepted: false, reason: "attachment_invalid" });
  });

  it("Given more than five files, when notified, then the payload is rejected", async () => {
    const h = makeService();
    const token = h.tokens.issue(BINDING);

    const reply = await h.service.handleRaw(token, {
      kind: "question",
      text: "olha",
      attachments: Array.from({ length: MAX_NOTIFY_ATTACHMENTS + 1 }, (_, i) => join(h.work, `${i}.png`)),
    });

    expect(reply.accepted).toBe(false);
  });
});

describe("attachment delivery", () => {
  const notification = { sessionName: "Radar", sessionCode: "a3f9c21e", delegationId: "dlg-1" };
  const staged = (name: string, kind: "image" | "document"): StagedAttachment => ({
    stagedPath: `/state/outbox/${name}`,
    displayName: name,
    kind,
    mimetype: kind === "image" ? "image/png" : "application/pdf",
    sizeBytes: 10,
  });

  it("Given two attachments, when delivered, then each goes with the session label as caption, in order, and the copies are discarded", async () => {
    const sent: { kind: string; caption?: string }[] = [];
    const discarded: StagedAttachment[][] = [];
    const items = [staged("photo.png", "image"), staged("doc.pdf", "document")];

    const result = await deliverAttachments(
      {
        send: async (input) => {
          sent.push({ kind: input.kind, ...(input.caption ? { caption: input.caption } : {}) });
        },
        discard: async (i) => {
          discarded.push([...i]);
        },
      },
      notification,
      items,
    );

    expect(result).toEqual({ sent: 2, failed: 0 });
    expect(sent.map((s) => s.kind)).toEqual(["image", "document"]);
    expect(sent[0]?.caption).toBe('[Session "Radar" · a3f9c21e] attachment 1/2: photo.png');
    expect(sent[1]?.caption).toContain("attachment 2/2: doc.pdf");
    expect(discarded).toEqual([items]);
  });

  it("Given a local notice, when delivered, then the caption keeps the unconfirmed sender line; and a failed send does not stop the next one", async () => {
    const captions: string[] = [];
    let n = 0;

    const result = await deliverAttachments(
      {
        send: async (input) => {
          n += 1;
          if (n === 1) throw new Error("falhou");
          captions.push(input.caption ?? "");
        },
        discard: async () => undefined,
      },
      { ...notification, delegationId: "local:sess:abcd" },
      [staged("a.png", "image"), staged("b.png", "image")],
    );

    expect(result).toEqual({ sent: 1, failed: 1 });
    expect(captions[0]).toContain("Came through the wa notify command on this Mac");
  });
});

describe("wa notify CLI with --attach", () => {
  async function run(
    argv: string[],
    reply = { accepted: true } as { accepted: boolean; reason?: string; detail?: string },
  ) {
    const err: string[] = [];
    const calls: { attachments?: string[] }[] = [];
    const code = await runNotifyCli({
      argv,
      env: { WA_NOTIFY_TOKEN: "tkn" },
      readStdin: async () => "text",
      call: async (_token, input) => {
        calls.push(input);
        return reply;
      },
      out: () => undefined,
      err: (l) => err.push(l),
    });
    return { code, err, calls };
  }

  it("Given repeated --attach flags, when run, then all files go to the route", async () => {
    const r = await run(["--kind", "final_report", "--attach", "/a/photo.png", "--attach=/a/doc.pdf"]);
    expect(r.code).toBe(0);
    expect(r.calls[0]?.attachments).toEqual(["/a/photo.png", "/a/doc.pdf"]);
  });

  it("Given more than five --attach flags, when run, then usage error without calling", async () => {
    const argv = [
      "--kind",
      "question",
      ...Array.from({ length: 6 }, (_, i) => ["--attach", `/a/${i}.png`]).flat(),
    ];
    const r = await run(argv);
    expect(r.code).toBe(2);
    expect(r.calls).toHaveLength(0);
  });

  it("Given a refused attachment, when run, then the message shows the clear detail", async () => {
    const r = await run(["--kind", "question", "--attach", "/a/x"], {
      accepted: false,
      reason: "attachment_invalid",
      detail: 'Attachment "x" refused: it is inside a protected folder (~/.ssh).',
    });
    expect(r.code).toBe(1);
    expect(r.err.join("")).toContain("protected folder");
  });
});

describe("wa_agent_notify MCP tool with attachments", () => {
  async function connect(call: Parameters<typeof createNotifyServer>[0]["call"]) {
    const client = await McpTestClient.connect(createNotifyServer({ call }));
    cleanups.push(() => client.close());
    return client;
  }

  it("Given the tool, when listing it, then the schema offers an attachments field", async () => {
    const client = await connect(async () => ({ accepted: true }));
    expect(JSON.stringify((await client.listTools())[0])).toContain("attachments");
  });

  it("Given attachments, when the tool runs, then relative paths are made absolute and forwarded", async () => {
    const seen: unknown[] = [];
    const client = await connect(async (input) => {
      seen.push(input);
      return { accepted: true };
    });

    const out = await client.callTool("wa_agent_notify", {
      kind: "final_report",
      text: "pronto",
      attachments: ["/tmp/a.png", "rel/b.pdf"],
    });

    expect(out.isError).toBeFalsy();
    const forwarded = seen[0] as { attachments: string[] };
    expect(forwarded.attachments[0]).toBe("/tmp/a.png");
    expect(forwarded.attachments[1]?.startsWith("/")).toBe(true);
    expect(forwarded.attachments[1]?.endsWith("rel/b.pdf")).toBe(true);
  });

  it("Given a refused attachment, when the tool runs, then the error carries the clear detail; and more than five files are rejected by the schema", async () => {
    let calls = 0;
    const client = await connect(async () => {
      calls += 1;
      return {
        accepted: false,
        reason: "attachment_invalid",
        detail: "Attachment refused: symbolic links are not accepted.",
      };
    });

    const refused = await client.callTool("wa_agent_notify", {
      kind: "question",
      text: "olha",
      attachments: ["/tmp/link.png"],
    });
    const parsed = JSON.parse(refused.content[0]?.text ?? "{}");
    expect(refused.isError).toBe(true);
    expect(parsed).toMatchObject({ reason: "attachment_invalid" });
    expect(parsed.detail).toContain("symbolic links");

    const tooMany = await client.callTool("wa_agent_notify", {
      kind: "question",
      text: "olha",
      attachments: Array.from({ length: 6 }, (_, i) => `/tmp/${i}.png`),
    });
    expect(tooMany.isError).toBe(true);
    expect(calls).toBe(1);
  });
});
