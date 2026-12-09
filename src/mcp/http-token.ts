/**
 * Authentication of the `wa-mcp` HTTP transport: by default a random token (32 bytes) stored in
 * `<state>/mcp-http.token` (0600). Loopback HTTP is the only channel of the project that crosses the OS user
 * boundary; without a token, any local process (another user's, or a development server making server-side
 * calls) could read the whole history. Turning it off requires `--no-token`, with a warning.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EnvKey, readEnv } from "../core/env.js";

export const MCP_HTTP_TOKEN_FILE = "mcp-http.token";
const TOKEN_BYTES = 32;
/** Smallest accepted size of a token reused from the file (a shorter one is regenerated). */
const MIN_TOKEN_LENGTH = 32;

export interface HttpAuthOptions {
  stateDir: string;
  env: NodeJS.ProcessEnv;
  /** `--no-token`: turns authentication off (explicit opt-out). */
  noToken: boolean;
  /** Whether stderr is a terminal: only then is a freshly created token printed (never into a captured log). */
  stderrIsTty: boolean;
}

export interface HttpAuth {
  /** Token required in `Authorization: Bearer`; `undefined` only with `--no-token`. */
  token: string | undefined;
  /** Lines for stderr. The token appears, alone on a line, only when it was just created and stderr is a terminal. */
  announce: string[];
}

function readExistingToken(path: string): string | null {
  try {
    chmodSync(path, 0o600);
    const token = readFileSync(path, "utf8").trim();
    return token.length >= MIN_TOKEN_LENGTH ? token : null;
  } catch {
    return null;
  }
}

/** Minimum size of a token pinned by `WA_MCP_TOKEN` (a generated one has 43). */
export const MIN_ENV_TOKEN_LENGTH = 24;

export function prepareHttpAuth(options: HttpAuthOptions): HttpAuth {
  if (options.noToken) {
    return {
      token: undefined,
      announce: [
        "WARNING: --no-token disables authentication. ANY local process can read your WhatsApp history and,",
        "in policy mode send, trigger the allowed sends through this port. Use it only on a single-user machine.",
      ],
    };
  }
  const fromEnv = readEnv(EnvKey.McpToken, options.env);
  if (fromEnv !== undefined && fromEnv !== "" && fromEnv.length < MIN_ENV_TOKEN_LENGTH) {
    throw new Error(
      `WA_MCP_TOKEN is too short (${fromEnv.length} characters). Use at least ${MIN_ENV_TOKEN_LENGTH}, for example \`openssl rand -base64 32\`, or unset it to get a generated token.`,
    );
  }
  if (fromEnv) return { token: fromEnv, announce: ["bearer token required (from WA_MCP_TOKEN)"] };

  const path = join(options.stateDir, MCP_HTTP_TOKEN_FILE);
  const existing = readExistingToken(path);
  if (existing) {
    return { token: existing, announce: [`bearer token required; the token is in ${path} (0600)`] };
  }
  mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
  const token = randomBytes(TOKEN_BYTES).toString("base64url");
  writeFileSync(path, `${token}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  const announce = [`bearer token required; a new token was saved in ${path} (0600)`];
  if (options.stderrIsTty) {
    announce.push(
      "Send it as `Authorization: Bearer <token>`. It is shown only now, on the next line (not logged anywhere):",
      token,
    );
  } else {
    announce.push(
      "Read it from that file to configure your client (it is not printed because stderr is not a terminal).",
    );
  }
  return { token, announce };
}
