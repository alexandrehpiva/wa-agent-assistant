import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { displayTimeZone, isoLocal } from "../../src/core/text.js";

const SP = "America/Sao_Paulo";
/** 2026-11-20 11:59 UTC = 08:59 in São Paulo (UTC-3, no daylight saving time). */
const AT = Date.parse("2026-11-20T11:59:00Z");

describe("owner local time", () => {
  const savedTz = process.env.TZ;
  beforeEach(() => {
    process.env.TZ = SP;
  });
  afterEach(() => {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  });

  it("Given a zone from config, when formatting an instant, then it prints that zone's wall clock with the offset", () => {
    expect(isoLocal(AT, SP)).toBe("2026-11-20T08:59:00-03:00");
  });

  it("Given a zone that is not the computer's, then the config zone wins over TZ", () => {
    expect(isoLocal(AT, "Asia/Kolkata")).toBe("2026-11-20T17:29:00+05:30");
  });

  it("Given daylight saving in New York in July, then the summer offset -04:00 is used", () => {
    expect(isoLocal(Date.parse("2026-07-01T12:00:00Z"), "America/New_York")).toBe(
      "2026-07-01T08:00:00-04:00",
    );
  });

  it("Given no zone in config (null), when formatting, then the computer's zone is used", () => {
    expect(isoLocal(AT, null)).toBe("2026-11-20T08:59:00-03:00");
    expect(isoLocal(AT)).toBe("2026-11-20T08:59:00-03:00");
  });

  it("Given no zone in config (null), when resolving the display zone, then the computer's zone is returned", () => {
    expect(displayTimeZone(null)).toBe(SP);
    expect(displayTimeZone(SP)).toBe(SP);
  });
});
