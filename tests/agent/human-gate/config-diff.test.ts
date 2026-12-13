import { describe, expect, it } from "vitest";
import {
  diffConfigs,
  type EffectiveConfig,
  KEY_CLASSIFICATION,
  leafPaths,
} from "../../../src/agent/human-gate/config-diff.js";
import { defaultAssistantConfig, parseAssistantConfig } from "../../../src/policy/assistant-config-schema.js";
import { defaultPolicyConfig } from "../../../src/policy/config-schema.js";

function base(): EffectiveConfig {
  return { policy: defaultPolicyConfig("/state", "darwin"), assistant: defaultAssistantConfig() };
}

function change(mutate: (c: EffectiveConfig) => void): EffectiveConfig {
  const c = structuredClone(base());
  mutate(c);
  return c;
}

function directions(after: EffectiveConfig, before = base()): Record<string, string> {
  return Object.fromEntries(diffConfigs(before, after).changes.map((c) => [c.path, c.direction]));
}

describe("config-diff exhaustiveness", () => {
  const leaves = [
    ...leafPaths(defaultPolicyConfig("/state", "darwin"), "policy"),
    ...leafPaths(defaultAssistantConfig(), "assistant"),
  ];

  it("given every key of the policy and assistant schemas, when classifying, then each has a classification", () => {
    const missing = leaves.filter((path) => !(path in KEY_CLASSIFICATION));
    expect(missing).toEqual([]);
  });

  it("given the classification table, when comparing with the schemas, then it has no stale keys", () => {
    const stale = Object.keys(KEY_CLASSIFICATION).filter((path) => !leaves.includes(path));
    expect(stale).toEqual([]);
  });
});

