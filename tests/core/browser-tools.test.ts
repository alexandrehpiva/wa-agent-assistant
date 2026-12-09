import { describe, expect, it } from "vitest";
import {
  BROWSER_ALLOWED_TOOL_NAMES,
  BROWSER_ALLOWED_TOOLS,
  BROWSER_BLOCKED_ORIGINS,
  BROWSER_DENIED_TOOL_NAMES,
  BROWSER_DENIED_TOOLS,
  BROWSER_SYSTEM_PROMPT,
  PLAYWRIGHT_MCP_PACKAGE,
} from "../../src/core/browser-tools.js";

/** The 25 tools that @playwright/mcp 0.0.85 offers without `--caps` (measured with tools/list). */
const TOOLS_OF_0_0_85 = [
  "browser_close",
  "browser_resize",
  "browser_console_messages",
  "browser_handle_dialog",
  "browser_emulate_media",
  "browser_evaluate",
  "browser_file_upload",
  "browser_drop",
  "browser_find",
  "browser_fill_form",
  "browser_press_key",
  "browser_type",
  "browser_navigate",
  "browser_navigate_back",
  "browser_network_requests",
  "browser_network_request",
  "browser_run_code_unsafe",
  "browser_take_screenshot",
  "browser_snapshot",
  "browser_click",
  "browser_drag",
  "browser_hover",
  "browser_select_option",
  "browser_tabs",
  "browser_wait_for",
];

describe("browser tool lists", () => {
  it("given the pinned package, when reading its name, then the version is fixed", () => {
    expect(PLAYWRIGHT_MCP_PACKAGE).toBe("@playwright/mcp@0.0.85");
  });

  it("given the 25 tools of 0.0.85, when joining allowed and denied, then every tool is classified exactly once", () => {
    const both = [...BROWSER_ALLOWED_TOOL_NAMES, ...BROWSER_DENIED_TOOL_NAMES];
    expect([...both].sort()).toEqual([...TOOLS_OF_0_0_85].sort());
    expect(new Set(both).size).toBe(both.length);
  });

  it("given the owner's dangerous list, when checking the allowed set, then none of them is allowed", () => {
    for (const bad of ["evaluate", "run_code_unsafe", "file_upload", "fill_form"]) {
      expect(BROWSER_ALLOWED_TOOLS).not.toContain(`mcp__playwright__browser_${bad}`);
      expect(BROWSER_DENIED_TOOLS).toContain(`mcp__playwright__browser_${bad}`);
    }
  });

  it("given the qualified names, when reading them, then they use the fixed server name", () => {
    expect(BROWSER_ALLOWED_TOOLS).toContain("mcp__playwright__browser_navigate");
    expect(BROWSER_ALLOWED_TOOLS).toContain("mcp__playwright__browser_take_screenshot");
  });

  it("given the blocked origins, when listing them, then loopback, private, link-local and metadata are covered on both schemes", () => {
    for (const scheme of ["http", "https"])
      for (const host of [
        "localhost:*",
        "127.*",
        "[::1]:*",
        "10.*",
        "172.16.*",
        "172.31.*",
        "192.168.*",
        "169.254.*",
        "*.local",
        "metadata.google.internal",
      ])
        expect(BROWSER_BLOCKED_ORIGINS).toContain(`${scheme}://${host}`);
    expect(BROWSER_BLOCKED_ORIGINS).not.toContain("http://172.15.*");
    expect(BROWSER_BLOCKED_ORIGINS.every((o) => !o.includes(";"))).toBe(true);
  });

  it("given the system prompt, when reading it, then it carries the 403 and 429 trigger and the conduct rules and the owner's voice rules", () => {
    for (const piece of [
      "403",
      "429",
      "slowly",
      "one navigation at a time",
      "without logging in",
      "site terms",
    ])
      expect(BROWSER_SYSTEM_PROMPT).toContain(piece);
    expect(BROWSER_SYSTEM_PROMPT).not.toMatch(/[«»—–]/);
    expect(BROWSER_SYSTEM_PROMPT).not.toMatch(/\p{Extended_Pictographic}/u);
  });
});
