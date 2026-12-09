import { buildDelegatedProfile } from "../../src/agent/runner/launch-profile.js";
import type { ClaudeRunner, ClaudeRunRequest, ClaudeRunResult } from "../../src/core/agent-ports.js";
import type { DelegatedProfileInput } from "../../src/sessions/delegation.js";
import { createSessionsService, type SessionsDeps } from "../../src/sessions/service.js";
import { FakeClock } from "../helpers/fake-clock.js";
import type { FakeSessionsDir } from "../helpers/fake-sessions-dir.js";

/** Executor falso: registra os pedidos e devolve o resultado programado (nunca chama o `claude`). */
export class RecordingRunner implements ClaudeRunner {
  readonly requests: ClaudeRunRequest[] = [];
  result: ClaudeRunResult = {
    ok: true,
    text: "synthetic reply",
    sessionId: "00000000-0000-4000-8000-000000000000",
    numTurns: 1,
    costUsdDelta: 0.01,
    costUsdTotal: 0.01,
    permissionDenials: [],
  };
  delay: Promise<void> | null = null;

  async run(req: ClaudeRunRequest): Promise<ClaudeRunResult> {
    this.requests.push(req);
    if (this.delay) await this.delay;
    return { ...this.result, sessionId: this.result.sessionId };
  }
}

export const SESSIONS_CONFIG = {
  roots: [] as string[],
  denyPatterns: ["**/.ssh/**", "**/secrets/**"],
  activeWindowSec: 300,
  delegatedMode: "auto" as const,
  mcpAccess: false,
  maxTurnsPerRun: 250,
  stuckNoticeMin: 20,
  whenLive: "warn" as const,
};

/** Same wiring as the daemon: the shared delegated profile, with `-n <name>` when there is a name. */
export function testBuildProfile(input: DelegatedProfileInput) {
  const profile = buildDelegatedProfile({
    home: "/home/test",
    stateDir: "/home/test/.wa-agent",
    parentEnv: input.env as NodeJS.ProcessEnv,
    model: "sonnet",
    sessionCwd: input.cwd,
    mode: input.mode,
  });
  return input.name ? { ...profile, argv: [...profile.argv, "-n", input.name] } : profile;
}

export function makeService(fake: FakeSessionsDir, over: Partial<SessionsDeps> = {}) {
  const clock = new FakeClock();
  const runner = new RecordingRunner();
  const service = createSessionsService({
    claudeDir: fake.claudeDir,
    config: { ...SESSIONS_CONFIG },
    runner,
    clock,
    lockDir: fake.lockDir,
    env: {
      HOME: "/home/test",
      PATH: "/usr/bin",
      LANG: "C",
      TMPDIR: "/tmp",
      ANTHROPIC_API_KEY: "must-not-pass",
      AWS_SECRET: "x",
    },
    minRefreshIntervalMs: 0,
    buildProfile: testBuildProfile,
    ...over,
  });
  return { service, clock, runner };
}
