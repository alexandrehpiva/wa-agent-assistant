import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { humanizeElapsed } from "../../../src/agent/approvals/prompts.js";

const H = 3_600_000;

describe("humanizeElapsed without a configured time zone", () => {
  const savedTz = process.env.TZ;
  beforeEach(() => {
    process.env.TZ = "America/Sao_Paulo";
  });
  afterEach(() => {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  });

  it("Given timeZone null, then 'yesterday' follows the computer's local midnight, not UTC", () => {
    // 02:30 UTC on the 22nd = 23:30 on the 21st in SP; now 15:00 UTC on the 22nd = 12:00 on the 22nd in SP.
    const now = Date.UTC(2026, 10, 22, 15, 0);
    const asked = Date.UTC(2026, 10, 22, 2, 30);
    expect(humanizeElapsed({ askedAtMs: asked, nowMs: now, timeZone: null })).toBe("yesterday");
    expect(humanizeElapsed({ askedAtMs: asked, nowMs: now })).toBe("yesterday");
  });

  it("Given timeZone null and 7 h earlier on the same local day, then hours, not yesterday", () => {
    // 12:00 in SP now; 05:00 in SP on the same day = 08:00 UTC.
    const now = Date.UTC(2026, 10, 22, 15, 0);
    expect(humanizeElapsed({ askedAtMs: now - 7 * H, nowMs: now, timeZone: null })).toBe("about 7 hours ago");
  });
});
