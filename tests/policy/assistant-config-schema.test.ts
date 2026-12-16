import { describe, expect, it } from "vitest";
import { parseAssistantConfig } from "../../src/policy/assistant-config-schema.js";
import { DEFAULT_TTS_CONFIG } from "../../src/tts/config.js";

const problemsOf = (raw: unknown): string => {
  try {
    parseAssistantConfig(raw);
  } catch (error) {
    return (error as Error).message;
  }
  return "";
};

describe("assistant.replyPrefix", () => {
  it("Given a control-character, bidi or oversized prefix, when parsing, then it is rejected", () => {
    for (const replyPrefix of ["\t", "\n", "a\nb", "a\u0007", "\u202Ehi", "x".repeat(33)]) {
      expect(problemsOf({ replyPrefix }), JSON.stringify(replyPrefix)).toContain("assistant.replyPrefix");
    }
  });

  it("Given no prefix configured, when parsing, then the default is empty (the owner does not want the robot)", () => {
    expect(parseAssistantConfig({}).replyPrefix).toBe("");
  });

  it("Given a normal prefix with emoji and a trailing space, when parsing, then it is kept untouched", () => {
    expect(parseAssistantConfig({ replyPrefix: "🤖 " }).replyPrefix).toBe("🤖 ");
    expect(parseAssistantConfig({ replyPrefix: "[bot] " }).replyPrefix).toBe("[bot] ");
  });
});

describe("assistant.audio transcriber and language", () => {
  it("Given a model outside the known sizes, when parsing, then it is rejected (it becomes a process argument)", () => {
    for (const model of ["--evil", "small; rm", "../x", ""]) {
      expect(problemsOf({ audio: { transcriber: { model } } }), model).toContain("transcriber.model");
    }
    expect(parseAssistantConfig({ audio: { transcriber: { model: "turbo" } } }).audio.transcriber.model).toBe(
      "turbo",
    );
  });

  it("Given a language that is not auto or a language code, when parsing, then it is rejected", () => {
    for (const language of ["--task", "pt br", "p", "english-language-name", ""]) {
      expect(problemsOf({ audio: { language } }), language).toContain("assistant.audio.language");
    }
    for (const language of ["auto", "pt", "en", "pt-BR", "zh_CN"]) {
      expect(parseAssistantConfig({ audio: { language } }).audio.language).toBe(language);
    }
  });
});

describe("assistant.audio.transcriber.timeoutSec", () => {
  it("Given no timeout in config.json (the owner's real file), when parsing, then the default covers a 600 s voice note with the model reloading, not the old 180 s", () => {
    const parsed = parseAssistantConfig({ audio: { transcriber: { command: "/x/transcribe-cli" } } });

    expect(parsed.audio.transcriber.timeoutSec).toBe(900);
    expect(parsed.audio.transcriber.timeoutSec).toBeGreaterThan(parsed.audio.maxSeconds);
  });

  it("Given an explicit timeout, when parsing, then it still wins over the default", () => {
    expect(
      parseAssistantConfig({ audio: { transcriber: { timeoutSec: 240 } } }).audio.transcriber.timeoutSec,
    ).toBe(240);
  });
});

describe("assistant.audio.transcriber whisper.cpp default", () => {
  it("Given the owner's real config.json (only transcriber.command set), when parsing, then whisper.cpp large-v3-turbo is the backend and transcribe-cli small stays as fallback", () => {
    const t = parseAssistantConfig({ audio: { transcriber: { command: "/x/transcribe-cli" } } }).audio
      .transcriber;
    expect(t.kind).toBe("whisper-cpp");
    expect(t.whisperCpp).toEqual({
      command: null,
      model: "large-v3-turbo-q8_0",
      modelDir: null,
      timeoutSec: 300,
    });
    expect(t.fallback).toBe(true);
    expect(t.command).toBe("/x/transcribe-cli");
    expect(t.model).toBe("small");
  });

  it("Given a whisper.cpp model outside the closed list or a relative model dir, when parsing, then it is rejected", () => {
    for (const model of ["../../etc/passwd", "large-v3-turbo-q5_0.bin", "x"]) {
      expect(problemsOf({ audio: { transcriber: { whisperCpp: { model } } } }), model).toContain(
        "whisperCpp.model",
      );
    }
    expect(problemsOf({ audio: { transcriber: { whisperCpp: { modelDir: "models" } } } })).toContain(
      "whisperCpp.modelDir",
    );
    expect(problemsOf({ audio: { transcriber: { kind: "cloud" } } })).toContain("transcriber.kind");
  });

  it("Given audio.tempo, when parsing, then the default is 1 and only 1 to 2 is accepted", () => {
    expect(parseAssistantConfig({}).audio.tempo).toBe(1);
    expect(parseAssistantConfig({ audio: { tempo: 1.25 } }).audio.tempo).toBe(1.25);
    for (const tempo of [0.5, 2.5, -1])
      expect(problemsOf({ audio: { tempo } }), String(tempo)).toContain("tempo");
  });
});

