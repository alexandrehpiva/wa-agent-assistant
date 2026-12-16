import { describe, expect, it } from "vitest";
import { buildPlist } from "../../src/install/plist.js";
import { DEFAULT_LABEL } from "../../src/install/ports.js";
import {
  buildSystemdUnit,
  desiredSystemdUnit,
  environmentLine,
  quoteExecWord,
  systemdUnitHash,
  systemdUnitNameFor,
  userUnitsDirFor,
} from "../../src/install/systemd-unit.js";
import { makeFakeSystemdEnv } from "./fakes.js";

const base = {
  nodePath: "/usr/bin/node",
  cliEntry: "/pkg/dist/cli/main.js",
  stateDir: "/home/alice/.wa-agent",
  pathDirs: ["/usr/bin", "/home/alice/.local/bin", "/usr/bin"],
};

describe("buildSystemdUnit", () => {
  it("Given the default options, When built, Then it runs the same daemon command as the plist and restarts only on failure", () => {
    const unit = buildSystemdUnit(base);
    expect(unit).toContain("ExecStart=/usr/bin/node /pkg/dist/cli/main.js daemon run");
    expect(unit).toContain('Environment="PATH=/usr/bin:/home/alice/.local/bin"');
    expect(unit).not.toContain("WA_AGENT_HOME");
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toContain("RestartSec=10");
    expect(unit).toContain("WantedBy=default.target");
    expect(unit).toContain("StandardOutput=append:/home/alice/.wa-agent/systemd.out.log");
    expect(unit).toContain("StandardError=append:/home/alice/.wa-agent/systemd.err.log");
    // same arguments as the plist
    const plist = buildPlist({ ...base, label: DEFAULT_LABEL });
    for (const word of ["daemon", "run", base.nodePath, base.cliEntry]) expect(plist).toContain(word);
  });

  it("Given a custom home, When built, Then WA_AGENT_HOME is set in the environment", () => {
    const unit = buildSystemdUnit({ ...base, customHome: "/data/wa home" });
    expect(unit).toContain('Environment="WA_AGENT_HOME=/data/wa home"');
  });

  it("Given paths with spaces, quotes and a percent sign, When built, Then ExecStart quotes each word and escapes specifiers", () => {
    const unit = buildSystemdUnit({
      ...base,
      nodePath: "/opt/my node/bin/node",
      cliEntry: '/pkg/with "quote"/100%/main.js',
    });
    expect(unit).toContain(
      'ExecStart="/opt/my node/bin/node" "/pkg/with \\"quote\\"/100%%/main.js" daemon run',
    );
  });

  it("Given the same inputs, When built twice, Then the content and hash are identical; a different PATH changes the hash", () => {
    expect(buildSystemdUnit(base)).toBe(buildSystemdUnit(base));
    expect(systemdUnitHash(buildSystemdUnit(base))).toBe(systemdUnitHash(buildSystemdUnit(base)));
    expect(systemdUnitHash(buildSystemdUnit({ ...base, pathDirs: ["/bin"] }))).not.toBe(
      systemdUnitHash(buildSystemdUnit(base)),
    );
  });

  it("Given a value with a line break, When built, Then it is refused instead of injecting a unit line", () => {
    expect(() => buildSystemdUnit({ ...base, customHome: "/x\nExecStartPost=/bin/evil" })).toThrow(
      /line break/,
    );
    expect(() => quoteExecWord("a\nb")).toThrow(/line break/);
  });

  it("Given words with dollar signs and backslashes, When quoted, Then they stay literal", () => {
    expect(quoteExecWord("a$b")).toBe('"a$$b"');
    expect(quoteExecWord("a\\b")).toBe('"a\\\\b"');
    expect(environmentLine("K", 'v"1')).toBe('Environment="K=v\\"1"');
  });
});

describe("unit names and directories", () => {
  it("Given the default launchd label, When mapped, Then the unit is wa-agent-assistant-daemon", () => {
    expect(systemdUnitNameFor(DEFAULT_LABEL)).toBe("wa-agent-assistant-daemon");
  });

  it("Given a safe custom label it is used as is, and an unsafe one is refused", () => {
    expect(systemdUnitNameFor("my-daemon.test")).toBe("my-daemon.test");
    expect(() => systemdUnitNameFor("bad/label")).toThrow(/not a valid systemd unit name/);
    expect(() => systemdUnitNameFor("x; rm -rf /")).toThrow();
  });

  it("Given XDG_CONFIG_HOME, When resolving the units directory, Then it wins; empty or relative falls back to ~/.config", () => {
    expect(userUnitsDirFor({ XDG_CONFIG_HOME: "/cfg" }, "/home/alice")).toBe("/cfg/systemd/user");
    expect(userUnitsDirFor({ XDG_CONFIG_HOME: "" }, "/home/alice")).toBe("/home/alice/.config/systemd/user");
    expect(userUnitsDirFor({ XDG_CONFIG_HOME: "rel" }, "/home/alice")).toBe(
      "/home/alice/.config/systemd/user",
    );
    expect(userUnitsDirFor({}, "/home/alice")).toBe("/home/alice/.config/systemd/user");
  });

  it("Given an environment with claude, When the desired unit is derived, Then PATH has system dirs first and the claude dir last", () => {
    const { env } = makeFakeSystemdEnv();
    const unit = desiredSystemdUnit(env, DEFAULT_LABEL);
    expect(unit.path).toBe("/home/alice/.config/systemd/user/wa-agent-assistant-daemon.service");
    expect(unit.content).toContain(
      'Environment="PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/home/alice/.local/bin"',
    );
  });
});
