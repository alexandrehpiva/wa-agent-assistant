/** A `SettingsService` with in-memory ports (and the gate's real direction table), for the cases that need a fake clock or a scripted gate. */
import { diffConfigs } from "../../src/agent/human-gate/config-diff.js";
import { defaultPolicyConfig, parseAssistantConfig } from "../../src/policy/index.js";
import {
  type CodeVerdict,
  type CommitRequest,
  type EffectiveSnapshot,
  SettingsService,
} from "../../src/settings/service.js";
import { FakeClock } from "../helpers/fake-clock.js";

export interface ServiceHarness {
  service: SettingsService;
  clock: FakeClock;
  state: { approved: EffectiveSnapshot };
  commits: CommitRequest[];
  codes: string[];
  /** What the gate answers to the next codes (the last one repeats). */
  verdicts: CodeVerdict[];
  gate: { attemptsLeft: number; lockedUntil: number | null };
}

export function serviceHarness(assistant: Record<string, unknown> = {}): ServiceHarness {
  const clock = new FakeClock();
  const state = {
    approved: {
      policy: defaultPolicyConfig("/tmp/state"),
      assistant: parseAssistantConfig(assistant),
    } as EffectiveSnapshot,
  };
  const commits: CommitRequest[] = [];
  const codes: string[] = [];
  const verdicts: CodeVerdict[] = ["approved"];
  const gate = { attemptsLeft: 5, lockedUntil: null as number | null };
  let ids = 0;
  const service = new SettingsService({
    now: () => clock.now(),
    newId: () => `confirmation-${++ids}`,
    approved: () => state.approved,
    looserKeys: (before, after) => {
      const policy = state.approved.policy;
      return new Set(
        diffConfigs({ policy, assistant: before }, { policy, assistant: after }).looser.map(
          (change) => change.path,
        ),
      );
    },
    commit: async (request) => {
      if (request.base !== state.approved) throw new Error("commit on a stale base");
      commits.push(request);
      state.approved = { policy: request.base.policy, assistant: request.next };
    },
    checkCode: async (code) => {
      codes.push(code);
      return verdicts.length > 1 ? (verdicts.shift() as CodeVerdict) : (verdicts[0] as CodeVerdict);
    },
    gateStatus: async () => ({ ...gate }),
    accountUsage: async () => ({ available: false, accounts: [] }),
  });
  return { service, clock, state, commits, codes, verdicts, gate };
}
