import type { Command } from "commander";
import { type CliContext, CommandFailure } from "../context.js";
import { type DoctorCheck, runDoctor } from "../doctor.js";
import { parsePositiveInt } from "../parse.js";
import { relativeTime, renderKeyValues, renderQr } from "../render.js";
import { registerDoctorAccept } from "./doctor-accept.js";

const STATUS_ICON = { ok: "ok  ", warn: "warn", fail: "FAIL" } as const;

function renderChecks(checks: DoctorCheck[]): string {
  return checks
    .map((c) => `[${STATUS_ICON[c.status]}] ${c.name}: ${c.detail}${c.fix ? `\n       -> ${c.fix}` : ""}`)
    .join("\n");
}

export function registerSession(program: Command, ctx: CliContext): void {
  ctx.action(
    program
      .command("status")
      .description("Show the connection state, account and active policy mode")
      .addHelpText("after", "\nExamples:\n  $ wa status\n  $ wa status --json"),
    async (call) => {
      const api = await ctx.api();
      const s = await api.status();
      await ctx.emit(call, s, () =>
        renderKeyValues([
          ["State", s.state],
          [
            "Account",
            s.accountPhone ? `${s.accountPhone}${s.accountName ? ` (${s.accountName})` : ""}` : null,
          ],
          ["Policy mode", `${s.mode}${s.dryRun ? " (dry-run)" : ""}`],
          ["Last connected", s.lastConnectedAt ? relativeTime(s.lastConnectedAt, ctx.now()) : null],
          ["Messages stored", s.messageCount],
          ["Version", s.version],
          ...(s.loginPending ? ([["Login", "pending: run `wa login`"]] as [string, string][]) : []),
        ]),
      );
    },
  );

  ctx.action(
    program
      .command("login")
      .description("Link this machine to WhatsApp: shows a QR code to scan (or a pairing code with --phone)")
      .option("--phone <number>", "get an 8-character pairing code for this number instead of a QR")
      .option("--no-wait", "print the QR/code and return without waiting for the scan")
      .option("--timeout <seconds>", "how long to wait for the scan", "120")
      .addHelpText(
        "after",
        `
On your phone: WhatsApp > Settings > Linked devices > Link a device.

Examples:
  $ wa login
  $ wa login --phone 5511999999999
  $ wa login --json            # machine-readable, does not wait`,
      ),
    async (call) => {
      const api = await ctx.api();
      const phone = call.opts.phone as string | undefined;
      const login = await api.login(phone ? { phone } : undefined);
      if (call.json) {
        ctx.print(JSON.stringify(login, null, 2));
        return;
      }
      if (login.state === "connected") {
        ctx.print("Already connected.");
        return;
      }
      ctx.print(login.message);
      if (login.pairingCode)
        ctx.print(
          `\nPairing code: ${login.pairingCode}\nEnter it in WhatsApp > Linked devices > Link with phone number instead.`,
        );
      else ctx.print(`\n${await renderQr(login)}`);
      if (call.opts.wait === false) return;

      const deadline = ctx.now() + parsePositiveInt(String(call.opts.timeout), "--timeout") * 1000;
      let lastQr = login.qr;
      while (ctx.now() < deadline) {
        await ctx.deps.sleep(2000);
        const status = await api.status();
        if (status.state === "connected") {
          ctx.print(`\nConnected as ${status.accountPhone ?? "your account"}.`);
          return;
        }
        if (status.state === "awaiting_login" && !phone) {
          const refreshed = await api.login();
          if (refreshed.qr && refreshed.qr !== lastQr) {
            lastQr = refreshed.qr;
            ctx.print(`\nThe QR code was refreshed:\n${await renderQr(refreshed)}`);
          }
        }
      }
      throw new CommandFailure("Timed out waiting for the QR scan.", "Run `wa login` again.");
    },
  );

  ctx.action(
    program
      .command("logout")
      .description("Unlink this device from your WhatsApp account (destructive)")
      .option("-y, --yes", "skip the confirmation prompt")
      .option("--purge-data", "also erase local chats, contacts, groups and messages (the audit log is kept)")
      .addHelpText(
        "after",
        "\nA new QR scan is needed afterwards. Stored original messages are always erased; chat history stays unless --purge-data is given. Only you can run this: agents (MCP) are denied.\n\nExamples:\n  $ wa logout --yes\n  $ wa logout --yes --purge-data",
      ),
    async (call) => {
      const purgeData = call.opts.purgeData === true;
      await ctx.confirmDestructive(
        call,
        purgeData
          ? "Unlink this device AND erase all local chats and messages?"
          : "Unlink this device and end the WhatsApp session?",
      );
      const api = await ctx.api();
      const result = await api.logout(purgeData ? { purgeData: true } : undefined);
      await ctx.emit(call, result, () =>
        purgeData
          ? "Logged out; local chats and messages were erased. Run `wa login` to link again."
          : "Logged out. Run `wa login` to link again.",
      );
    },
  );

  const doctor = program
    .command("doctor")
    .description("Check Node version, state directory permissions, daemon and session");
  registerDoctorAccept(doctor, ctx);
  ctx.action(doctor, async (call) => {
    const checks = await runDoctor(ctx.deps.doctorEnv);
    await ctx.emit(call, checks, () => renderChecks(checks));
    if (checks.some((c) => c.status === "fail"))
      throw new CommandFailure("Some checks failed.", "Follow the arrows above.");
  });
}