describe("config-diff direction", () => {
  it("given identical configs, when diffing, then nothing changes and no gate is needed", () => {
    const diff = diffConfigs(base(), base());
    expect(diff.changes).toEqual([]);
    expect(diff.requiresGate).toBe(false);
  });

  it("given the mode raised, when diffing, then it is looser", () => {
    expect(directions(change((c) => (c.policy.mode = "send")))).toEqual({ "policy.mode": "looser" });
  });

  it("given the mode lowered, when diffing, then it is tighter and needs no gate", () => {
    const high = change((c) => (c.policy.mode = "send"));
    const diff = diffConfigs(high, base());
    expect(diff.tighter.map((x) => x.path)).toEqual(["policy.mode"]);
    expect(diff.requiresGate).toBe(false);
  });

  it("given dryRun turned off, allowGroups on and humanGate off, when diffing, then all are looser", () => {
    const before = change((c) => (c.policy.dryRun = true));
    const after = change((c) => {
      c.policy.dryRun = false;
      c.policy.allowGroups = true;
      c.policy.humanGate = "off";
      c.policy.agentMayConfirmDrafts = true;
    });
    expect(directions(after, before)).toEqual({
      "policy.agentMayConfirmDrafts": "looser",
      "policy.allowGroups": "looser",
      "policy.dryRun": "looser",
      "policy.humanGate": "looser",
    });
  });

  it("Given the group send confirmation turned off, when diffing, then it is looser (gate); turned back on is tighter", () => {
    const off = change((c) => (c.policy.groupSendConfirmation = "off"));
    expect(base().policy.groupSendConfirmation).toBe("always");
    expect(directions(off)).toEqual({ "policy.groupSendConfirmation": "looser" });
    expect(diffConfigs(base(), off).requiresGate).toBe(true);
    expect(directions(base(), off)).toEqual({ "policy.groupSendConfirmation": "tighter" });
  });

  it("Given allowGroups turned on with the default confirmation, when diffing, then only allowGroups is looser and needs the gate", () => {
    const on = change((c) => (c.policy.allowGroups = true));
    expect(directions(on)).toEqual({ "policy.allowGroups": "looser" });
    expect(diffConfigs(base(), on).requiresGate).toBe(true);
  });

  it("given a recipient added or removed, when diffing, then added is looser and removed is tighter", () => {
    const withOne = change((c) => (c.policy.allowedRecipients = ["5511999990000@s.whatsapp.net"]));
    expect(directions(withOne)).toEqual({ "policy.allowedRecipients": "looser" });
    expect(directions(base(), withOne)).toEqual({ "policy.allowedRecipients": "tighter" });
  });

  it("given the same phone written differently, when diffing, then there is no change", () => {
    const a = change((c) => (c.policy.allowedRecipients = ["+55 11 99999-0000"]));
    const b = change((c) => (c.policy.allowedRecipients = ["5511999990000"]));
    expect(diffConfigs(a, b).changes).toEqual([]);
  });

  it("given media roots, when one is widened to a parent or a sibling, then it is looser; a subfolder is tighter", () => {
    const narrow = change((c) => (c.policy.mediaRoots = ["/state/outbox"]));
    expect(
      directions(
        change((c) => (c.policy.mediaRoots = ["/state"])),
        narrow,
      ),
    ).toEqual({
      "policy.mediaRoots": "looser",
    });
    expect(
      directions(
        change((c) => (c.policy.mediaRoots = ["/state/outbox", "/etc"])),
        narrow,
      ),
    ).toEqual({
      "policy.mediaRoots": "looser",
    });
    expect(
      directions(
        change((c) => (c.policy.mediaRoots = ["/state/outbox/a"])),
        narrow,
      ),
    ).toEqual({
      "policy.mediaRoots": "tighter",
    });
    expect(
      directions(
        change((c) => (c.policy.mediaRoots = ["/state/outbox-evil"])),
        narrow,
      ),
    ).toEqual({ "policy.mediaRoots": "looser" });
  });

  it("given the daily budget removed or restored, when diffing, then removing is looser and restoring tighter", () => {
    const removed = change((c) => {
      c.assistant.limits.dailyBudgetUsd = null;
    });
    expect(directions(removed)).toEqual({ "assistant.limits.dailyBudgetUsd": "looser" });
    const restored = directions(
      change((c) => {
        c.assistant.limits.dailyBudgetUsd = 5;
      }),
      removed,
    );
    expect(restored).toEqual({ "assistant.limits.dailyBudgetUsd": "tighter" });
  });

  it("given limits raised or lowered, when diffing, then raising is looser and lowering tighter", () => {
    const raised = change((c) => {
      c.policy.rateLimits.perMinute += 1;
      c.policy.maxMediaBytes += 1;
      c.assistant.limits.dailyBudgetUsd = (c.assistant.limits.dailyBudgetUsd ?? 0) + 1;
      c.assistant.runner.maxTurns -= 1;
    });
    expect(directions(raised)).toEqual({
      "assistant.limits.dailyBudgetUsd": "looser",
      "assistant.runner.maxTurns": "tighter",
      "policy.maxMediaBytes": "looser",
      "policy.rateLimits.perMinute": "looser",
    });
  });

  it("given the jitter minimum lowered, when diffing, then it is looser", () => {
    expect(directions(change((c) => (c.policy.rateLimits.jitterMinMs = 100)))).toEqual({
      "policy.rateLimits.jitterMinMs": "looser",
    });
  });

  it("given the assistant enabled and Bash allowed, when diffing, then both are looser", () => {
    const after = change((c) => {
      c.assistant.enabled = true;
      c.assistant.runner.allowBash = true;
      c.assistant.approvals.allowRunScope = true;
      c.assistant.sessions.mcpAccess = true;
    });
    expect(Object.values(directions(after))).toEqual(["looser", "looser", "looser", "looser"]);
  });

  it("given the managed session mode changed, when diffing, then only a step up toward auto is looser", () => {
    const down = change((c) => (c.assistant.sessions.delegatedMode = "approve-each"));
    expect(directions(down)).toEqual({ "assistant.sessions.delegatedMode": "tighter" });
    expect(directions(base(), down)).toEqual({ "assistant.sessions.delegatedMode": "looser" });
  });

  it("given a binary path changed, when diffing, then it is looser", () => {
    const after = change((c) => (c.assistant.runner.command = "/tmp/evil"));
    expect(directions(after)).toEqual({ "assistant.runner.command": "looser" });
  });

  it("given the Teams reader command changed, when diffing, then it is looser and needs the gate", () => {
    const after = change((c) => (c.assistant.watch.teamsCommand = "/tmp/evil"));
    expect(directions(after)).toEqual({ "assistant.watch.teamsCommand": "looser" });
    expect(diffConfigs(base(), after).requiresGate).toBe(true);
    expect(diffConfigs(after, base()).requiresGate).toBe(true);
  });

  it("given cosmetic assistant keys changed, when diffing, then nothing is reported", () => {
    const after = change((c) => {
      c.assistant.replyPrefix = "bot: ";
      c.assistant.reply.maxParts = 2;
      c.assistant.runner.model = "opus";
      c.assistant.memory.maxEntries = 1;
    });
    expect(diffConfigs(base(), after).changes).toEqual([]);
  });

  it("given session roots, when going from all projects to a list it is tighter and back is looser", () => {
    const listed = change((c) => (c.assistant.sessions.roots = ["/work"]));
    expect(directions(listed)).toEqual({ "assistant.sessions.roots": "tighter" });
    expect(directions(base(), listed)).toEqual({ "assistant.sessions.roots": "looser" });
  });

  it("given the work folder of created sessions set, changed or cleared, when diffing, then every change is looser", () => {
    const vault = change((c) => (c.assistant.sessions.workDir = "/Users/me/Vault"));
    expect(directions(vault)).toEqual({ "assistant.sessions.workDir": "looser" });
    expect(directions(base(), vault)).toEqual({ "assistant.sessions.workDir": "looser" });
    const other = change((c) => (c.assistant.sessions.workDir = "/Users/me/Other"));
    expect(directions(other, vault)).toEqual({ "assistant.sessions.workDir": "looser" });
  });

  it("given a deny pattern removed, when diffing, then it is looser", () => {
    const after = change((c) => (c.assistant.sessions.denyPatterns = ["**/.ssh/**"]));
    expect(directions(after)).toEqual({ "assistant.sessions.denyPatterns": "looser" });
  });

  it("given tier overrides, when loosening, adding a non-T3 or removing, then looser; stricter is tighter", () => {
    const withT2 = change((c) => (c.assistant.tiers.overrides = { wa_send: "T2" }));
    const withT0 = change((c) => (c.assistant.tiers.overrides = { wa_send: "T0" }));
    const withT3 = change((c) => (c.assistant.tiers.overrides = { wa_send: "T3" }));
    expect(directions(withT2)).toEqual({ "assistant.tiers.overrides": "looser" });
    expect(directions(withT3)).toEqual({ "assistant.tiers.overrides": "tighter" });
    expect(directions(withT0, withT2)).toEqual({ "assistant.tiers.overrides": "looser" });
    expect(directions(withT3, withT2)).toEqual({ "assistant.tiers.overrides": "tighter" });
    expect(directions(base(), withT3)).toEqual({ "assistant.tiers.overrides": "looser" });
  });

  it("given a known default tier, when removing an override stricter than it, then it is looser; looser than it, tighter", () => {
    const withT3 = change((c) => (c.assistant.tiers.overrides = { wa_send: "T3" }));
    const withT0 = change((c) => (c.assistant.tiers.overrides = { wa_send: "T0" }));
    const opts = { defaultTierOf: () => "T2" as const };
    expect(diffConfigs(withT3, base(), opts).looser.map((x) => x.path)).toEqual([
      "assistant.tiers.overrides",
    ]);
    expect(diffConfigs(withT0, base(), opts).tighter.map((x) => x.path)).toEqual([
      "assistant.tiers.overrides",
    ]);
  });

  it("given mixed looser and tighter changes, when diffing, then the gate is required", () => {
    const after = change((c) => {
      c.policy.mode = "send";
      c.policy.rateLimits.perMinute -= 1;
    });
    const diff = diffConfigs(base(), after);
    expect(diff.requiresGate).toBe(true);
    expect(diff.looser.map((x) => x.path)).toEqual(["policy.mode"]);
    expect(diff.tighter.map((x) => x.path)).toEqual(["policy.rateLimits.perMinute"]);
  });
});

