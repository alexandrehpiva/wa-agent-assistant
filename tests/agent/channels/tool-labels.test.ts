import { PANEL_TOOLS } from "@wa-agent/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { isVisibleTool, ToolFamily, toolFamilyOf, toolLabelOf } from "../../../src/agent/channels/index.js";
import { setLocale } from "../../../src/i18n/index.js";

describe("readable labels of tool calls", () => {
  afterEach(() => setLocale("en-US"));

  it("Given tools of each family, then each is sorted by its name into the right family", () => {
    const cases: [string, ToolFamily][] = [
      ["mcp__wa__wa_send_text", ToolFamily.SendMessage],
      ["mcp__wa__wa_forward_message", ToolFamily.SendMessage],
      ["mcp__wa__wa_list_chats", ToolFamily.ReadChats],
      ["mcp__wa__wa_search_messages", ToolFamily.ReadChats],
      ["mcp__wa__wa_sessions_send_message", ToolFamily.Sessions],
      ["mcp__wa__wa_memory_add", ToolFamily.Memory],
      ["mcp__wa__wa_topics_update", ToolFamily.Topics],
      ["mcp__wa__wa_watch_propose", ToolFamily.Watches],
      ["mcp__wa__wa_routines_create", ToolFamily.Routines],
      ["mcp__wa__wa_unlock_request", ToolFamily.ProtectedAction],
      ["mcp__wa__wa_speak", ToolFamily.Audio],
      ["mcp__wa__wa_list_owner_messages", ToolFamily.ReadChats],
      ["mcp__wa__wa_delete_owner_message", ToolFamily.ProtectedAction],
      ["mcp__cca__cca_status", ToolFamily.Accounts],
      ["WebSearch", ToolFamily.WebSearch],
      ["Read", ToolFamily.ReadFiles],
      ["Edit", ToolFamily.WriteFiles],
      ["Bash", ToolFamily.Command],
      ["mcp__wa__wa_something_new", ToolFamily.Generic],
      ["mcp__other__strange_tool", ToolFamily.Generic],
    ];

    for (const [name, family] of cases) expect(toolFamilyOf(name), name).toBe(family);
  });

  it("Given every panel tool of the contract, then reads and writes are told apart without a hand-kept list", () => {
    for (const tool of PANEL_TOOLS) {
      const family = toolFamilyOf(`mcp__wa__${tool.mcp}`);
      expect(family, tool.mcp).toBe(tool.kind === "read" ? ToolFamily.PanelRead : ToolFamily.PanelWrite);
    }
  });

  it("Given any tool name, then the label never contains the name or an argument", () => {
    for (const name of ["mcp__wa__wa_send_text", "mcp__other__strange_tool", "Bash"]) {
      const label = toolLabelOf(name);
      expect(label.length).toBeGreaterThan(0);
      expect(label).not.toContain("mcp__");
      expect(label).not.toContain("wa_");
    }
  });

  it("Given the language is Portuguese, then the same family reads in Portuguese", () => {
    const english = toolLabelOf("mcp__wa__wa_send_text");
    setLocale("pt-BR");

    expect(toolLabelOf("mcp__wa__wa_send_text")).not.toBe(english);
  });

  it("Given the permission tool, then it is not a visible step", () => {
    expect(isVisibleTool("mcp__wa-perm__approve")).toBe(false);
    expect(isVisibleTool("mcp__wa__wa_send_text")).toBe(true);
  });
});