describe("reserved keys", () => {
  it("Given a reserved key set to a non-default value, when parsing, then it is rejected with a clear message", () => {
    expect(problemsOf({ tiers: { overrides: { wa_send_text: "T1" } } })).toContain(
      "assistant.tiers.overrides is not implemented",
    );
    expect(problemsOf({ approvals: { allowRunScope: true } })).toContain(
      "assistant.approvals.allowRunScope is not implemented",
    );
    expect(problemsOf({ sessions: { mcpAccess: true } })).toContain(
      "assistant.sessions.mcpAccess is not implemented",
    );
  });

  it("Given the reserved keys at their defaults, when parsing, then they are accepted", () => {
    const config = parseAssistantConfig({
      tiers: { overrides: {} },
      approvals: { allowRunScope: false },
      sessions: { mcpAccess: false },
    });
    expect(config.tiers.overrides).toEqual({});
    expect(config.approvals.allowRunScope).toBe(false);
    expect(config.sessions.mcpAccess).toBe(false);
  });
});

describe("batch 1 keys (approvals revival, voice, sessions, timezone)", () => {
  it("Given no config, when parsing, then every batch 1 key has its documented default (features off)", () => {
    const config = parseAssistantConfig({});
    expect(config.approvals).toMatchObject({
      ttlMinutes: 60,
      reviveWindowHours: 24,
      reviveConfirmMinutes: 10,
      preauthMinutes: 10,
      reviveMaxTier: "T2",
      reviveT3WithTotp: false,
      plainReplyMaxTier: "T2",
      reactionApprove: false,
      ttlSec: 3600,
    });
    expect(config.sessions).toMatchObject({ maxTurnsPerRun: 250, stuckNoticeMin: 20, whenLive: "warn" });
    expect(config.timezone).toBeNull();
    expect(config.humanVoice).toEqual({
      enabled: false,
      delayMinMs: 1000,
      delayMaxMs: 3500,
      minGapSec: 3,
      coalesceWindowSec: 5,
      noRepeatWindowMin: 10,
      composingPresence: true,
      dropPrefixOnNotices: false,
    });
  });

  it("Given an unknown key inside the new groups, when parsing, then it is rejected", () => {
    expect(problemsOf({ humanVoice: { typo: 1 } })).toContain("assistant.humanVoice");
    expect(problemsOf({ approvals: { reviveTypo: 1 } })).toContain("assistant.approvals");
    expect(problemsOf({ sessions: { whenLiveTypo: "warn" } })).toContain("assistant.sessions");
  });

  it("Given out-of-range or wrong-type values, when parsing, then each is rejected", () => {
    const bad: unknown[] = [
      { approvals: { ttlMinutes: 0 } },
      { approvals: { reviveWindowHours: 1.5 } },
      { approvals: { reviveMaxTier: "T3" } },
      { approvals: { plainReplyMaxTier: "T3" } },
      { approvals: { reactionApprove: "yes" } },
      { sessions: { whenLive: "fork" } },
      { sessions: { stuckNoticeMin: 0 } },
      { sessions: { maxTurnsPerRun: 0 } },
      { sessions: { maxTurnsPerRun: 1_001 } },
      { timezone: "Not/AZone" },
      { timezone: "" },
      { humanVoice: { delayMinMs: 5000, delayMaxMs: 1000 } },
      { humanVoice: { minGapSec: -1 } },
    ];
    for (const raw of bad) expect(problemsOf(raw), JSON.stringify(raw)).toContain("assistant.");
  });

  it("Given valid explicit values, when parsing, then they are kept", () => {
    const config = parseAssistantConfig({
      timezone: "America/Sao_Paulo",
      approvals: { ttlMinutes: 120, reviveMaxTier: "T1", reviveT3WithTotp: true },
      sessions: { whenLive: "refuse" },
      humanVoice: { enabled: true, delayMinMs: 0, delayMaxMs: 0 },
    });
    expect(config.timezone).toBe("America/Sao_Paulo");
    expect(config.approvals.ttlMinutes).toBe(120);
    expect(config.approvals.reviveMaxTier).toBe("T1");
    expect(config.sessions.whenLive).toBe("refuse");
    expect(config.humanVoice.enabled).toBe(true);
  });
});