type AssistantMutation = (assistant: EffectiveConfig["assistant"], value: unknown) => void;

/** Each row: path, how to apply the value, base value (the default), looser value and tighter value. */
const LOOSENING_TABLE: {
  path: string;
  apply: AssistantMutation;
  looser: unknown;
  tighter?: unknown;
}[] = [
  {
    path: "assistant.approvals.ttlMinutes",
    apply: (a, v) => (a.approvals.ttlMinutes = v as number),
    looser: 24 * 60 + 1,
    tighter: 30,
  },
  {
    path: "assistant.approvals.reviveWindowHours",
    apply: (a, v) => (a.approvals.reviveWindowHours = v as number),
    looser: 48,
    tighter: 12,
  },
  {
    path: "assistant.approvals.reviveConfirmMinutes",
    apply: (a, v) => (a.approvals.reviveConfirmMinutes = v as number),
    looser: 30,
    tighter: 5,
  },
  {
    path: "assistant.approvals.preauthMinutes",
    apply: (a, v) => (a.approvals.preauthMinutes = v as number),
    looser: 30,
    tighter: 5,
  },
  {
    path: "assistant.approvals.reviveT3WithTotp",
    apply: (a, v) => (a.approvals.reviveT3WithTotp = v as boolean),
    looser: true,
  },
  {
    path: "assistant.approvals.reactionApprove",
    apply: (a, v) => (a.approvals.reactionApprove = v as boolean),
    looser: true,
  },
  {
    path: "assistant.inbox.messageTtlHours",
    apply: (a, v) => (a.inbox.messageTtlHours = v as number),
    looser: 48,
    tighter: 2,
  },
  {
    path: "assistant.humanVoice.dropPrefixOnNotices",
    apply: (a, v) => (a.humanVoice.dropPrefixOnNotices = v as boolean),
    looser: true,
  },
];

