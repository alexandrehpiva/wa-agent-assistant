import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MCP_HTTP_TOKEN_FILE, prepareHttpAuth } from "../../src/mcp/http-token.js";
import { parseMcpArgs } from "../../src/mcp/main.js";

let stateDir: string;
beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "wa-token-"));
});
afterEach(() => rmSync(stateDir, { recursive: true, force: true }));

const tokenPath = () => join(stateDir, MCP_HTTP_TOKEN_FILE);

describe("MCP HTTP token (M4)", () => {
  it("given no env token and no opt-out, when preparing, then a random 0600 token is created and used", () => {
    const auth = prepareHttpAuth({ stateDir, env: {}, noToken: false, stderrIsTty: true });
    expect(auth.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(readFileSync(tokenPath(), "utf8").trim()).toBe(auth.token);
    expect(statSync(tokenPath()).mode & 0o777).toBe(0o600);
  });

  it("given a fresh token and an interactive terminal, when announcing, then the token is printed once on its own line with the file path", () => {
    const auth = prepareHttpAuth({ stateDir, env: {}, noToken: false, stderrIsTty: true });
    const lines = auth.announce;
    expect(lines.filter((l) => l === auth.token)).toHaveLength(1);
    expect(lines.join("\n")).toContain(tokenPath());
  });

  it("given a fresh token but stderr is not a terminal (logs/capture), when announcing, then the token is NOT printed, only its path", () => {
    const auth = prepareHttpAuth({ stateDir, env: {}, noToken: false, stderrIsTty: false });
    expect(auth.announce.join("\n")).not.toContain(auth.token as string);
    expect(auth.announce.join("\n")).toContain(tokenPath());
  });

  it("given an existing token file, when preparing again, then it is reused and not printed", () => {
    const first = prepareHttpAuth({ stateDir, env: {}, noToken: false, stderrIsTty: true });
    const second = prepareHttpAuth({ stateDir, env: {}, noToken: false, stderrIsTty: true });
    expect(second.token).toBe(first.token);
    expect(second.announce.join("\n")).not.toContain(first.token as string);
    expect(second.announce.join("\n")).toContain(tokenPath());
  });

  it("given a token file with loose permissions, when preparing, then the mode is tightened to 0600", () => {
    writeFileSync(tokenPath(), `${"a".repeat(43)}\n`, { mode: 0o644 });
    prepareHttpAuth({ stateDir, env: {}, noToken: false, stderrIsTty: false });
    expect(statSync(tokenPath()).mode & 0o777).toBe(0o600);
  });

  it("given a too-short token file, when preparing, then a new strong token replaces it", () => {
    writeFileSync(tokenPath(), "short\n", { mode: 0o600 });
    const auth = prepareHttpAuth({ stateDir, env: {}, noToken: false, stderrIsTty: false });
    expect(auth.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("given WA_MCP_TOKEN in the environment, when preparing, then it is used and no file is written", () => {
    const auth = prepareHttpAuth({
      stateDir,
      env: { WA_MCP_TOKEN: "from-env-token-0123456789abcdef" },
      noToken: false,
      stderrIsTty: true,
    });
    expect(auth.token).toBe("from-env-token-0123456789abcdef");
    expect(() => statSync(tokenPath())).toThrow();
    expect(auth.announce.join("\n")).not.toContain("from-env-token-0123456789abcdef");
  });

  it("given a WA_MCP_TOKEN shorter than the minimum, when preparing, then it refuses instead of accepting a guessable token", () => {
    for (const short of ["a", "from-env-token", "x".repeat(23)]) {
      expect(() =>
        prepareHttpAuth({ stateDir, env: { WA_MCP_TOKEN: short }, noToken: false, stderrIsTty: true }),
      ).toThrow(/WA_MCP_TOKEN is too short/);
    }
    expect(() => statSync(tokenPath())).toThrow();
  });

  it("given --no-token, when preparing, then there is no token and a loud warning", () => {
    const auth = prepareHttpAuth({
      stateDir,
      env: { WA_MCP_TOKEN: "ignored" },
      noToken: true,
      stderrIsTty: true,
    });
    expect(auth.token).toBeUndefined();
    expect(auth.announce.join("\n")).toMatch(/WARNING.*disables authentication/i);
    expect(() => statSync(tokenPath())).toThrow();
  });
});

describe("wa-mcp arguments", () => {
  it("given --no-token with --http, when parsing, then noToken is set; without --http it is an error", () => {
    expect(parseMcpArgs(["--http", "--no-token"])).toMatchObject({ http: true, noToken: true });
    expect(parseMcpArgs(["--http"])).toMatchObject({ noToken: false });
    expect(() => parseMcpArgs(["--no-token"])).toThrow(/--http/);
  });
});