describe("assistant.approvals deadline: ttlSec is the key, ttlMinutes still works", () => {
  it("Given no deadline in the file, When parsing, Then the effective deadline is 3600 s (60 min) in both keys", () => {
    const approvals = parseAssistantConfig({}).approvals;

    expect(approvals).toMatchObject({ ttlSec: 3600, ttlMinutes: 60 });
  });

  it("Given an older file that has only ttlMinutes, When parsing, Then its deadline keeps applying", () => {
    const approvals = parseAssistantConfig({ approvals: { ttlMinutes: 120 } }).approvals;

    expect(approvals).toMatchObject({ ttlSec: 7200, ttlMinutes: 120 });
  });

  it("Given only ttlSec, When parsing, Then the minutes are the same deadline rounded up", () => {
    const approvals = parseAssistantConfig({ approvals: { ttlSec: 900 } }).approvals;

    expect(approvals).toMatchObject({ ttlSec: 900, ttlMinutes: 15 });
    expect(parseAssistantConfig({ approvals: { ttlSec: 61 } }).approvals.ttlMinutes).toBe(2);
  });

  it("Given both keys, When parsing, Then ttlSec wins (it is the key of the Settings screen)", () => {
    const approvals = parseAssistantConfig({ approvals: { ttlSec: 300, ttlMinutes: 120 } }).approvals;

    expect(approvals).toMatchObject({ ttlSec: 300, ttlMinutes: 5 });
  });

  it("Given the Settings screen reading the key, When the file has no deadline or an older one, Then the value shown is the effective one", async () => {
    const { stateOf } = await import("../../src/settings/values.js");

    expect(stateOf(parseAssistantConfig({}))["assistant.approvals.ttlSec"]).toMatchObject({
      value: 3600,
      default: 3600,
    });
    expect(
      stateOf(parseAssistantConfig({ approvals: { ttlMinutes: 20 } }))["assistant.approvals.ttlSec"],
    ).toMatchObject({
      value: 1200,
    });
  });
});