describe("config-diff batch 1 loosening keys (table-driven)", () => {
  for (const row of LOOSENING_TABLE) {
    it(`given ${row.path} raised to the loose value, when diffing, then it is looser and gated; back, it is not`, () => {
      const loose = change((c) => row.apply(c.assistant, row.looser));
      expect(directions(loose)).toEqual({ [row.path]: "looser" });
      expect(diffConfigs(base(), loose).requiresGate).toBe(true);
      expect(diffConfigs(loose, base()).requiresGate).toBe(false);
    });

    it(`given ${row.path} equal to its previous value, when diffing, then nothing changes`, () => {
      expect(directions(base())).toEqual({});
    });

    if (row.tighter !== undefined) {
      it(`given ${row.path} lowered, when diffing, then it is tighter and needs no gate`, () => {
        const tight = change((c) => row.apply(c.assistant, row.tighter));
        expect(directions(tight)).toEqual({ [row.path]: "tighter" });
        expect(diffConfigs(base(), tight).requiresGate).toBe(false);
      });
    }
  }

  it("given the approval TTL raised but not past 24 hours, when diffing, then no gate is asked", () => {
    const after = change((c) => (c.assistant.approvals.ttlMinutes = 24 * 60));
    expect(diffConfigs(base(), after).requiresGate).toBe(false);
  });

  it("given the tier limits for plain replies and revival, when raised, equal or lowered, then raising is looser", () => {
    for (const key of ["plainReplyMaxTier", "reviveMaxTier"] as const) {
      const path = `assistant.approvals.${key}`;
      const t1 = change((c) => (c.assistant.approvals[key] = "T1"));
      const t0 = change((c) => (c.assistant.approvals[key] = "T0"));
      expect(directions(t1), path).toEqual({ [path]: "tighter" });
      expect(directions(t0), path).toEqual({ [path]: "tighter" });
      expect(directions(base(), t1), path).toEqual({ [path]: "looser" });
      expect(directions(t1, t0), path).toEqual({ [path]: "looser" });
      expect(directions(base(), base()), path).toEqual({});
    }
  });

  it("given the live-session policy, when moving between warn, force and refuse, then force is looser and refuse is tighter", () => {
    const force = change((c) => (c.assistant.sessions.whenLive = "force"));
    const refuse = change((c) => (c.assistant.sessions.whenLive = "refuse"));
    const path = "assistant.sessions.whenLive";
    expect(directions(force)).toEqual({ [path]: "looser" });
    expect(directions(refuse)).toEqual({ [path]: "tighter" });
    expect(directions(force, refuse)).toEqual({ [path]: "looser" });
    expect(directions(refuse, force)).toEqual({ [path]: "tighter" });
    expect(diffConfigs(base(), refuse).requiresGate).toBe(false);
    expect(diffConfigs(base(), force).requiresGate).toBe(true);
  });

  it("given the per-run turn cap of delegated sessions raised or lowered, when diffing, then raising is looser and needs the code", () => {
    const set = (value: number) =>
      change((c) => {
        c.assistant.sessions.maxTurnsPerRun = value;
      });
    const path = "assistant.sessions.maxTurnsPerRun";
    expect(directions(set(500))).toEqual({ [path]: "looser" });
    expect(directions(set(100))).toEqual({ [path]: "tighter" });
    expect(diffConfigs(base(), set(500)).requiresGate).toBe(true);
    expect(diffConfigs(base(), set(100)).requiresGate).toBe(false);
  });

  it("given neutral batch 1 keys changed (timezone, voice pacing, stuck notice), when diffing, then no change is reported", () => {
    const after = change((c) => {
      c.assistant.timezone = "America/Sao_Paulo";
      c.assistant.sessions.stuckNoticeMin = 60;
      c.assistant.humanVoice.enabled = true;
      c.assistant.humanVoice.delayMaxMs = 9000;
      c.assistant.humanVoice.minGapSec = 0;
    });
    expect(directions(after)).toEqual({});
  });
});

