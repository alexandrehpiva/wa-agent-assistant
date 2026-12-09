import { describe, expect, it } from "vitest";
import type { CliDeps } from "../../src/cli/context.js";
import { buildProgram, runProgram } from "../../src/cli/program.js";
import type { SessionSummary } from "../../src/core/agent-ports.js";
import { createSessionsCliRegistrar } from "../../src/sessions/cli.js";
import {
  plainSessionText,
  rankOpenCandidates,
  resumeCommandLine,
  type SessionOpener,
} from "../../src/sessions/open-session.js";
import { createHarness } from "../helpers/cli-harness.js";
import { NOW } from "../helpers/fake-api.js";

const HD = "82827bf4-a435-4f8a-8c70-4806d3b7c40f";
const VAULT = "/Users/me/Documents/Notes/Workspace";

function wrap(id: string, text: string): string {
  return `<untrusted_session_content session="${id}">\n${text}\n</untrusted_session_content>`;
}

function summary(over: Partial<SessionSummary> & { sessionId: string }): SessionSummary {
  return {
    projectDir: VAULT,
    cwd: VAULT,
    title: null,
    aiTitle: null,
    firstPrompt: null,
    lastPrompt: null,
    entrypoint: "sdk-cli",
    sizeBytes: 1,
    mtimeMs: NOW - 3_600_000,
    kind: "headless",
    ...over,
  };
}

const hd = summary({ sessionId: HD, title: wrap(HD, "External HD 2TB backup research") });
const samsungA = summary({
  sessionId: "24a028d3-54be-4e0a-90e6-1cbe9a7e7919",
  title: wrap("24a028d3", "Samsung café research 1400"),
  cwd: "/Users/me/Projects",
  projectDir: "/Users/me/Projects",
  mtimeMs: NOW - 600_000,
});
const samsungB = summary({
  sessionId: "19e9d68c-1beb-45f3-a5bd-915e23f02ad1",
  title: wrap("19e9d68c", "Samsung café research 1400"),
  mtimeMs: NOW - 7_200_000,
});
const promptOnly = summary({
  sessionId: "aaaaaaaa-0000-4000-8000-000000000000",
  title: wrap("aaaaaaaa", "Another topic"),
  firstPrompt: wrap("aaaaaaaa", "talks about the external hd"),
});

describe("rankOpenCandidates", () => {
  it("Given the wrapped title, when cleaning it, then only the plain name is left", () => {
    expect(plainSessionText(hd.title)).toBe("External HD 2TB backup research");
    expect(plainSessionText(wrap("x", "a\u001b[31mb"))).toBe("a [31mb");
    expect(plainSessionText(null)).toBeNull();
  });

  it("Given words out of order and without accents, when ranking, then the name with all of them matches", () => {
    const ranked = rankOpenCandidates("2tb research", [promptOnly, hd]);
    expect(ranked.map((c) => [c.session.sessionId, c.match])).toEqual([[HD, "name"]]);
    expect(rankOpenCandidates("samsung cafe", [samsungB, samsungA]).map((c) => c.session.sessionId)).toEqual([
      samsungA.sessionId,
      samsungB.sessionId,
    ]);
  });

  it("Given an exact name and a partial one, when ranking, then the exact name comes first", () => {
    const longer = summary({
      sessionId: "bbbbbbbb-0000-4000-8000-000000000000",
      title: wrap("b", "External HD 2TB backup research part 2"),
      mtimeMs: NOW,
    });
    const ranked = rankOpenCandidates("external hd 2tb backup research", [longer, hd]);
    expect(ranked.map((c) => c.match)).toEqual(["exact_name", "name"]);
    expect(ranked[0]?.session.sessionId).toBe(HD);
  });

  it("Given no name matches, when ranking, then the sessions found by prompt text are offered", () => {
    expect(rankOpenCandidates("external hd", [promptOnly]).map((c) => c.match)).toEqual(["prompt"]);
  });

  it("Given a session id, when ranking, then only that session is returned", () => {
    expect(rankOpenCandidates(HD.toUpperCase(), [samsungA, hd]).map((c) => c.match)).toEqual(["id"]);
    expect(rankOpenCandidates("00000000-0000-4000-8000-000000000000", [hd])).toEqual([]);
  });

  it("Given a folder with a quote, when building the command, then it is shell-quoted", () => {
    const odd = summary({ sessionId: HD, cwd: "/tmp/it's here" });
    expect(resumeCommandLine(odd)).toBe(`cd '/tmp/it'\\''s here' && claude --resume ${HD}`);
  });
});

function setup(options: {
  interactive?: boolean;
  byQuery?: Record<string, SessionSummary[]>;
  all?: SessionSummary[];
  pick?: number | null;
  exitCode?: number;
  dirExists?: boolean;
  confirm?: boolean;
}) {
  const h = createHarness({ interactive: options.interactive ?? false });
  if (options.confirm !== undefined) h.answers.push(options.confirm);
  const calls: unknown[] = [];
  (h.deps.api as unknown as Record<string, unknown>).callModule = async (method: string, input: unknown) => {
    calls.push({ method, input });
    const query = (input as { query?: string }).query;
    if (query !== undefined) return { sessions: options.byQuery?.[query] ?? [] };
    return { sessions: options.all ?? [] };
  };
  const launched: { cwd: string; sessionId: string }[] = [];
  const asked: string[] = [];
  const opener: SessionOpener = {
    dirExists: () => options.dirExists ?? true,
    launch: async (input) => {
      launched.push(input);
      return options.exitCode ?? 0;
    },
    askNumber: async (question) => {
      asked.push(question);
      return options.pick ?? null;
    },
  };
  const run = async (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const deps: CliDeps = {
      ...h.deps,
      io: { ...h.deps.io, out: (t) => out.push(t), err: (t) => err.push(t) },
    };
    const program = buildProgram(deps, [
      { name: "sessions", rpcRoutes: {}, mcpTools: [], cliCommands: [createSessionsCliRegistrar(opener)] },
    ]);
    const code = await runProgram(program, deps, argv);
    return { code, out: out.join(""), err: err.join("") };
  };
  return { run, calls, launched, asked };
}

