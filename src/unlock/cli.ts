/**
 * `wa unlock grant|list|revoke` commands (grant from the Mac). They talk to the daemon through the
 * `unlockOwnerGrant`, `unlockOwnerList` and `unlockOwnerRevoke` routes (`DaemonClient.callModule`, `cli` actor).
 * The human-gate dialog appears on the Mac when the daemon receives `unlockGrant`; this file never asks for or
 * prints a code or secret. The routes and the actor live on the daemon side (integrator).
 */
import type { Command } from "commander";
import { type CliContext, UsageError } from "../cli/context.js";
import { relativeTime, renderTable, stripControl } from "../cli/render.js";
import type { UnlockRecord, UnlockTargetKind } from "../core/agent-ports.js";
import { WaError } from "../core/types.js";
import { GRANTABLE_RUN_KINDS, SESSION_ID_PATTERN } from "./service.js";

interface ModuleCaller {
  callModule<T>(method: string, input: unknown): Promise<T>;
}

async function callRoute<T>(ctx: CliContext, method: string, input: unknown): Promise<T> {
  const api = (await ctx.api()) as unknown as Partial<ModuleCaller>;
  if (typeof api.callModule !== "function") {
    throw new WaError("UNSUPPORTED", "This client cannot reach the assistant modules.");
  }
  return api.callModule<T>(method, input);
}

const UNIT_SECONDS: Readonly<Record<string, number>> = { m: 60, h: 3600, d: 86_400 };

/** `30m`, `24h`, `7d` in seconds. */
export function parseExpiry(text: string): number {
  const match = /^(\d{1,6})([mhd])$/.exec(text.trim());
  if (!match)
    throw new UsageError(`Invalid --expires "${text}".`, "Use a number and a unit: 30m, 24h or 7d.");
  const unit = UNIT_SECONDS[match[2] as string] as number;
  return Number(match[1]) * unit;
}

/** `CliContext.action` turns a missing optional argument into "undefined" (String(undefined)). */
function optionalArg(call: { args: string[] }, index: number): string | undefined {
  const value = call.args[index];
  return value === undefined || value === "" || value === "undefined" ? undefined : value;
}

interface GrantTarget {
  targetKind: UnlockTargetKind;
  targetId: string;
}

/** `--kind` picks the kind; otherwise a UUID is a session and any other id is a routine. */
export function resolveGrantTarget(arg: string | undefined, kind: string | undefined): GrantTarget {
  if (kind !== undefined) {
    if (arg !== undefined) throw new UsageError("Give either a target or --kind, not both.");
    if (!(GRANTABLE_RUN_KINDS as readonly string[]).includes(kind)) {
      throw new UsageError(`--kind must be one of: ${GRANTABLE_RUN_KINDS.join(", ")}.`);
    }
    return { targetKind: "run_kind", targetId: kind };
  }
  if (arg === undefined) throw new UsageError("Give a session id, a routine id or --kind <kind>.");
  return SESSION_ID_PATTERN.test(arg)
    ? { targetKind: "session", targetId: arg.toLowerCase() }
    : { targetKind: "routine", targetId: arg };
}

function unlockTable(rows: UnlockRecord[], now: number): string {
  if (rows.length === 0) return "(nothing is unlocked)";
  return renderTable(rows, [
    { header: "id", value: (r) => r.id },
    { header: "target", value: (r) => `${r.targetKind}:${stripControl(r.targetId)}`, max: 48 },
    { header: "granted", value: (r) => relativeTime(r.grantedAt, now) },
    { header: "expires", value: (r) => (r.expiresAt === null ? "never" : relativeTime(r.expiresAt, now)) },
    { header: "channel", value: (r) => r.grantChannel },
  ]);
}

export function registerUnlockCli(program: Command, ctx: CliContext): void {
  const unlock = program
    .command("unlock")
    .description("Choose when a session may run without permission questions (owner only)");
  unlock.addHelpText(
    "after",
    `
An unlock lets ONE target (a session, a routine, or all runs of a kind) run with no permission check at
all. It is never inherited by forks, sub-delegations or runs the assistant wakes, and the main assistant
conversation can never be unlocked. Granting opens a confirmation dialog on this Mac. Revoking needs no
confirmation and stops the target's running process.

Examples:
  $ wa unlock grant 8f3c1d2e-0000-4000-8000-000000000000 --expires 24h
  $ wa unlock grant --kind delegated
  $ wa unlock list
  $ wa unlock revoke 8f3c1d2e-0000-4000-8000-000000000000
  $ wa unlock revoke --all`,
  );

  ctx.action(
    unlock
      .command("grant")
      .description("Unlock a session, a routine or a run kind (confirmation dialog on this Mac)")
      .argument("[target]", "session id (UUID) or routine id")
      .option("--kind <kind>", `unlock every run of a kind (${GRANTABLE_RUN_KINDS.join(", ")})`)
      .option("--expires <duration>", "30m, 24h or 7d (default: until revoked)"),
    async (call) => {
      const target = resolveGrantTarget(optionalArg(call, 0), call.opts.kind as string | undefined);
      const expiresInSec = call.opts.expires === undefined ? null : parseExpiry(String(call.opts.expires));
      const out = await callRoute<{ record: UnlockRecord; marker: string }>(ctx, "unlockOwnerGrant", {
        ...target,
        expiresInSec,
      });
      await ctx.emit(call, out, () => `${stripControl(out.marker)}: unlocked (id ${out.record.id}).`);
    },
  );

  ctx.action(unlock.command("list").description("Show what is unlocked right now"), async (call) => {
    const out = await callRoute<{ unlocks: UnlockRecord[] }>(ctx, "unlockOwnerList", {});
    await ctx.emit(call, out, () => unlockTable(out.unlocks, ctx.now()));
  });

  ctx.action(
    unlock
      .command("revoke")
      .description("Take an unlock away and stop the target's running process (no confirmation needed)")
      .argument("[ref]", "unlock id or target id")
      .option("--all", "revoke every active unlock"),
    async (call) => {
      const all = Boolean(call.opts.all);
      const ref = optionalArg(call, 0);
      if (all === (ref !== undefined)) throw new UsageError("Give an unlock id or target id, or --all.");
      const out = await callRoute<{ revoked: number }>(
        ctx,
        "unlockOwnerRevoke",
        all ? { all: true } : { ref },
      );
      await ctx.emit(call, out, () =>
        out.revoked === 0
          ? "Nothing matched."
          : `Revoked ${out.revoked} unlock${out.revoked === 1 ? "" : "s"}.`,
      );
    },
  );
}
