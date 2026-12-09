import { describe, expect, it } from "vitest";
import { StreamParser } from "../../src/agent/runner/stream-parser.js";
import type { ClaudeEvent } from "../../src/core/agent-ports.js";
import { addArgs } from "../../src/group-assistant/amesh-port.js";
import { forbiddenContextRoots, isForbiddenContextPath } from "../../src/group-assistant/context-files.js";
import {
  checkReply,
  findUngrounded,
  MAX_MARKED_ISSUES,
  UNGROUNDED_REPLY,
} from "../../src/group-assistant/reply-check.js";
import { baseRoutine } from "./helpers.js";

describe("reply check", () => {
  it("given a price present in the files, when the reply repeats it, then nothing is flagged", () => {
    expect(findUngrounded({ text: "Aluguel de R$ 4.500", corpus: "teto R$ 4.500", research: "" })).toEqual(
      [],
    );
  });

  it("given a number nowhere in the base, when checked, then it is marked to confirm", () => {
    const out = checkReply({ text: "It costs 12345 per month", corpus: "", research: "" });
    expect(out.text).toContain("[confirm]");
  });

  it("given a link from the research, when checked, then it passes", () => {
    expect(findUngrounded({ text: "see https://a.com/x", corpus: "", research: "https://a.com/x" })).toEqual(
      [],
    );
  });

  it("given too many unfounded facts, when checked, then the whole reply is replaced", () => {
    const text = Array.from({ length: MAX_MARKED_ISSUES + 1 }, (_, i) => `https://x${i}.com/a`).join(" ");
    const out = checkReply({ text, corpus: "", research: "" });
    expect(out.replaced).toBe(true);
    expect(out.text).toBe(UNGROUNDED_REPLY);
  });
});

describe("context files", () => {
  const roots = forbiddenContextRoots("/home/o", "/home/o/.wa-agent");
  it.each([
    "/home/o/.ssh/id_rsa",
    "/home/o/.wa-agent/config.json",
    "/x/.env",
    "/x/.env.local",
    "/home/o/.aws/credentials",
  ])("given the sensitive path %s, when checked, then it is forbidden", (path) =>
    expect(isForbiddenContextPath(path, roots)).toBe(true),
  );
  it("given a vault note, when checked, then it is allowed", () => {
    expect(isForbiddenContextPath("/home/o/Documents/Vault/Criteria.md", roots)).toBe(false);
  });
});

describe("amesh arguments", () => {
  it("given a routine, when building add, then no shell is involved and flags mirror the template", () => {
    const r = baseRoutine();
    const args = addArgs({
      name: "group-search-1800-x",
      cron: "0 18 * * *",
      enabled: false,
      overlap: r.overlap ?? null,
      catchUp: true,
      task: r.task,
    });
    expect(args.slice(0, 5)).toEqual(["routine", "add", "group-search-1800-x", "--cron", "0 18 * * *"]);
    expect(args).toContain("--disabled");
    expect(args).toContain("--catch-up");
    expect(args[args.indexOf("--shell") + 1]).toBe(r.task.command ?? undefined);
  });
});

describe("event stream", () => {
  it("given a WebSearch result, when parsed, then its content is carried; other tools carry none", () => {
    const events: ClaudeEvent[] = [];
    const parser = new StreamParser((e) => events.push(e));
    const line = (m: object) => `${JSON.stringify(m)}\n`;
    parser.feed(
      line({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "a", name: "WebSearch", input: {} }],
        },
      }) +
        line({
          type: "user",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "a", content: "found https://z.com/1" }],
          },
        }) +
        line({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "tool_use", id: "b", name: "Other", input: {} }] },
        }) +
        line({
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: "secret" }] },
        }),
    );
    parser.end();
    const results = events.filter((e) => e.type === "tool_result") as { content?: string }[];
    expect(results[0]?.content).toContain("https://z.com/1");
    expect(results[1]?.content).toBeUndefined();
  });
});
