import type { Command } from "commander";
import { childProcessEnv, loadState, type PanelState } from "../../config/index.js";
import { createOnceToken, ONCE_LINK_TTL_MS } from "../../main/index.js";
import type { CliDeps } from "../deps.js";

function openerFor(platform: NodeJS.Platform): string {
  if (platform === "darwin") return "open";
  if (platform === "linux") return "xdg-open";
  throw new Error(`Opening the browser is not supported on ${platform}. Use: wa-panel open --print`);
}

/** Bridges to the Windows browser, then the Linux opener, tried in this order inside WSL. */
const WSL_OPENERS = ["wslview", "explorer.exe", "xdg-open"] as const;
/** `explorer.exe` exits with 1 even when it handed the URL to the browser. */
const EXPLORER_OK_CODES: ReadonlySet<number> = new Set([0, 1]);

function isMissingProgram(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "ENOENT";
}

/** Tries each opener that exists; resolves with the one that worked, or null when none did. */
async function openInWsl(deps: CliDeps, url: string): Promise<string | null> {
  for (const opener of WSL_OPENERS) {
    let code: number;
    try {
      code = await deps.runner(opener, [url], childProcessEnv({}));
    } catch (error) {
      if (isMissingProgram(error)) continue;
      throw error;
    }
    if (code === 0 || (opener === "explorer.exe" && EXPLORER_OK_CODES.has(code))) return opener;
  }
  return null;
}

/** A sign-in URL for another device: the remote address and a one-time token, never the owner token. */
function onceUrlOf(state: PanelState): string {
  const host = state.config.remoteHosts[0];
  if (host === undefined) {
    throw new Error("No remote address is configured. Run: wa-panel remote set <host[:port]>");
  }
  const token = createOnceToken(state.ownerToken, Date.now());
  return `https://${host}/auth?once=${encodeURIComponent(token)}`;
}

export function registerOpen(program: Command, deps: CliDeps): void {
  program
    .command("open")
    .description("Open the panel in the browser, signed in as the owner")
    .option("--print", "print the sign-in URL instead of opening it (the URL contains the owner token)")
    .option(
      "--once",
      `with --print: a link for the remote address that works once, for ${ONCE_LINK_TTL_MS / 60_000} minutes`,
    )
    .action(async (options: { print?: boolean; once?: boolean }) => {
      if (options.once && !options.print) throw new Error("--once only works together with --print.");
      const state = loadState(deps.environment);
      if (options.once) {
        deps.io.out(onceUrlOf(state));
        return;
      }
      const url = `${state.panelUrl}/auth?token=${encodeURIComponent(state.ownerToken)}`;
      if (!options.print && deps.environment.wsl === true && deps.platform === "linux") {
        // Inside WSL the URL is an argument of a Windows program, so the process list of Windows would show it:
        // the one-time link (it works once, on loopback too) keeps the owner token out of it.
        const onceUrl = `${state.panelUrl}/auth?once=${encodeURIComponent(createOnceToken(state.ownerToken, Date.now()))}`;
        const opener = await openInWsl(deps, onceUrl);
        if (opener === null) {
          throw new Error(
            `No program could open the browser (tried ${WSL_OPENERS.join(", ")}). Try: wa-panel open --print`,
          );
        }
        deps.io.out(`Opened ${state.panelUrl} in your browser.`);
        return;
      }
      if (options.print) {
        deps.io.out(url);
        return;
      }
      const code = await deps.runner(openerFor(deps.platform), [url], childProcessEnv({}));
      if (code !== 0)
        throw new Error(`The browser did not open (exit code ${code}). Try: wa-panel open --print`);
      deps.io.out(`Opened ${state.panelUrl} in your browser.`);
    });
}
