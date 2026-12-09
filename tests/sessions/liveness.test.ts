import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createLivenessDetector,
  createRegistryLivenessSignals,
  type LivenessSignals,
  parseProcStart,
  type RegistryVerdict,
  readTailEntryTypes,
} from "../../src/sessions/liveness.js";

const NOW = 1_800_000_000_000;
const WINDOW = 300_000;
const target = {
  sessionId: "33333333-3333-4333-8333-333333333333",
  path: "/synthetic/x.jsonl",
  cwds: ["/work/alpha"],
};

function detectorWith(signals: Partial<LivenessSignals> & Pick<LivenessSignals, "registry">) {
  return createLivenessDetector({
    signals: { activity: async () => null, ...signals },
    now: () => NOW,
    activeWindowMs: WINDOW,
  });
}

describe("liveness detector (synthetic signals)", () => {
  const cases: {
    name: string;
    registry: RegistryVerdict;
    ageMs: number | null;
    expected: "live" | "unknown" | "not_live";
  }[] = [
    { name: "a registry holder, old file", registry: "holder", ageMs: 3_600_000, expected: "live" },
    { name: "a recent write only", registry: "none", ageMs: 10_000, expected: "live" },
    { name: "no holder, no recent write", registry: "none", ageMs: 3_600_000, expected: "not_live" },
    { name: "no holder and no file stat", registry: "none", ageMs: null, expected: "not_live" },
    {
      name: "another interactive client in the same cwd",
      registry: "same_cwd_other_session",
      ageMs: 3_600_000,
      expected: "unknown",
    },
    { name: "an unavailable registry", registry: "unavailable", ageMs: 3_600_000, expected: "unknown" },
    {
      name: "an unavailable registry and a recent write",
      registry: "unavailable",
      ageMs: 5,
      expected: "live",
    },
  ];
  for (const c of cases) {
    it(`Given ${c.name} when checking then the state is ${c.expected}`, async () => {
      const detector = detectorWith({
        registry: async () => c.registry,
        activity: async () => (c.ageMs === null ? null : { mtimeMs: NOW - c.ageMs, sizeBytes: 10 }),
      });
      expect((await detector.check(target)).state).toBe(c.expected);
    });
  }

  it("Given signals that throw when checking then the detector never throws and says unknown", async () => {
    const detector = detectorWith({
      registry: async () => {
        throw new Error("x");
      },
      activity: async () => {
        throw new Error("z");
      },
    });
    expect(await detector.check(target)).toEqual({ state: "unknown", reasons: ["registry_unavailable"] });
  });

  it("Given a holder then the reasons name only enumerators", async () => {
    const detector = detectorWith({ registry: async () => "holder" });
    expect((await detector.check(target)).reasons).toEqual(["registry_holder"]);
  });
});

