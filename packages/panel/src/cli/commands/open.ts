import type { Command } from "commander";
import { childProcessEnv, loadState, type PanelState } from "../../config/index.js";
import { createOnceToken, ONCE_LINK_TTL_MS } from "../../main/index.js";
import type { CliDeps } from "../deps.js";

function openerFor(platform: NodeJS.Platform): string {
  if (platform === "darwin") return "open";
  if (platform === "linux") return "xdg-open";
  throw new Error(`Opening the browser is not supported on ${platform}. Use: wa-panel open --print`);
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
