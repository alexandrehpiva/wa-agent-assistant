import { describe, expect, it } from "vitest";
import { buildPlist, desiredPlist, plistHash } from "../../src/install/plist.js";

const base = {
  label: "com.example.wa",
  nodePath: "/opt/homebrew/bin/node",
  cliEntry: "/pkg/dist/cli/main.js",
  stateDir: "/state/.wa-agent",
  pathDirs: ["/opt/homebrew/bin", "/usr/bin", "/opt/homebrew/bin"],
};

describe("buildPlist", () => {
  it("Given the options then the output matches the snapshot", () => {
    expect(buildPlist(base)).toMatchInlineSnapshot(`
      "<?xml version="1.0" encoding="UTF-8"?>
      <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
      <plist version="1.0">
      <dict>
        <key>Label</key>
        <string>com.example.wa</string>
        <key>ProgramArguments</key>
        <array>
          <string>/opt/homebrew/bin/node</string>
          <string>/pkg/dist/cli/main.js</string>
          <string>daemon</string>
          <string>run</string>
        </array>
        <key>EnvironmentVariables</key>
        <dict>
          <key>PATH</key>
          <string>/opt/homebrew/bin:/usr/bin</string>
        </dict>
        <key>RunAtLoad</key>
        <true/>
        <key>KeepAlive</key>
        <dict>
          <key>SuccessfulExit</key>
          <false/>
        </dict>
        <key>ThrottleInterval</key>
        <integer>10</integer>
        <key>ProcessType</key>
        <string>Background</string>
        <key>WorkingDirectory</key>
        <string>/state/.wa-agent</string>
        <key>StandardOutPath</key>
        <string>/state/.wa-agent/launchd.out.log</string>
        <key>StandardErrorPath</key>
        <string>/state/.wa-agent/launchd.err.log</string>
      </dict>
      </plist>
      "
    `);
  });

  it("Given a custom home then WA_AGENT_HOME is in the environment and the hash changes", () => {
    const withHome = buildPlist({ ...base, customHome: "/x" });
    expect(withHome).toContain("<key>WA_AGENT_HOME</key>");
    expect(plistHash(withHome)).not.toBe(plistHash(buildPlist(base)));
  });

  it("Given XML metacharacters in a path then they are escaped", () => {
    expect(buildPlist({ ...base, stateDir: "/a&b/<c>" })).toContain("/a&amp;b/&lt;c&gt;");
  });

  it("Given the same options then the output is deterministic", () => {
    expect(buildPlist(base)).toBe(buildPlist({ ...base }));
  });
});

describe("desiredPlist PATH order", () => {
  it("Given a user-writable claude directory, when building the PATH, then the system directories come before it", () => {
    const { content } = desiredPlist(
      {
        nodePath: "/opt/homebrew/bin/node",
        claudePath: "/Users/me/.local/bin/claude",
        cliEntry: "/pkg/dist/cli/main.js",
        stateDir: "/state/.wa-agent",
        launchAgentsDir: "/Users/me/Library/LaunchAgents",
        customHome: false,
      } as unknown as Parameters<typeof desiredPlist>[0],
      "com.example.wa",
    );

    const value = /<key>PATH<\/key>\s*<string>([^<]*)<\/string>/.exec(content)?.[1] ?? "";
    const dirs = value.split(":");
    expect(dirs.indexOf("/usr/bin")).toBeGreaterThanOrEqual(0);
    expect(dirs.indexOf("/usr/bin")).toBeLessThan(dirs.indexOf("/Users/me/.local/bin"));
    expect(dirs.indexOf("/bin")).toBeLessThan(dirs.indexOf("/Users/me/.local/bin"));
    expect(dirs).toContain("/opt/homebrew/bin");
  });
});
