/**
 * Discovery of the optional subjects panel. `wa-panel setup` writes `<panel home>/agent.json` (mode 0600) with the
 * local address and the agent token. The file is read on every call, so installing, removing or restarting the panel
 * never needs a restart of the assistant. Anything missing or wrong fails closed with a plain message; the token is
 * never part of a message.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { EnvKey, processEnv, readEnv } from "../core/env.js";
import { WaError } from "../core/types.js";

export const PANEL_HOME_DIRNAME = ".wa-agent-panel";
export const PANEL_AGENT_FILE = "agent.json";

export const PANEL_NOT_INSTALLED_MESSAGE =
  "The subjects panel is not installed on this computer, so nothing was read or written. It is an optional add-on (the wa-agent-assistant-panel repository); install it and run `wa-panel setup`, then try again.";
export const PANEL_BAD_FILE_MESSAGE =
  "The subjects panel connection file is not valid, so nothing was read or written. Run `wa-panel setup` again to recreate it.";
export const PANEL_NOT_LOCAL_MESSAGE =
  "The subjects panel address is not on this computer (only http://127.0.0.1 or http://localhost is accepted), so nothing was read or written. Run `wa-panel setup` again to recreate the connection file.";

const LOCAL_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost"]);

const agentFileSchema = z.object({ url: z.string().min(1), token: z.string().min(1) });

/** Where the panel keeps its state: `WA_PANEL_HOME`, or `~/.wa-agent-panel`. */
export function panelHome(env: NodeJS.ProcessEnv = processEnv()): string {
  const configured = readEnv(EnvKey.PanelHome, env)?.trim();
  return configured ? configured : join(homedir(), PANEL_HOME_DIRNAME);
}

export interface PanelEndpoint {
  /** `http://127.0.0.1:<port>` or `http://localhost:<port>`, without a path. */
  readonly origin: string;
  /** Agent token (Bearer). Never logged, never put in a message. */
  readonly token: string;
}

function localOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WaError("UNSUPPORTED", PANEL_BAD_FILE_MESSAGE);
  }
  if (
    url.protocol !== "http:" ||
    !LOCAL_HOSTS.has(url.hostname) ||
    url.username !== "" ||
    url.password !== ""
  ) {
    throw new WaError("UNSUPPORTED", PANEL_NOT_LOCAL_MESSAGE);
  }
  return url.origin;
}

/** Reads and validates the connection file. Throws a `WaError` (`UNSUPPORTED`) when the panel cannot be used. */
export function loadPanelEndpoint(env: NodeJS.ProcessEnv = processEnv()): PanelEndpoint {
  let text: string;
  try {
    text = readFileSync(join(panelHome(env), PANEL_AGENT_FILE), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new WaError(
      "UNSUPPORTED",
      code === "ENOENT" || code === "ENOTDIR" ? PANEL_NOT_INSTALLED_MESSAGE : PANEL_BAD_FILE_MESSAGE,
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new WaError("UNSUPPORTED", PANEL_BAD_FILE_MESSAGE);
  }
  const parsed = agentFileSchema.safeParse(json);
  if (!parsed.success) throw new WaError("UNSUPPORTED", PANEL_BAD_FILE_MESSAGE);
  return { origin: localOrigin(parsed.data.url), token: parsed.data.token };
}
