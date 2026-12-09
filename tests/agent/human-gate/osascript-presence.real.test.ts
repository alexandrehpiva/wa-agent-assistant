/**
 * MANUAL, opt-in test: shows a real dialog. Only runs with `WA_TEST_REAL_DIALOG=1`
 * (`WA_TEST_REAL_DIALOG=1 pnpm exec vitest run tests/agent/human-gate/osascript-presence.real.test.ts`).
 * Otherwise it is always skipped: the dialog never appears in the default tests.
 */
import { describe, expect, it } from "vitest";
import { OsascriptPresence } from "../../../src/agent/human-gate/osascript-presence.js";

describe.skipIf(process.env.WA_TEST_REAL_DIALOG !== "1")("OsascriptPresence (real dialog)", () => {
  it("given a real GUI session, when confirming, then pressing Approve returns approved", async () => {
    const result = await new OsascriptPresence().confirm({
      title: "wa-agent-assistant test",
      body: 'Manual test.\nQuotes: "x" and \\ backslash and emoji 🤖\nPress Approve.',
      timeoutSec: 30,
    });
    expect(result).toBe("approved");
  }, 60_000);
});
