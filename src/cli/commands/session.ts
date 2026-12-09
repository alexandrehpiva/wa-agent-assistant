import type { Command } from "commander";
import { t } from "../../i18n/index.js";
import { type CliContext, CommandFailure } from "../context.js";
import { type DoctorCheck, runDoctor } from "../doctor.js";
import { parsePositiveInt } from "../parse.js";
import { relativeTime, renderKeyValues, renderQr } from "../render.js";
import { registerDoctorAccept } from "./doctor-accept.js";

function statusIcon(status: DoctorCheck["status"]): string {
  switch (status) {
    case "ok":
      return t("cliCore.session.statusOk");
    case "warn":
      return t("cliCore.session.statusWarn");
    case "fail":
      return t("cliCore.session.statusFail");
  }
}

function renderChecks(checks: DoctorCheck[]): string {
  return checks
    .map((c) => `[${statusIcon(c.status)}] ${c.name}: ${c.detail}${c.fix ? `\n       -> ${c.fix}` : ""}`)
    .join("\n");
}

export function registerSession(program: Command, ctx: CliContext): void {
  ctx.action(
    program
      .command("status")
      .description(t("cliCore.session.statusDesc"))
      .addHelpText("after", t("cliCore.session.statusHelp")),
    async (call) => {
      const api = await ctx.api();
      const s = await api.status();
      await ctx.emit(call, s, () =>
        renderKeyValues([
          [t("cliCore.session.stateLabel"), s.state],
          [
            t("cliCore.session.accountLabel"),
            s.accountPhone ? `${s.accountPhone}${s.accountName ? ` (${s.accountName})` : ""}` : null,
          ],
          [
            t("cliCore.session.policyModeLabel"),
            `${s.mode}${s.dryRun ? t("cliCore.session.dryRunSuffix") : ""}`,
          ],
          [
            t("cliCore.session.lastConnectedLabel"),
            s.lastConnectedAt ? relativeTime(s.lastConnectedAt, ctx.now()) : null,
          ],
          [t("cliCore.session.messagesStoredLabel"), s.messageCount],
          [t("cliCore.session.versionLabel"), s.version],
          ...(s.loginPending
            ? ([[t("cliCore.session.loginLabel"), t("cliCore.session.loginPending")]] as [string, string][])
            : []),
        ]),
      );
    },
  );

  ctx.action(
    program
      .command("login")
      .description(t("cliCore.session.loginDesc"))
      .option("--phone <number>", t("cliCore.session.phoneOpt"))
      .option("--no-wait", t("cliCore.session.noWaitOpt"))
      .option("--timeout <seconds>", t("cliCore.session.timeoutOpt"), "120")
      .addHelpText("after", t("cliCore.session.loginHelp")),
    async (call) => {
      const api = await ctx.api();
      const phone = call.opts.phone as string | undefined;
      const login = await api.login(phone ? { phone } : undefined);
      if (call.json) {
        ctx.print(JSON.stringify(login, null, 2));
        return;
      }
      if (login.state === "connected") {
        ctx.print(t("cliCore.session.alreadyConnected"));
        return;
      }
      ctx.print(login.message);
      if (login.pairingCode) ctx.print(t("cliCore.session.pairingCode", { code: login.pairingCode }));
      else ctx.print(`\n${await renderQr(login)}`);
      if (call.opts.wait === false) return;

      const deadline = ctx.now() + parsePositiveInt(String(call.opts.timeout), "--timeout") * 1000;
      let lastQr = login.qr;
      while (ctx.now() < deadline) {
        await ctx.deps.sleep(2000);
        const status = await api.status();
        if (status.state === "connected") {
          ctx.print(
            t("cliCore.session.connectedAs", {
              account: status.accountPhone ?? t("cliCore.session.yourAccount"),
            }),
          );
          return;
        }
        if (status.state === "awaiting_login" && !phone) {
          const refreshed = await api.login();
          if (refreshed.qr && refreshed.qr !== lastQr) {
            lastQr = refreshed.qr;
            ctx.print(t("cliCore.session.qrRefreshed", { qr: await renderQr(refreshed) }));
          }
        }
      }
      throw new CommandFailure(t("cliCore.session.timedOut"), t("cliCore.session.runLoginAgain"));
    },
  );

  ctx.action(
    program
      .command("logout")
      .description(t("cliCore.session.logoutDesc"))
      .option("-y, --yes", "skip the confirmation prompt")
      .option("--purge-data", t("cliCore.session.purgeOpt"))
      .addHelpText("after", t("cliCore.session.logoutHelp")),
    async (call) => {
      const purgeData = call.opts.purgeData === true;
      await ctx.confirmDestructive(
        call,
        purgeData ? t("cliCore.session.purgeConfirm") : t("cliCore.session.logoutConfirm"),
      );
      const api = await ctx.api();
      const result = await api.logout(purgeData ? { purgeData: true } : undefined);
      await ctx.emit(call, result, () =>
        purgeData ? t("cliCore.session.loggedOutPurged") : t("cliCore.session.loggedOut"),
      );
    },
  );

  const doctor = program.command("doctor").description(t("cliCore.session.doctorDesc"));
  registerDoctorAccept(doctor, ctx);
  ctx.action(doctor, async (call) => {
    const checks = await runDoctor(ctx.deps.doctorEnv);
    await ctx.emit(call, checks, () => renderChecks(checks));
    if (checks.some((c) => c.status === "fail"))
      throw new CommandFailure(t("cliCore.session.doctorFailed"), t("cliCore.session.followArrows"));
  });
}