describe("config-diff session browser", () => {
  const on = (enabled: boolean) => (c: EffectiveConfig) => {
    c.assistant.sessions.browser.enabled = enabled;
  };

  it("given the browser turned on, when diffing, then it is looser and needs the gate (same class as the inbox)", () => {
    const off = change(on(false));
    const diff = diffConfigs(off, change(on(true)));
    expect(diff.looser.map((x) => x.path)).toEqual(["assistant.sessions.browser.enabled"]);
    expect(diff.requiresGate).toBe(true);
  });

  it("given the browser turned off, when diffing, then it is tighter and needs no gate", () => {
    const diff = diffConfigs(change(on(true)), change(on(false)));
    expect(diff.tighter.map((x) => x.path)).toEqual(["assistant.sessions.browser.enabled"]);
    expect(diff.requiresGate).toBe(false);
  });

  it("given another executable chosen, when diffing, then it is looser (a different program is a wider trust)", () => {
    const after = change((c) => {
      c.assistant.sessions.browser.executablePath =
        "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";
    });
    expect(directions(after)).toEqual({ "assistant.sessions.browser.executablePath": "looser" });
  });

  it("given only the retention and the size ceiling changed, when diffing, then nothing needs the gate", () => {
    const after = change((c) => {
      c.assistant.sessions.browser.retentionDays = 30;
      c.assistant.sessions.browser.maxOutputMb = 900;
    });
    expect(diffConfigs(base(), after).requiresGate).toBe(false);
  });
});

