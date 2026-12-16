/**
 * `wa totp setup` and `wa totp status`. The user runs the setup in their own terminal: without a TTY the
 * command refuses (an agent tool's output would end up in a transcript). The seed is generated here, shown
 * ONCE (QR, base32 text and URI), confirmed with a code and only then written to the Keychain. It never goes to
 * chat, logs, the audit log, argv or any file. Dependencies are injected (`createTotpRegistrar`): the
 * integrator wires the real Keychain, the state store (`agent_totp_state`) and the line prompt.
 */
import type { Command } from "commander";
import { t } from "../../i18n/index.js";
import type { SeedKeychain } from "../../secrets/keychain.js";
import { base32Encode, buildOtpauthUri, generateSeed, matchTotp } from "../../secrets/totp.js";
import { TotpGate, type TotpStateStore } from "../../secrets/totp-gate.js";
import { type CliContext, CommandFailure, UsageError } from "../context.js";
import { renderKeyValues } from "../render.js";

export interface TotpCliDeps {
  keychain: SeedKeychain;
  /** Opened only when a subcommand needs it (the assistant file may not exist yet). */
  stateStore: () => TotpStateStore;
  /** Reads a line typed by the user (only called when the terminal is interactive). */
  prompt: (question: string) => Promise<string>;
  /** Warning to show after the seed is written (`null` on the Keychain, where nothing is added). */
  storageNotice?: () => string | null;
}

const SETUP_ATTEMPTS = 3;

async function renderTerminalQr(uri: string): Promise<string> {
  const { default: QRCode } = await import("qrcode");
  return QRCode.toString(uri, { type: "terminal", small: true });
}

export function createTotpRegistrar(deps: TotpCliDeps): (program: Command, ctx: CliContext) => void {
  /** The file backend is the one that has a storage notice; the Keychain texts stay byte for byte as they were. */
  const fileBacked = (): boolean => (deps.storageNotice?.() ?? null) !== null;
  return (program, ctx) => {
    const totp = program.command("totp").description(t("cliCore.totp.totpDesc"));

    ctx.action(
      totp
        .command("setup")
        .description(t("cliCore.totp.setupDesc"))
        .option("--force", t("cliCore.totp.setupForceOpt"))
        .addHelpText("after", t("cliCore.totp.setupHelp")),
      async (call) => {
        if (!ctx.deps.io.interactive) {
          throw new UsageError(t("cliCore.totp.setupNeedsTerminal"), t("cliCore.totp.setupRunYourself"));
        }
        const store = deps.stateStore();
        const gate = new TotpGate({ keychain: deps.keychain, store, clock: () => ctx.now() });
        const enrolled = store.load().enrolledAt !== null || deps.keychain.exists();
        if (enrolled) {
          if (!call.opts.force) {
            throw new UsageError(t("cliCore.totp.alreadyEnrolled"), t("cliCore.totp.useForce"));
          }
          if (!(await ctx.deps.io.confirm(t("cliCore.totp.replaceConfirm"))))
            throw new UsageError(t("cliCore.totp.aborted"));
        }
        const seed = generateSeed();
        try {
          const uri = buildOtpauthUri(seed);
          ctx.print(t("cliCore.totp.scanQr"));
          ctx.print(await renderTerminalQr(uri));
          ctx.print(t("cliCore.totp.typeKey", { key: base32Encode(seed) }));
          ctx.print(t("cliCore.totp.otpauthUri", { uri }));
          ctx.print(t("cliCore.totp.shownOnce"));
          let confirmed: { counter: number } | null = null;
          for (let attempt = 1; attempt <= SETUP_ATTEMPTS && !confirmed; attempt++) {
            const typed = await deps.prompt(t("cliCore.totp.typeCode"));
            confirmed = matchTotp(seed, typed, ctx.now());
            if (!confirmed) ctx.warn(t("cliCore.totp.codeNoMatch"));
          }
          if (!confirmed) {
            throw new CommandFailure(t("cliCore.totp.notStoredMismatch"), t("cliCore.totp.rerunSetup"));
          }
          try {
            deps.keychain.write(seed);
          } catch {
            throw new CommandFailure(
              t(fileBacked() ? "cliCore.totp.keychainFailedFile" : "cliCore.totp.keychainFailed"),
              t("cliCore.totp.rerunSetupNewQr"),
            );
          }
          const notice = deps.storageNotice?.();
          if (notice) ctx.warn(notice);
          gate.markEnrolled(ctx.now(), confirmed.counter);
          ctx.print(t(fileBacked() ? "cliCore.totp.enrolledFile" : "cliCore.totp.enrolled"));
        } finally {
          seed.fill(0);
        }
      },
    );

    ctx.action(totp.command("unlock").description(t("cliCore.totp.unlockDesc")), async () => {
      const gate = new TotpGate({
        keychain: deps.keychain,
        store: deps.stateStore(),
        clock: () => ctx.now(),
      });
      gate.unlock();
      ctx.print(t("cliCore.totp.unlocked"));
    });

    ctx.action(totp.command("reset").description(t("cliCore.totp.resetDesc")), async () => {
      if (!ctx.deps.io.interactive) {
        throw new UsageError(t("cliCore.totp.resetNeedsTerminal"));
      }
      if (!(await ctx.deps.io.confirm(t("cliCore.totp.resetConfirm"))))
        throw new UsageError(t("cliCore.totp.aborted"));
      deps.keychain.remove();
      new TotpGate({ keychain: deps.keychain, store: deps.stateStore(), clock: () => ctx.now() }).reset();
      ctx.print(t("cliCore.totp.resetDone"));
    });

    ctx.action(totp.command("status").description(t("cliCore.totp.statusDesc")), async (call) => {
      const store = deps.stateStore();
      const gate = new TotpGate({ keychain: deps.keychain, store, clock: () => ctx.now() });
      const status = gate.status();
      const data = {
        enrolled: status.enrolled,
        lastAcceptedAt: status.lastOkAt,
        locked: status.lockedUntil !== null,
        lockedUntil: status.lockedUntil,
        failedAttempts: status.failedCount,
      };
      await ctx.emit(call, data, () =>
        renderKeyValues([
          [
            t("cliCore.totp.enrolledLabel"),
            status.enrolled ? t("cliCore.totp.yes") : t("cliCore.totp.enrolledNo"),
          ],
          [
            t("cliCore.totp.lastAcceptedLabel"),
            status.lastOkAt ? new Date(status.lastOkAt).toISOString() : null,
          ],
          [
            t("cliCore.totp.lockedLabel"),
            status.lockedUntil === null
              ? t("cliCore.totp.lockedNo")
              : t("cliCore.totp.lockedUntil", { time: new Date(status.lockedUntil).toISOString() }),
          ],
          [t("cliCore.totp.wrongCodesLabel"), status.failedCount],
        ]),
      );
    });
  };
}