describe("registry signals (synthetic registry directory)", () => {
  let dir: string;
  let sessionsDir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "wa-liveness-"));
    sessionsDir = path.join(dir, "sessions");
    await mkdir(sessionsDir);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const put = (pid: number, body: object) =>
    writeFile(path.join(sessionsDir, `${pid}.json`), JSON.stringify({ pid, ...body }));
  const START = Date.UTC(2026, 10, 22, 8, 0, 0);
  const startText = "2026-11-22T08:00:00Z";

  function signals(over: Partial<Parameters<typeof createRegistryLivenessSignals>[0]> = {}) {
    return createRegistryLivenessSignals({
      sessionsDir,
      pidAlive: (pid) => pid !== 9999,
      processStartMs: async () => START,
      selfPid: 1,
      ...over,
    });
  }

  it("Given a live entry with the target session id and a matching procStart then holder", async () => {
    await put(100, {
      sessionId: target.sessionId,
      status: "idle",
      entrypoint: "claude-vscode",
      cwd: "/work/alpha",
      procStart: startText,
    });
    expect(await signals().registry(target)).toBe("holder");
  });

  it("Given pid reuse (procStart differs from the real process start) then the entry is ignored", async () => {
    await put(100, {
      sessionId: target.sessionId,
      entrypoint: "cli",
      cwd: "/work/alpha",
      procStart: startText,
    });
    const reused = signals({ processStartMs: async () => START + 3_600_000 });
    expect(await reused.registry(target)).toBe("none");
  });

  it("Given a stale entry whose pid is dead then none", async () => {
    await put(9999, {
      sessionId: target.sessionId,
      entrypoint: "cli",
      cwd: "/work/alpha",
      procStart: startText,
    });
    expect(await signals().registry(target)).toBe("none");
  });

  it("Given an entry that is a child of the daemon when checking then it is not the owner's client", async () => {
    await put(555, {
      sessionId: target.sessionId,
      entrypoint: "sdk-cli",
      cwd: "/work/alpha",
      procStart: startText,
    });
    expect(await signals({ excludePids: () => [555] }).registry(target)).toBe("none");
    expect(await signals({ selfPid: 555 }).registry(target)).toBe("none");
  });

  it("Given an interactive client with the same cwd and another session id then same_cwd_other_session", async () => {
    await put(200, {
      sessionId: "99999999-9999-4999-8999-999999999999",
      status: "idle",
      entrypoint: "claude-desktop",
      cwd: "/work/alpha/",
      procStart: startText,
    });
    expect(await signals().registry(target)).toBe("same_cwd_other_session");
  });

  it("Given a non-interactive client or another cwd then none", async () => {
    await put(201, { sessionId: "a", entrypoint: "sdk-cli", cwd: "/work/alpha", procStart: startText });
    await put(202, { sessionId: "b", entrypoint: "claude-vscode", cwd: "/work/other", procStart: startText });
    expect(await signals().registry(target)).toBe("none");
  });

  it("Given a missing registry directory then unavailable", async () => {
    expect(await signals({ sessionsDir: path.join(dir, "absent") }).registry(target)).toBe("unavailable");
  });

  it("Given files that are not in the expected format then unavailable; an empty directory is none", async () => {
    await writeFile(path.join(sessionsDir, "1.json"), "not json");
    await writeFile(path.join(sessionsDir, "2.json"), JSON.stringify({ other: true }));
    expect(await signals().registry(target)).toBe("unavailable");
    const empty = path.join(dir, "empty");
    await mkdir(empty);
    expect(await signals({ sessionsDir: empty }).registry(target)).toBe("none");
  });

  it("Given an unparseable procStart on a live pid then the entry still counts (a false live is safe)", async () => {
    await put(100, { sessionId: target.sessionId, entrypoint: "cli", cwd: "/work/alpha", procStart: "???" });
    expect(await signals().registry(target)).toBe("holder");
  });

  it("Given procStart texts when parsing then a UTC text without a zone is read as UTC", () => {
    expect(parseProcStart("Sun Nov 22 08:00:00 2026")).toBe(START);
    expect(parseProcStart(startText)).toBe(START);
    expect(parseProcStart("")).toBeNull();
    expect(parseProcStart(undefined)).toBeNull();
  });
});

describe("transcript tail", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "wa-liveness-tail-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("Given a transcript tail when reading types then only type names come back, with partial lines ignored", async () => {
    const file = path.join(dir, "a.jsonl");
    const line = (o: object) => `${JSON.stringify(o)}\n`;
    await writeFile(
      file,
      line({ type: "user", message: { content: "CANARY-LIVENESS-TEXT" } }) +
        line({ type: "session-owner", owner: "x" }) +
        '{"type":"assistant","message":{"con',
    );
    const types = await readTailEntryTypes(file);
    expect(types).toEqual(["user", "session-owner"]);
    expect(JSON.stringify(types)).not.toContain("CANARY");
    await appendFile(file, "\n");
  });
});