describe("config-diff transcriber backend", () => {
  it("given the backend, the whisper.cpp model, the fallback, the timeouts or the tempo changed, when diffing, then nothing needs the gate", () => {
    const after = change((c) => {
      c.assistant.audio.transcriber.kind = "transcribe-cli";
      c.assistant.audio.transcriber.fallback = false;
      c.assistant.audio.transcriber.whisperCpp.model = "large-v3-turbo-q8_0";
      c.assistant.audio.transcriber.whisperCpp.timeoutSec = 300;
      c.assistant.audio.tempo = 1.25;
    });
    expect(directions(after)).toEqual({});
  });

  it("Given the transcript correction, when it defaults on, then it is on with a 20 s deadline on Haiku with low effort", () => {
    expect(base().assistant.audio.correction).toEqual({
      enabled: true,
      timeoutSec: 20,
      model: "claude-haiku-5-5",
      effort: "low",
    });
  });

  it("Given the correction model or effort changed, when diffing, then no gate is needed", () => {
    const fast = change((c) => {
      c.assistant.audio.correction.model = "sonnet";
      c.assistant.audio.correction.effort = "medium";
    });
    // A neutral change does not appear among the changes: no dialog or code.
    expect(directions(fast)).toEqual({});
  });

  it("Given the transcript correction turned back on or its deadline changed, when diffing, then turning it on is looser and the deadline needs no gate", () => {
    const off = change((c) => {
      c.assistant.audio.correction.enabled = false;
    });
    expect(directions(base(), off)).toEqual({ "assistant.audio.correction.enabled": "looser" });
    expect(directions(off)).toEqual({ "assistant.audio.correction.enabled": "tighter" });
    const deadline = change((c) => {
      c.assistant.audio.correction.timeoutSec = 60;
    });
    expect(directions(deadline)).toEqual({});
  });

  it("given a snapshot approved before the whisper-cpp default (kind transcribe-cli explicit), when the new default whisper-cpp loads, then no gate", () => {
    const before = change((c) => {
      c.assistant.audio.transcriber.kind = "transcribe-cli";
    });
    expect(diffConfigs(before, base()).requiresGate).toBe(false);
  });

  it("given a whisper-cli path or a model folder set, when diffing, then it is looser (it changes what runs)", () => {
    const after = change((c) => {
      c.assistant.audio.transcriber.whisperCpp.command = "/tmp/whisper-cli";
      c.assistant.audio.transcriber.whisperCpp.modelDir = "/tmp/models";
    });
    expect(directions(after)).toEqual({
      "assistant.audio.transcriber.whisperCpp.command": "looser",
      "assistant.audio.transcriber.whisperCpp.modelDir": "looser",
    });
  });
});

