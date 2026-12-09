import { describe, expect, it } from "vitest";
import { openListAlreadyApplied } from "../../src/daemon/open-list-stale.js";

describe("openListAlreadyApplied", () => {
  it("Given the list in force equals the requested one in another order and case, When compared, Then it is already applied", () => {
    expect(openListAlreadyApplied(["AAAA1111-1", "bbbb2222-2"], ["bbbb2222-2", "aaaa1111-1"])).toBe(true);
  });

  it("Given the requested list has a session the list in force lacks, When compared, Then it is not applied", () => {
    expect(openListAlreadyApplied(["aaaa1111-1"], ["aaaa1111-1", "bbbb2222-2"])).toBe(false);
  });

  it("Given the list in force has an extra session, When compared, Then it is not applied", () => {
    expect(openListAlreadyApplied(["aaaa1111-1", "*"], ["aaaa1111-1"])).toBe(false);
  });

  it("Given duplicates and spaces, When compared, Then they are ignored", () => {
    expect(openListAlreadyApplied([" aaaa1111-1 ", "aaaa1111-1"], ["aaaa1111-1"])).toBe(true);
  });
});
