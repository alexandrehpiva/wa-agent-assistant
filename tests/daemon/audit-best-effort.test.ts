import { describe, expect, it } from "vitest";
import { appendAuditBestEffort } from "../../src/daemon/assistant-parts.js";

const ENTRY = {
  at: 1,
  action: "unlock_granted",
  chatJid: null,
  actor: "daemon" as const,
  outcome: "ok" as const,
  detail: "secret-that-must-not-reach-the-log",
};

describe("best-effort audit", () => {
  it("Given the audit write works, When appending, Then the row is stored and nothing is logged", () => {
    const rows: unknown[] = [];
    const warns: object[] = [];

    appendAuditBestEffort(
      { appendAudit: (entry) => rows.push(entry) as unknown as number },
      { warn: (o: string | object) => void warns.push(o as object) },
      ENTRY,
    );

    expect(rows).toHaveLength(1);
    expect(warns).toHaveLength(0);
  });

  it("Given the audit write throws, When appending, Then the caller is not broken and a warning names the action and error class without the row content", () => {
    const warns: Record<string, unknown>[] = [];

    expect(() =>
      appendAuditBestEffort(
        {
          appendAudit: () => {
            throw new TypeError("disk full: secret-that-must-not-reach-the-log");
          },
        },
        { warn: (o: string | object) => void warns.push(o as Record<string, unknown>) },
        ENTRY,
      ),
    ).not.toThrow();

    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({
      event: "audit_write_failed",
      action: "unlock_granted",
      errorClass: "TypeError",
    });
    expect(JSON.stringify(warns[0])).not.toContain("secret-that-must-not-reach-the-log");
  });
});