describe("assistant.tts", () => {
  it("Given no tts section, when parsing, then voice replies are on with Kokoro pm_alex, the say fallback and the plan's limits", () => {
    const tts = parseAssistantConfig({}).tts;
    expect(tts).toEqual(DEFAULT_TTS_CONFIG);
    expect(tts.enabled).toBe(true);
    expect(tts.mlxAudio.model).toBe("mlx-community/Kokoro-82M-bf16");
    expect(tts.mlxAudio.voice).toBe("pm_alex");
    expect(tts.maxChars).toBe(20_000);
    expect(tts.maxTotalSeconds).toBe(1800);
  });

  it("Given another tested model with one of its voices and its tested language, when parsing, then it is accepted", () => {
    const tts = parseAssistantConfig({
      tts: {
        mlxAudio: {
          model: "mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-bf16",
          voice: "serena",
          langCode: "auto",
        },
      },
    }).tts;
    expect(tts.mlxAudio.voice).toBe("serena");
  });

  it("Given another tested model left with the Kokoro language, when parsing, then langCode is refused", () => {
    expect(
      problemsOf({
        tts: { mlxAudio: { model: "mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-bf16", voice: "serena" } },
      }),
    ).toContain("assistant.tts.mlxAudio.langCode");
  });

  it("Given a model outside the tested list, a voice the model lacks or an unknown key, when parsing, then each is refused with its path", () => {
    expect(problemsOf({ tts: { mlxAudio: { model: "someone/other-tts" } } })).toContain(
      "assistant.tts.mlxAudio.model",
    );
    expect(problemsOf({ tts: { mlxAudio: { voice: "af_heart" } } })).toContain(
      "assistant.tts.mlxAudio.voice",
    );
    expect(problemsOf({ tts: { volume: 3 } })).toContain("assistant.tts");
  });

  it("Given relative paths, a speed out of 0.8 to 1.3 or a bitrate out of 8 to 128, when parsing, then they are refused", () => {
    expect(problemsOf({ tts: { mlxAudio: { python: "venv/bin/python" } } })).toContain("mlxAudio.python");
    expect(problemsOf({ tts: { mlxAudio: { refAudio: "ref.wav" } } })).toContain("mlxAudio.refAudio");
    for (const speed of [0.5, 1.5]) {
      expect(problemsOf({ tts: { mlxAudio: { speed } } }), String(speed)).toContain("mlxAudio.speed");
    }
    expect(problemsOf({ tts: { bitrateKbps: 256 } })).toContain("tts.bitrateKbps");
  });

  it("Given the say engine with a pt-BR voice and a rate, when parsing, then it is accepted", () => {
    const tts = parseAssistantConfig({
      tts: { engine: "say", say: { voice: "Flo (Portuguese (Brazil))", rate: 200 } },
    }).tts;
    expect(tts.engine).toBe("say");
    expect(tts.say).toEqual({ voice: "Flo (Portuguese (Brazil))", rate: 200 });
  });
});

