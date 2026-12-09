import { describe, expect, it } from "vitest";
import { type CommandActions, CommandRouter, helpText, parseCommand } from "../../../src/agent/commands.js";
import type { ApprovalMatch } from "../../../src/core/agent-ports.js";
import { candidate } from "../pipeline/helpers.js";

function fixture(match: ApprovalMatch = { matched: false }) {
  const replies: string[] = [];
  const calls: string[] = [];
  const asked: string[] = [];
  const actions: CommandActions = {
    pause: (reason) => void calls.push(`pause:${reason}`),
    resume: async () => void calls.push("resume"),
    cancel: async () => {
      calls.push("cancel");
      return { cancelledRun: true, dropped: 2 };
    },
    status: () => "STATUS TEXT",
    retry: async () => "queued",
    newSession: () => void calls.push("new"),
  };
  const router = new CommandRouter();
  const handle = (text: string) =>
    router.handle(candidate({ text }), {
      reply: async (t) => void replies.push(t),
      actions,
      approvals: {
        matchReply: ({ text: t }) => {
          asked.push(t);
          return match;
        },
      },
    });
  return { router, replies, calls, asked, handle };
}

describe("parseCommand", () => {
  it("given slash texts, when parsed, then name is lowercased and args trimmed; plain text is not a command", () => {
    expect(parseCommand("/Pause  going out ")).toEqual({ name: "pause", args: "going out" });
    expect(parseCommand("/status@bot")).toEqual({ name: "status", args: "" });
    expect(parseCommand("/não A7K2")).toEqual({ name: "não", args: "A7K2" });
    expect(parseCommand("hello /pause")).toBeNull();
    expect(parseCommand("/home/user/file")).toBeNull();
  });
});

describe("CommandRouter /usage", () => {
  it("given /usage, when handled, then the usage action answers without running the assistant, and the Portuguese alias /uso is the same command", async () => {
    const replies: string[] = [];
    const router = new CommandRouter();
    const ctx = (usage?: () => Promise<string>) => ({
      reply: async (t: string) => void replies.push(t),
      actions: {
        pause: () => undefined,
        resume: async () => undefined,
        cancel: async () => ({ cancelledRun: false, dropped: 0 }),
        status: () => "",
        retry: async () => "nothing" as const,
        newSession: () => undefined,
        ...(usage ? { usage } : {}),
      },
    });

    expect(
      await router.handle(
        candidate({ text: "/usage" }),
        ctx(async () => "USO"),
      ),
    ).toBe(true);
    expect(
      await router.handle(
        candidate({ text: "/usage" }),
        ctx(async () => "USAGE 2"),
      ),
    ).toBe(true);
    expect(await router.handle(candidate({ text: "/usage" }), ctx())).toBe(true);
    expect(
      await router.handle(
        candidate({ text: "/uso" }),
        ctx(async () => "USO VIA ALIAS"),
      ),
    ).toBe(true);

    expect(replies).toEqual(["USO", "USAGE 2", "/usage is not available in this daemon.", "USO VIA ALIAS"]);
  });
});

