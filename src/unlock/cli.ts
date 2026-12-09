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
import { t, tn } from "../i18n/index.js";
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
    throw new UsageError(t("unlockSecrets.cli.invalidExpires", { text }), t("unlockSecrets.cli.expiresHint"));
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
    if (arg !== undefined) throw new UsageError(t("unlockSecrets.cli.bothTargetAndKind"));
    if (!(GRANTABLE_RUN_KINDS as readonly string[]).includes(kind)) {
      throw new UsageError(t("unlockSecrets.cli.kindMustBeOneOf", { kinds: GRANTABLE_RUN_KINDS.join(", ") }));
    }
    return { targetKind: "run_kind", targetId: kind };
  }
  if (arg === undefined) throw new UsageError(t("unlockSecrets.cli.targetRequired"));
  return SESSION_ID_PATTERN.test(arg)
    ? { targetKind: "session", targetId: arg.toLowerCase() }
    : { targetKind: "routine", targetId: arg };
}

function unlockTable(rows: UnlockRecord[], now: number): string {
  if (rows.length === 0) return t("unlockSecrets.cli.table.empty");
  return renderTable(rows, [
    { header: "id", value: (r) => r.id },
    {
      header: t("unlockSecrets.cli.table.target"),
      value: (r) => `${r.targetKind}:${stripControl(r.targetId)}`,
      max: 48,
    },
    { header: t("unlockSecrets.cli.table.granted"), value: (r) => relativeTime(r.grantedAt, now) },
    {
      header: t("unlockSecrets.cli.table.expires"),
      value: (r) =>
        r.expiresAt === null ? t("unlockSecrets.cli.table.never") : relativeTime(r.expiresAt, now),
    },
    { header: t("unlockSecrets.cli.table.channel"), value: (r) => r.grantChannel },
  ]);
}

export function registerUnlockCli(program: Command, ctx: CliContext): void {
  const unlock = program.command("unlock").description(t("unlockSecrets.cli.unlockDescription"));
  unlock.addHelpText("after", t("unlockSecrets.cli.helpAfter"));

  ctx.action(
    unlock
      .command("grant")
      .description(t("unlockSecrets.cli.grantDescription"))
      .argument("[target]", t("unlockSecrets.cli.grantTargetArg"))
      .option(
        "--kind <kind>",
        t("unlockSecrets.cli.grantKindOption", { kinds: GRANTABLE_RUN_KINDS.join(", ") }),
      )
      .option("--expires <duration>", t("unlockSecrets.cli.grantExpiresOption")),
    async (call) => {
      const target = resolveGrantTarget(optionalArg(call, 0), call.opts.kind as string | undefined);
      const expiresInSec = call.opts.expires === undefined ? null : parseExpiry(String(call.opts.expires));
      const out = await callRoute<{ record: UnlockRecord; marker: string }>(ctx, "unlockOwnerGrant", {
        ...target,
        expiresInSec,
      });
      await ctx.emit(call, out, () =>
        t("unlockSecrets.cli.granted", { marker: stripControl(out.marker), id: out.record.id }),
      );
    },
  );

  ctx.action(unlock.command("list").description(t("unlockSecrets.cli.listDescription")), async (call) => {
    const out = await callRoute<{ unlocks: UnlockRecord[] }>(ctx, "unlockOwnerList", {});
    await ctx.emit(call, out, () => unlockTable(out.unlocks, ctx.now()));
  });

  ctx.action(
    unlock
      .command("revoke")
      .description(t("unlockSecrets.cli.revokeDescription"))
      .argument("[ref]", t("unlockSecrets.cli.revokeRefArg"))
      .option("--all", t("unlockSecrets.cli.revokeAllOption")),
    async (call) => {
      const all = Boolean(call.opts.all);
      const ref = optionalArg(call, 0);
      if (all === (ref !== undefined)) throw new UsageError(t("unlockSecrets.cli.revokeNeedsTarget"));
      const out = await callRoute<{ revoked: number }>(
        ctx,
        "unlockOwnerRevoke",
        all ? { all: true } : { ref },
      );
      await ctx.emit(call, out, () =>
        out.revoked === 0
          ? t("unlockSecrets.cli.nothingMatched")
          : tn("unlockSecrets.cli.revoked", out.revoked),
      );
    },
  );
}