describe("wa sessions open", () => {
  it("Given one session matches the name, when opening, then claude --resume runs in its folder", async () => {
    const t = setup({ byQuery: { "research hd": [hd] } });

    const res = await t.run("sessions", "open", "research", "hd");

    expect(res.code).toBe(0);
    expect(t.calls).toEqual([{ method: "sessionsList", input: { query: "research hd", limit: 100 } }]);
    expect(t.launched).toEqual([{ cwd: VAULT, sessionId: HD }]);
    expect(res.err).toContain('Opening "External HD 2TB backup research"');
  });

  it("Given the daemon finds nothing for the exact phrase, when opening, then the recent sessions are matched by name words", async () => {
    const t = setup({ all: [promptOnly, hd] });

    const res = await t.run("sessions", "open", "hd 2tb");

    expect(res.code).toBe(0);
    expect(t.calls).toEqual([
      { method: "sessionsList", input: { query: "hd 2tb", limit: 100 } },
      { method: "sessionsList", input: { limit: 100 } },
    ]);
    expect(t.launched.map((l) => l.sessionId)).toEqual([HD]);
  });

  it("Given --print, when opening, then the command is printed and nothing runs", async () => {
    const t = setup({ byQuery: { "research hd": [hd] } });

    const res = await t.run("sessions", "open", "research hd", "--print");

    expect(res.out.trim()).toBe(`cd '${VAULT}' && claude --resume ${HD}`);
    expect(t.launched).toEqual([]);
  });

  it("Given two sessions with the same name in a terminal, when the owner picks 2, then the second one opens", async () => {
    const t = setup({ interactive: true, byQuery: { samsung: [samsungB, samsungA] }, pick: 2 });

    const res = await t.run("sessions", "open", "samsung");

    expect(res.code).toBe(0);
    expect(res.err).toMatch(/1\. Samsung café research 1400 .*\/Users\/me\/Projects/);
    expect(t.asked).toEqual(["Which one to open (1-2)? "]);
    expect(t.launched.map((l) => l.sessionId)).toEqual([samsungB.sessionId]);
  });

  it("Given several matches outside a terminal, when opening without --pick, then the list is shown and nothing runs", async () => {
    const t = setup({ byQuery: { samsung: [samsungB, samsungA] } });

    const res = await t.run("sessions", "open", "samsung");
    const picked = await t.run("sessions", "open", "samsung", "--pick", "1");

    expect(res.code).not.toBe(0);
    expect(res.err).toContain("2 sessions match");
    expect(res.err).toContain("--pick");
    expect(picked.code).toBe(0);
    expect(t.launched.map((l) => l.sessionId)).toEqual([samsungA.sessionId]);
  });

  it("Given a session id, when opening, then it is looked up in the listing and opened", async () => {
    const t = setup({ all: [samsungA, hd] });

    await t.run("sessions", "open", HD);

    expect(t.calls).toEqual([{ method: "sessionsList", input: { limit: 100 } }]);
    expect(t.launched.map((l) => l.sessionId)).toEqual([HD]);
  });

  it("Given no session matches, when opening, then it fails with a hint and nothing runs", async () => {
    const t = setup({});

    const res = await t.run("sessions", "open", "nothing like this");

    expect(res.code).not.toBe(0);
    expect(res.err).toContain('No session matches "nothing like this"');
    expect(t.launched).toEqual([]);
  });

  it("Given a session written a minute ago, when opening outside a terminal, then --force is required", async () => {
    const fresh = { ...hd, mtimeMs: NOW - 60_000 };
    const t = setup({ byQuery: { "research hd": [fresh] } });

    const refused = await t.run("sessions", "open", "research hd");
    const forced = await t.run("sessions", "open", "research hd", "--force");

    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("may still be running");
    expect(forced.code).toBe(0);
    expect(t.launched).toHaveLength(1);
  });

  it("Given a session written a minute ago in a terminal, when the owner says no, then nothing runs", async () => {
    const fresh = { ...hd, mtimeMs: NOW - 60_000 };
    const t = setup({ interactive: true, byQuery: { "research hd": [fresh] }, confirm: false });

    const res = await t.run("sessions", "open", "research hd");

    expect(res.code).not.toBe(0);
    expect(t.launched).toEqual([]);
  });

  it("Given the folder is gone or claude fails, when opening, then the command fails", async () => {
    const gone = setup({ byQuery: { "research hd": [hd] }, dirExists: false });
    const failing = setup({ byQuery: { "research hd": [hd] }, exitCode: 3 });

    const a = await gone.run("sessions", "open", "research hd");
    const b = await failing.run("sessions", "open", "research hd");

    expect(a.code).not.toBe(0);
    expect(a.err).toContain("no longer exists");
    expect(gone.launched).toEqual([]);
    expect(b.code).not.toBe(0);
    expect(b.err).toContain("claude exited with code 3");
  });
});
