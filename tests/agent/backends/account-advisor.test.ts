/**
 * The assistant asks the account manager (`cca status --json`) for each account's room instead of measuring usage
 * itself. A missing binary or an unreadable answer yields no advice and never an error. Fictitious data only.
 */
import { describe, expect, it } from "vitest";
import {
  ACCOUNT_ADVICE_CACHE_MS,
  ACCOUNT_ADVICE_MAX_AGE_MS,
  AccountAdvisorWarning,
  advisedAccountOf,
  CcaCliAdvisor,
  parseAccountStatus,
} from "../../../src/agent/backends/account-advisor.js";
import { FakeClock } from "../../helpers/fake-clock.js";

const STATUS = JSON.stringify({
  version: 1,
  generatedAt: "2026-12-09T23:18:32.694Z",
  slot: { activeAccountId: "maitha-b", parkedIds: ["pessoal"] },
  accounts: [
    {
      id: "maitha-b",
      configDir: "/tmp/fake/claude-maitha",
      state: "available",
      usage: {
        measured: true,
        measuredAt: "2026-12-09T23:16:17.893Z",
        fiveHourPercent: 14,
        weeklyPercent: 35,
        blocked: false,
        blockedUntil: null,
        headroomPercent: 65,
      },
    },
    {
      id: "pessoal",
      configDir: "/tmp/fake/claude-3",
      usage: {
        measured: true,
        measuredAt: "2026-12-09T23:16:17.893Z",
        blocked: true,
        blockedUntil: "2026-12-10T02:40:00.000Z",
        headroomPercent: 0,
      },
    },
  ],
});

describe("parseAccountStatus", () => {
  it("Given the status of version 1, when it is parsed, then each account carries its measurement and the slot account is named", () => {
    const advice = parseAccountStatus(STATUS, 1000);

    expect(advice?.activeAccountId).toBe("maitha-b");
    expect(advice?.accounts.map((a) => [a.id, a.blocked, a.measured])).toEqual([
      ["maitha-b", false, true],
      ["pessoal", true, true],
    ]);
    expect(advice?.accounts[1]?.blockedUntil).toBe(Date.parse("2026-12-10T02:40:00.000Z"));
  });

  it("Given a status of another version or not JSON, when it is parsed, then there is no advice", () => {
    expect(parseAccountStatus(JSON.stringify({ version: 2, accounts: [] }), 0)).toBeNull();
    expect(parseAccountStatus("not json", 0)).toBeNull();
  });

  it("Given the advice, when a queue folder is looked up, then the slot folder maps to the active account and a folder maps by path", () => {
    const advice = parseAccountStatus(STATUS, 0);
    if (!advice) throw new Error("no advice");

    expect(advisedAccountOf(advice, null)?.id).toBe("maitha-b");
    expect(advisedAccountOf(advice, "/tmp/fake/claude-3")?.id).toBe("pessoal");
    expect(advisedAccountOf(advice, "/tmp/fake/unknown")).toBeNull();
  });
});

describe("CcaCliAdvisor", () => {
  const make = (
    exec: (cmd: string, args: readonly string[]) => Promise<string>,
    command: string | null = "/bin/cca",
  ) => {
    const clock = new FakeClock();
    const warnings: string[] = [];
    const advisor = new CcaCliAdvisor({
      command: async () => command,
      clock,
      exec: (cmd, args) => exec(cmd, args),
      logger: { warn: (_fields, message) => warnings.push(message) },
    });
    return { advisor, clock, warnings };
  };

  it("Given cca answers, when refreshed, then it is called with status --json and the advice is readable", async () => {
    const calls: string[][] = [];
    const { advisor } = make(async (_cmd, args) => {
      calls.push([...args]);
      return STATUS;
    });

    await advisor.refresh();

    expect(calls).toEqual([["status", "--json"]]);
    expect(advisor.read()?.activeAccountId).toBe("maitha-b");
  });

  it("Given a recent answer, when refreshed again inside the cache time, then cca is not called twice", async () => {
    let calls = 0;
    const { advisor, clock } = make(async () => {
      calls += 1;
      return STATUS;
    });

    await advisor.refresh();
    clock.advance(ACCOUNT_ADVICE_CACHE_MS - 1);
    await advisor.refresh();
    clock.advance(2);
    await advisor.refresh();

    expect(calls).toBe(2);
  });

  it("Given advice older than the trust limit, when read, then there is none", async () => {
    const { advisor, clock } = make(async () => STATUS);
    await advisor.refresh();

    clock.advance(ACCOUNT_ADVICE_MAX_AGE_MS + 1);

    expect(advisor.read()).toBeNull();
  });

  it("Given cca is not installed, when refreshed, then there is no advice and no warning", async () => {
    const { advisor, warnings } = make(async () => STATUS, null);

    await advisor.refresh();

    expect(advisor.read()).toBeNull();
    expect(warnings).toEqual([]);
  });

  it("Given cca fails or answers garbage, when refreshed twice, then there is no advice and one fixed warning with no output in it", async () => {
    const { advisor, warnings, clock } = make(async () => {
      throw new Error("spawn secret-path ENOENT");
    });

    await advisor.refresh();
    clock.advance(ACCOUNT_ADVICE_CACHE_MS + 1);
    await advisor.refresh();

    expect(advisor.read()).toBeNull();
    expect(warnings).toEqual([AccountAdvisorWarning.Unreadable]);
  });

  it("Given cca failed a moment ago, when refreshed again inside the cache time, then it is not spawned again", async () => {
    let calls = 0;
    const { advisor, clock } = make(async () => {
      calls += 1;
      throw new Error("boom");
    });

    await advisor.refresh();
    clock.advance(ACCOUNT_ADVICE_CACHE_MS - 1);
    await advisor.refresh();
    clock.advance(2);
    await advisor.refresh();

    expect(calls).toBe(2);
  });

  it("Given two refreshes at once, when cca is slow, then it runs once", async () => {
    let calls = 0;
    const { advisor } = make(async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 10));
      return STATUS;
    });

    await Promise.all([advisor.refresh(), advisor.refresh()]);

    expect(calls).toBe(1);
  });
});