describe("assistant.backends", () => {
  it("(g) Given no backends configured, when parsing, then the queue is the single ~/.claude account serving every class (today's behavior)", () => {
    expect(parseAssistantConfig({}).backends).toEqual([
      { id: "claude-1", kind: "claude-cli", configDir: null, classes: ["assistant-turn", "aux-no-tools"] },
    ]);
  });

  it("Given a second account with only an id and a folder, when parsing, then it gets the kind and both classes by default", () => {
    const backends = parseAssistantConfig({
      backends: [{ id: "claude-1" }, { id: "claude-2", configDir: "/Users/me/.claude-2" }],
    }).backends;

    expect(backends[1]).toEqual({
      id: "claude-2",
      kind: "claude-cli",
      configDir: "/Users/me/.claude-2",
      classes: ["assistant-turn", "aux-no-tools"],
    });
  });

  it("Given repeated ids or folders, a relative folder or a bad id, when parsing, then each is rejected", () => {
    expect(problemsOf({ backends: [{ id: "a" }, { id: "a", configDir: "/x" }] })).toContain(
      "ids must be unique",
    );
    expect(
      problemsOf({ backends: [{ id: "a" }, { id: "b", configDir: "/x" }, { id: "c", configDir: "/x/" }] }),
    ).toContain("configDir must be unique");
    expect(problemsOf({ backends: [{ id: "a" }, { id: "b", configDir: "rel/dir" }] })).toContain(
      "must be an absolute path",
    );
    expect(problemsOf({ backends: [{ id: "Claude 1" }] })).toContain("assistant.backends.0.id");
  });

  it("Given no ~/.claude account, or two, when parsing, then it is rejected (dev sessions always run on it)", () => {
    expect(problemsOf({ backends: [{ id: "a", configDir: "/x" }] })).toContain(
      "exactly one claude-cli backend must have configDir null",
    );
    expect(problemsOf({ backends: [{ id: "a" }, { id: "b" }] })).toContain(
      "exactly one claude-cli backend must have configDir null",
    );
  });

  it("Given a queue where no account serves a class, when parsing, then it is rejected", () => {
    expect(problemsOf({ backends: [{ id: "a", classes: ["assistant-turn"] }] })).toContain(
      'at least one backend must serve "aux-no-tools"',
    );
    expect(problemsOf({ backends: [{ id: "a", classes: ["dev-session"] }] })).toContain(
      "assistant.backends.0.classes",
    );
  });

  it("Given an openai-http backend on loopback, when parsing, then model and keyRef are accepted", () => {
    const entry = parseAssistantConfig({
      backends: [
        { id: "claude-1" },
        {
          id: "9router",
          kind: "openai-http",
          model: "nim-combo",
          classes: ["aux-no-tools"],
        },
      ],
    }).backends[1];
    expect(entry).toMatchObject({
      kind: "openai-http",
      baseUrl: "http://127.0.0.1:20128/v1",
      keyRef: "keychain:9router",
    });
  });

  it("Given openai-http with a non-loopback baseUrl, when parsing, then it is rejected", () => {
    expect(
      problemsOf({
        backends: [
          { id: "claude-1" },
          {
            id: "9router",
            kind: "openai-http",
            baseUrl: "http://192.168.1.5:20128/v1",
            model: "m",
            classes: ["aux-no-tools"],
          },
        ],
      }),
    ).toMatch(/baseUrl/i);
  });

  it("Given openai-http serving assistant-turn, when parsing, then it is accepted", () => {
    expect(
      problemsOf({
        backends: [
          { id: "claude-1" },
          {
            id: "9router",
            kind: "openai-http",
            model: "m",
            classes: ["assistant-turn", "aux-no-tools"],
          },
        ],
      }),
    ).toBe("");
  });

  it("Given agent-cli with assistant-turn, when parsing, then it is accepted", () => {
    expect(
      problemsOf({
        backends: [
          { id: "claude-1" },
          {
            id: "cursor-agent",
            kind: "agent-cli",
            workDir: "/Users/me/.wa-agent/cursor-agent",
            classes: ["assistant-turn", "aux-no-tools"],
          },
        ],
      }),
    ).toBe("");
  });

  it("Given agent-cli and openai-http without classes, when parsing, then both default to assistant-turn and aux-no-tools", () => {
    const parsed = parseAssistantConfig({
      backends: [
        { id: "claude-1" },
        { id: "cursor-agent", kind: "agent-cli", workDir: "/Users/me/.wa-agent/cursor-agent" },
        { id: "9router", kind: "openai-http", model: "nim-combo" },
      ],
    });
    expect(parsed.backends.find((b) => b.id === "cursor-agent")?.classes).toEqual([
      "assistant-turn",
      "aux-no-tools",
    ]);
    expect(parsed.backends.find((b) => b.id === "9router")?.classes).toEqual([
      "assistant-turn",
      "aux-no-tools",
    ]);
  });

  it("Given an empty queue or an unknown key, when parsing, then it is rejected", () => {
    expect(problemsOf({ backends: [] })).toContain("assistant.backends");
    expect(problemsOf({ backends: [{ id: "a", token: "x" }] })).toContain("assistant.backends.0");
  });
});

describe("doctor.acceptedWarnings", () => {
  it("Given no config, when parsing, then no warning is accepted (the doctor warns as before)", () => {
    expect(parseAssistantConfig({}).doctor.acceptedWarnings).toEqual([]);
  });

  it("Given the owner's FileVault decision, when parsing, then it is kept as written", () => {
    const config = parseAssistantConfig({
      doctor: { acceptedWarnings: [{ id: "filevault", state: "off", decidedOn: "2026-12-01" }] },
    });

    expect(config.doctor.acceptedWarnings).toEqual([
      { id: "filevault", state: "off", decidedOn: "2026-12-01" },
    ]);
  });

  it("Given an unknown warning id, a bad date or an extra key, when parsing, then each is rejected", () => {
    expect(
      problemsOf({ doctor: { acceptedWarnings: [{ id: "x", state: "off", decidedOn: "2026-12-01" }] } })
        .length,
    ).toBeGreaterThan(0);
    expect(
      problemsOf({ doctor: { acceptedWarnings: [{ id: "filevault", state: "off", decidedOn: "01/12" }] } })
        .length,
    ).toBeGreaterThan(0);
    expect(problemsOf({ doctor: { typo: [] } })).toContain("assistant.doctor");
  });
});

