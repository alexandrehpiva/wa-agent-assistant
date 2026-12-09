import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonClient } from "../../src/client/daemon-client.js";
import { type DaemonHandle, startDaemon } from "../../src/daemon/main.js";
import { createMcpServer } from "../../src/mcp/server.js";
import { noopLogger } from "../../src/service/ports.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { FakeDriver } from "../helpers/fake-driver.js";
import { McpTestClient } from "../helpers/mcp-test-client.js";
import { approvingPresence } from "../helpers/presence.js";

let home: string;
let daemon: DaemonHandle | undefined;
let mcp: McpTestClient | undefined;

afterEach(async () => {
  await mcp?.close();
  await daemon?.stop();
  mcp = undefined;
  daemon = undefined;
  if (home) rmSync(home, { recursive: true, force: true });
});

describe("MCP actor end to end", () => {
  it("given wa-mcp over a real daemon, when an agent calls wa_logout, then it is denied, the driver is untouched and the audit says mcp", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-e2e-"));
    const driver = new FakeDriver();
    daemon = await startDaemon({
      homeDir: home,
      driver,
      store: new SqliteStore(":memory:"),
      logger: noopLogger,
      humanPresence: approvingPresence(),
      macDialog: true,
    });
    const client = new DaemonClient({ homeDir: home, actor: "mcp" });
    mcp = await McpTestClient.connect(createMcpServer(client));

    const result = await mcp.callTool("wa_logout", {});

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.structuredContent)).toContain("POLICY_DENIED");
    expect(JSON.stringify(result.structuredContent)).toContain("wa logout");
    expect(driver.callsTo("logout")).toHaveLength(0);
    const audit = await new DaemonClient({ homeDir: home, actor: "cli" }).listAudit({ limit: 1 });
    expect(audit[0]).toMatchObject({ action: "logout", actor: "mcp", outcome: "denied" });
  });

  it("given wa-mcp over a real daemon, when an agent sets or removes an alias, then both are denied, nothing is stored and listing still works", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-e2e-"));
    const store = new SqliteStore(":memory:");
    store.upsertChats([{ jid: "5511999990001@s.whatsapp.net", kind: "user", name: "Alice" }]);
    daemon = await startDaemon({
      homeDir: home,
      driver: new FakeDriver(),
      store,
      logger: noopLogger,
      humanPresence: approvingPresence(),
      macDialog: true,
    });
    const client = new DaemonClient({ homeDir: home, actor: "mcp" });
    mcp = await McpTestClient.connect(createMcpServer(client));

    const set = await mcp.callTool("wa_set_alias", { alias: "Bob", chat: "Alice" });
    const remove = await mcp.callTool("wa_remove_alias", { alias: "Bob" });
    const listed = await mcp.callTool("wa_list_aliases", {});

    expect(set.isError).toBe(true);
    expect(JSON.stringify(set.structuredContent)).toContain("POLICY_DENIED");
    expect(JSON.stringify(set.structuredContent)).toContain("wa alias set");
    expect(remove.isError).toBe(true);
    expect(JSON.stringify(remove.structuredContent)).toContain("wa alias rm");
    expect(listed.isError).toBeFalsy();
    expect(listed.structuredContent).toEqual({ items: [] });
    expect(store.listAliases()).toEqual([]);
    const owner = new DaemonClient({ homeDir: home, actor: "cli" });
    await owner.setAlias({ alias: "Bob", chat: "Alice" });
    const after = await mcp.callTool("wa_list_aliases", {});
    expect(after.structuredContent).toMatchObject({
      items: [{ alias: "Bob", jid: "5511999990001@s.whatsapp.net" }],
    });
    const audit = await owner.listAudit({ limit: 5 });
    expect(audit.map((a) => `${a.action}:${a.actor}:${a.outcome}`)).toEqual(
      expect.arrayContaining(["setAlias:mcp:denied", "removeAlias:mcp:denied", "setAlias:cli:ok"]),
    );
  });
});