describe("CommandRouter", () => {
  it("given each known command, when handled, then the action runs and the owner gets a reply", async () => {
    const { handle, calls, replies } = fixture();

    for (const text of ["/pause rest", "/resume", "/cancel", "/status", "/retry", "/new", "/help"]) {
      expect(await handle(text), text).toBe(true);
    }

    expect(calls).toEqual(["pause:rest", "resume", "cancel", "new"]);
    expect(replies[2]).toBe("Cancelled the request in progress. Dropped 2 message(s) from the queue.");
    expect(replies).toContain("STATUS TEXT");
    expect(replies).toContain("Running it again.");
    expect(replies).toContain(helpText());
  });

  it("given an unknown slash text such as a path, when handled, then it is not a command", async () => {
    const { handle, replies } = fixture();

    expect(await handle("/etc/hosts what is this")).toBe(false);
    expect(await handle("/frobnicate")).toBe(false);
    expect(replies).toEqual([]);
  });

  it("given /yes CODE and a matching approval, when handled, then the approval service decides and the owner is told the outcome", async () => {
    const { handle, asked, replies } = fixture({ matched: true, outcome: "approved" });

    expect(await handle("/yes A7K2")).toBe(true);
    expect(await handle("yes A7K2")).toBe(true);

    expect(asked).toEqual(["yes A7K2", "yes A7K2"]);
    expect(replies).toEqual(["Okay, doing it now.", "Okay, doing it now."]);
  });

  it("given the English and short verbs, when handled, then the router hands the service the canonical verb", async () => {
    const { handle, asked } = fixture({ matched: true, outcome: "approved" });

    for (const text of ["yes A7K2", "/yes A7K2", "y A7K2", "/y A7K2", "YES a7k2"]) {
      expect(await handle(text), text).toBe(true);
    }
    for (const text of ["no A7K2", "/no A7K2", "deny A7K2", "/deny A7K2", "n A7K2", "/n A7K2", "DENY a7k2"]) {
      expect(await handle(text), text).toBe(true);
    }

    expect(asked.slice(0, 5).every((t) => /^(yes|y) A7K2$/i.test(t))).toBe(true);
    expect(asked.slice(5).every((t) => /^(no|n|deny) A7K2$/i.test(t))).toBe(true);
    expect(asked).toHaveLength(12);
  });

  it("given the Portuguese approval words, when handled, then they are approvals like yes and no", async () => {
    const { handle, asked } = fixture({ matched: true, outcome: "approved" });

    for (const text of ["sim A7K2", "/sim A7K2", "nao A7K2", "não A7K2", "/nao A7K2", "/não A7K2"]) {
      expect(await handle(text), text).toBe(true);
    }

    // The slash form of a known command goes with its canonical verb; the rest is passed as typed and the service parses it.
    expect(asked).toEqual(["sim A7K2", "yes A7K2", "nao A7K2", "não A7K2", "no A7K2", "/não A7K2"]);
  });

  it("given every approval outcome, when replied, then each has a distinct message", async () => {
    const outcomes = ["approved", "denied", "expired", "unknown_code", "already_used", "wrong_run"] as const;
    const seen = new Set<string>();

    for (const outcome of outcomes) {
      const { handle, replies } = fixture({ matched: true, outcome });
      await handle("no A7K2");
      seen.add(replies[0] ?? "");
    }

    expect(seen.size).toBe(outcomes.length);
  });

  it("given an explicit /no with nothing pending, when handled, then it still answers instead of becoming a request", async () => {
    const { handle, replies } = fixture({ matched: false });

    expect(await handle("/no ZZZZ")).toBe(true);
    expect(replies).toEqual(["I have no request waiting with that code."]);
  });

  it("given a bare yes with no match, when handled, then it is not consumed (it is a normal answer to the assistant)", async () => {
    const { handle, replies } = fixture({ matched: false });

    expect(await handle("yes")).toBe(false);
    expect(await handle("yes, you can send it")).toBe(false);
    expect(replies).toEqual([]);
  });

  it("given a resume that the human gate refuses, when handled, then the owner is told why", async () => {
    const replies: string[] = [];
    const router = new CommandRouter();
    const failing: CommandActions = {
      pause: () => undefined,
      resume: async () => {
        throw new Error("raw internal detail");
      },
      cancel: async () => ({ cancelledRun: false, dropped: 0 }),
      status: () => "",
      retry: async () => "nothing",
      newSession: () => undefined,
    };

    await router.handle(candidate({ text: "/resume" }), {
      reply: async (t) => void replies.push(t),
      actions: failing,
    });

    expect(replies).toEqual(["I did not resume: unexpected error"]);
  });

  it("given a non-text message, when handled, then it is never a command", async () => {
    const { router } = fixture();

    const handled = await router.handle(candidate({ kind: "voice", text: "/pause" }), {
      reply: async () => undefined,
      actions: {} as CommandActions,
    });

    expect(handled).toBe(false);
  });
});