describe("assistant.notify.secretLink", () => {
  it("Given no configuration, when parsing, then the defaults are the tailnet and loopback, 120 s, 600 s and 300 characters", () => {
    expect(parseAssistantConfig({}).notify.secretLink).toEqual({
      enabled: true,
      allowedHosts: ["*.ts.net", "127.0.0.1", "localhost", "100.64.0.0/10"],
      defaultTtlSec: 120,
      maxTtlSec: 600,
      maxChars: 300,
      perSessionPerHour: 10,
      globalPerHour: 30,
    });
  });

  it("Given host rules in any case, when parsing, then they are lowercased", () => {
    const parsed = parseAssistantConfig({
      notify: { secretLink: { allowedHosts: ["Panel.Example.COM", "*.TS.net"] } },
    });
    expect(parsed.notify.secretLink.allowedHosts).toEqual(["panel.example.com", "*.ts.net"]);
  });

  it.each([
    ["a bare wildcard", "*"],
    ["a wildcard over a public suffix", "*.com"],
    ["a scheme", "https://a.ts.net"],
    ["a path", "a.ts.net/x"],
    ["a port", "a.ts.net:10000"],
    ["a CIDR with a bad prefix", "100.64.0.0/40"],
    ["spaces", "a b"],
    ["empty", ""],
  ])("Given %s as a host rule, when parsing, then it is rejected", (_label, rule) => {
    expect(problemsOf({ notify: { secretLink: { allowedHosts: [rule] } } })).toContain(
      "assistant.notify.secretLink.allowedHosts",
    );
  });

  it("Given a default ttl above the maximum, or a maximum above an hour, when parsing, then it is rejected", () => {
    expect(problemsOf({ notify: { secretLink: { defaultTtlSec: 700 } } })).toContain("defaultTtlSec");
    expect(problemsOf({ notify: { secretLink: { maxTtlSec: 3601 } } })).toContain("maxTtlSec");
  });

  it("Given an unknown key inside the section, when parsing, then it is rejected (strict)", () => {
    expect(problemsOf({ notify: { secretLink: { redact: false } } })).toContain(
      "assistant.notify.secretLink",
    );
  });
});

describe("roomy ceilings of the adjustable limits", () => {
  it("Given the new maximums, When parsing, Then each is accepted and one above is refused, and the defaults are unchanged", () => {
    const ceilings: [string, string, number][] = [
      ["limits", "runsPerHour", 2000],
      ["limits", "repliesPerMinute", 600],
      ["limits", "circuitBreakerFailures", 100],
      ["runner", "wallClockSec", 7200],
      ["runner", "idleSec", 1800],
      ["runner", "maxTurns", 2000],
      ["alerts", "dailyTurns", 20000],
      ["trigger", "maxQueue", 100],
      ["trigger", "maxRequestAgeSec", 86400],
    ];
    const rawAt = (section: string, key: string, value: number) => ({ [section]: { [key]: value } });

    const ok = ceilings.every(([section, key, max]) => problemsOf(rawAt(section, key, max)) === "");
    const refused = ["maxTurns", "dailyTurns"].map((key) => {
      const [section, , max] = ceilings.find(([, name]) => name === key) ?? ["", "", 0];
      return problemsOf(rawAt(section, key, max + 1));
    });

    expect(ok).toBe(true);
    expect(refused.every((message) => message.length > 0)).toBe(true);
    const defaults = parseAssistantConfig({});
    expect(defaults.limits).toMatchObject({
      runsPerHour: 20,
      repliesPerMinute: 12,
      circuitBreakerFailures: 3,
    });
    expect(defaults.runner).toMatchObject({ wallClockSec: 600, idleSec: 120, maxTurns: 250 });
    expect(defaults.alerts.dailyTurns).toBe(150);
    expect(defaults.trigger).toMatchObject({ maxQueue: 5, maxRequestAgeSec: 300 });
  });
});
