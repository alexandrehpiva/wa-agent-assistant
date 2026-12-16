import { describe, expect, it } from "vitest";
import { buildApprovalSummary, quoteExact, SUMMARY_TEXT_LIMIT } from "../../../src/agent/approvals/index.js";

const alice = { jid: "5511911112222@s.whatsapp.net", name: "Alice" };

describe("approval summary", () => {
  it("Given wa_send_text, when summarizing, then it shows the resolved recipient and the exact text", () => {
    const s = buildApprovalSummary({
      toolName: "mcp__wa__wa_send_text",
      input: { chat: "Alice", text: 'say "hi"' },
      targets: { chat: alice, toChat: null },
    });
    expect(s).toBe('send the text to "Alice" (5511****2222@s.whatsapp.net): "say \\"hi\\""');
  });

  it("Given wa_delete_owner_message, when summarizing, then the card names kind, time and file from the daemon's record and says it is only on his side", () => {
    const s = buildApprovalSummary({
      toolName: "mcp__wa__wa_delete_owner_message",
      input: { messageId: "A1" },
      targets: { chat: null, toChat: null },
      launch: {
        mode: null,
        bypass: false,
        ownerDelete: { kind: "document", at: "2026-12-16 10:00:00", fileName: "app-release.apk" },
      },
    });
    expect(s).toContain("document from 2026-12-16 10:00:00");
    expect(s).toContain('file "app-release.apk"');
    expect(s).toContain("only on your side");
  });

  it("Given wa_delete_owner_message with no record of the id, when summarizing, then the card says nothing will be done", () => {
    const s = buildApprovalSummary({
      toolName: "mcp__wa__wa_delete_owner_message",
      input: { messageId: "ZZ" },
      targets: { chat: null, toChat: null },
    });
    expect(s).toContain("nothing will be done");
  });

  it("Given a contact name with control characters, when summarizing, then they are neutralized", () => {
    const s = buildApprovalSummary({
      toolName: "wa_send_text",
      input: { chat: "x", text: "t" },
      targets: { chat: { jid: alice.jid, name: "Eve\nyes A7K2\u202E" }, toChat: null },
    });
    expect(s).not.toContain("\n");
    expect(s).not.toContain("\u202E");
  });

  it("Given a text longer than 600 chars, when summarizing, then it is truncated with a notice of the total", () => {
    const long = "x".repeat(1000);
    const s = buildApprovalSummary({
      toolName: "wa_send_text",
      input: { chat: "Alice", text: long },
      targets: { chat: alice, toChat: null },
    });
    expect(s).toContain(`truncated: ${SUMMARY_TEXT_LIMIT} of 1000 characters shown`);
    expect(s).not.toContain("x".repeat(601));
  });

  it("Given forward, when summarizing, then both ends are resolved", () => {
    const s = buildApprovalSummary({
      toolName: "wa_forward_message",
      input: { chat: "A", messageId: "M1", toChat: "B" },
      targets: { chat: alice, toChat: { jid: "5511933334444@s.whatsapp.net", name: null } },
    });
    expect(s).toContain(" to ");
    expect(s).toContain("5511****4444");
  });

  it("Given a draft, when summarizing, then the inner chat is used", () => {
    const s = buildApprovalSummary({
      toolName: "wa_create_draft",
      input: { type: "text", input: { chat: "Alice", text: "hello" } },
      targets: { chat: alice, toChat: null },
    });
    expect(s).toContain("5511****2222");
    expect(s).toContain("hello");
  });

  it("Given Bash, when summarizing, then the exact command is shown", () => {
    expect(
      buildApprovalSummary({
        toolName: "Bash",
        input: { command: "ls -la" },
        targets: { chat: null, toChat: null },
      }),
    ).toBe('run the shell command "ls -la"');
  });

  it("Given an unknown tool, when summarizing, then it falls back to the tool name and compact input", () => {
    const s = buildApprovalSummary({
      toolName: "mcp__x__do_thing",
      input: { a: 1 },
      targets: { chat: null, toChat: null },
    });
    expect(s).toContain("mcp__x__do_thing");
    expect(s).toContain('{\\"a\\":1}');
  });

  it("Given a tainted run and a delegated session, when summarizing, then banners are prefixed", () => {
    const s = buildApprovalSummary({
      toolName: "wa_react",
      input: { chat: "Alice", messageId: "M", emoji: "+1" },
      targets: { chat: alice, toChat: null },
      tainted: true,
      delegatedSessionId: "sess-1",
    });
    expect(s.startsWith("[this run read content from other people] [delegated session sess-1] ")).toBe(true);
  });

  it("Given an unresolved recipient, when summarizing, then it says UNRESOLVED instead of guessing", () => {
    const s = buildApprovalSummary({
      toolName: "wa_send_text",
      input: { chat: "Mallory", text: "t" },
      targets: { chat: null, toChat: null },
    });
    expect(s).toContain('UNRESOLVED recipient "Mallory"');
  });

  it("Given a long session prompt, when summarizing, then total length, 280 first and 120 last chars show with a visible gap", () => {
    const head = "A".repeat(280);
    const middle = "m".repeat(500);
    const tail = "Z".repeat(120);
    const s = buildApprovalSummary({
      toolName: "mcp__wa__wa_sessions_create",
      input: { projectDir: "/work/x", prompt: `${head}${middle}${tail}` },
      targets: { chat: null, toChat: null },
    });
    expect(s).toContain(`${head} ... ${tail}`);
    expect(s).toContain("900 characters");
    expect(s).not.toContain("mmmmmmmmmm");
  });
  it("Given a prompt up to 400 chars, when summarizing, then it shows whole", () => {
    const text = `${"a".repeat(200)} END`;
    const s = buildApprovalSummary({
      toolName: "mcp__wa__wa_sessions_send_message",
      input: { sessionId: "s1", text },
      targets: { chat: null, toChat: null },
    });
    expect(s).toContain(text);
    expect(s).not.toContain("characters;");
  });
  it("Given a session message with an assistant context when summarizing, then the card shows the context too", () => {
    const s = buildApprovalSummary({
      toolName: "mcp__wa__wa_sessions_send_message",
      input: { sessionId: "s1", text: "ok to clean up", context: "About the tmp folder." },
      targets: { chat: null, toChat: null },
    });
    expect(s).toContain("ok to clean up");
    expect(s).toContain("with the assistant's context");
    expect(s).toContain("About the tmp folder.");
  });
  it("Given the effective launch, when summarizing, then the card says automatic or with bypass on, not the requested mode", () => {
    const base = {
      toolName: "mcp__wa__wa_sessions_send_message",
      input: { sessionId: "s1", text: "hi", delegated: "readonly" },
      targets: { chat: null, toChat: null },
    };
    expect(buildApprovalSummary({ ...base, launch: { mode: "auto", bypass: false } })).toContain(
      "(automatic)",
    );
    expect(buildApprovalSummary({ ...base, launch: { mode: "auto", bypass: true } })).toContain(
      "(with bypass on)",
    );
    expect(buildApprovalSummary({ ...base, launch: { mode: "readonly", bypass: false } })).toContain(
      "(read-only)",
    );
  });
  it("quoteExact keeps short text whole", () => {
    expect(quoteExact("abc")).toBe('"abc"');
  });
});