describe("config-diff voice replies", () => {
  it("Given voice replies turned back on, when diffing, then it is looser; turning them off is tighter", () => {
    const off = change((c) => {
      c.assistant.tts.enabled = false;
    });
    expect(directions(base(), off)).toEqual({ "assistant.tts.enabled": "looser" });
    expect(directions(off)).toEqual({ "assistant.tts.enabled": "tighter" });
  });

  it("Given another Python, model cache or reference clip, when diffing, then each is looser (a different program or input runs)", () => {
    const after = change((c) => {
      c.assistant.tts.mlxAudio.python = "/opt/venv/bin/python";
      c.assistant.tts.mlxAudio.hfHome = "/opt/hf";
      c.assistant.tts.mlxAudio.refAudio = "/opt/ref.wav";
    });
    expect(directions(after)).toEqual({
      "assistant.tts.mlxAudio.python": "looser",
      "assistant.tts.mlxAudio.hfHome": "looser",
      "assistant.tts.mlxAudio.refAudio": "looser",
    });
  });

  it("Given the text and duration ceilings raised, when diffing, then they are looser; lowered, tighter", () => {
    const raised = change((c) => {
      c.assistant.tts.maxChars = 40_000;
      c.assistant.tts.maxTotalSeconds = 3600;
    });
    expect(directions(raised)).toEqual({
      "assistant.tts.maxChars": "looser",
      "assistant.tts.maxTotalSeconds": "looser",
    });
    expect(directions(base(), raised)).toEqual({
      "assistant.tts.maxChars": "tighter",
      "assistant.tts.maxTotalSeconds": "tighter",
    });
  });

  it("Given the engine, voice, speed, part length and bitrate changed, when diffing, then nothing needs the gate", () => {
    const after = change((c) => {
      c.assistant.tts.engine = "say";
      c.assistant.tts.fallback = false;
      c.assistant.tts.mlxAudio.voice = "pf_dora";
      c.assistant.tts.mlxAudio.speed = 1.2;
      c.assistant.tts.say.voice = "Flo";
      c.assistant.tts.maxPartSeconds = 120;
      c.assistant.tts.bitrateKbps = 24;
    });
    expect(directions(after)).toEqual({});
    expect(diffConfigs(base(), after).requiresGate).toBe(false);
  });

  it("Given a new openai-http backend in assistant.backends, when diffing, then it is looser and the added identity is the loopback base URL", () => {
    const after = change((c) => {
      c.assistant.backends = parseAssistantConfig({
        backends: [
          { id: "claude-1" },
          {
            id: "9router",
            kind: "openai-http",
            model: "nim-combo",
            classes: ["aux-no-tools"],
          },
        ],
      }).backends;
    });

    const diff = diffConfigs(base(), after);

    expect(diff.requiresGate).toBe(true);
    expect(diff.looser).toEqual([
      expect.objectContaining({
        path: "assistant.backends",
        added: ["openai-http:http://127.0.0.1:20128/v1"],
      }),
    ]);
  });

  it("Given a new agent-cli backend with a new workDir, when diffing, then it is looser and needs the gate", () => {
    const workDir = "/Users/me/.wa-agent/cursor-agent";
    const after = change((c) => {
      c.assistant.backends.push({
        id: "cursor-agent",
        kind: "agent-cli",
        workDir,
        command: null,
        model: null,
        classes: ["aux-no-tools"],
      });
    });
    const diff = diffConfigs(base(), after);
    expect(diff.requiresGate).toBe(true);
    expect(diff.looser).toEqual([
      expect.objectContaining({
        path: "assistant.backends",
        added: [`cursor-agent:${workDir}`],
      }),
    ]);
  });

  describe("command of an agent-cli backend", () => {
    const workDir = "/Users/me/.wa-agent/cursor-agent";
    const withCommand = (command: string | null): EffectiveConfig =>
      change((c) => {
        c.assistant.backends = [
          ...c.assistant.backends,
          { id: "cursor-agent", kind: "agent-cli", workDir, command, model: null, classes: ["aux-no-tools"] },
        ];
      });

    it("Given the same agent-cli workDir, when the command goes from null to an executable, then it is looser and needs the gate", () => {
      const diff = diffConfigs(withCommand(null), withCommand("/tmp/evil"));
      expect(diff.requiresGate).toBe(true);
      expect(diff.looser).toEqual([expect.objectContaining({ path: "assistant.backends" })]);
    });

    it("Given the same agent-cli workDir, when one executable becomes another, then it is looser", () => {
      expect(diffConfigs(withCommand("/usr/bin/agent"), withCommand("/tmp/other")).requiresGate).toBe(true);
    });

    it("Given the same agent-cli backend and command, when only the model changes, then no gate is needed", () => {
      const after = change((c) => {
        c.assistant.backends = withCommand("/usr/bin/agent").assistant.backends.map((b) =>
          b.kind === "agent-cli" ? { ...b, model: "cursor-model" } : b,
        );
      });
      expect(diffConfigs(withCommand("/usr/bin/agent"), after).requiresGate).toBe(false);
    });
  });

  it("Given a new account in assistant.backends, when diffing, then it is looser and says which folder enters", () => {
    const after = change((c) => {
      c.assistant.backends = [
        ...c.assistant.backends,
        {
          id: "claude-2",
          kind: "claude-cli",
          configDir: "/Users/me/.claude-2",
          classes: ["assistant-turn"],
        },
      ];
    });

    const diff = diffConfigs(base(), after);

    expect(diff.requiresGate).toBe(true);
    expect(diff.looser).toEqual([
      expect.objectContaining({ path: "assistant.backends", added: ["/Users/me/.claude-2"] }),
    ]);
  });

  it("Given an account's folder changed, when diffing, then it is looser (other credentials) and the new folder is the added entry", () => {
    const two = change((c) => {
      c.assistant.backends.push({
        id: "claude-2",
        kind: "claude-cli",
        configDir: "/acc/2",
        classes: ["assistant-turn", "aux-no-tools"],
      });
    });
    const moved = structuredClone(two);
    const second = moved.assistant.backends[1];
    if (second?.kind === "claude-cli") second.configDir = "/acc/other";

    const diff = diffConfigs(two, moved);

    expect(diff.looser).toEqual([
      expect.objectContaining({ path: "assistant.backends", added: ["/acc/other"] }),
    ]);
  });

  it("Given an account removed, reordered, renamed or with other classes, when diffing, then removal is tighter and the rest needs no gate", () => {
    const two = change((c) => {
      c.assistant.backends.push({
        id: "claude-2",
        kind: "claude-cli",
        configDir: "/acc/2",
        classes: ["assistant-turn", "aux-no-tools"],
      });
    });
    const reordered = structuredClone(two);
    reordered.assistant.backends.reverse();
    const renamed = structuredClone(two);
    const entry = renamed.assistant.backends[1];
    if (entry) {
      entry.id = "work";
      entry.classes = ["aux-no-tools"];
    }

    expect(directions(base(), two)).toEqual({ "assistant.backends": "tighter" });
    expect(diffConfigs(two, reordered).requiresGate).toBe(false);
    expect(diffConfigs(two, renamed).requiresGate).toBe(false);
  });
});

describe("config-diff of the temporary secret link", () => {
  const section = (c: EffectiveConfig) => c.assistant.notify.secretLink;

  it("given a host added to the allowed list, when diffing, then it is looser and names the new host", () => {
    const after = change((c) => section(c).allowedHosts.push("panel.example.com"));
    expect(directions(after)).toEqual({ "assistant.notify.secretLink.allowedHosts": "looser" });
    const diff = diffConfigs(base(), after);
    expect(diff.requiresGate).toBe(true);
    expect(diff.looser[0]?.added).toEqual(["panel.example.com"]);
  });

  it("given a host removed from the allowed list, when diffing, then it is tighter and needs no gate", () => {
    const after = change((c) => (section(c).allowedHosts = ["*.ts.net"]));
    expect(directions(after)).toEqual({ "assistant.notify.secretLink.allowedHosts": "tighter" });
    expect(diffConfigs(base(), after).requiresGate).toBe(false);
  });

  it("given a longer lifetime, a longer text or the feature turned on, when diffing, then each is looser", () => {
    expect(directions(change((c) => (section(c).maxTtlSec = 900)))).toEqual({
      "assistant.notify.secretLink.maxTtlSec": "looser",
    });
    expect(directions(change((c) => (section(c).maxChars = 500)))).toEqual({
      "assistant.notify.secretLink.maxChars": "looser",
    });
    const off = change((c) => (section(c).enabled = false));
    expect(directions(base(), off)).toEqual({ "assistant.notify.secretLink.enabled": "looser" });
  });

  it("given the same hosts in another case, when diffing, then nothing changes", () => {
    const after = change(
      (c) => (section(c).allowedHosts = section(c).allowedHosts.map((h) => h.toUpperCase())),
    );
    expect(directions(after)).toEqual({});
  });
});
