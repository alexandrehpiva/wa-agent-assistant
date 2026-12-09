/**
 * `wa totp setup` and `wa totp status`. The user runs the setup in their own terminal: without a TTY the
 * command refuses (an agent tool's output would end up in a transcript). The seed is generated here, shown
 * ONCE (QR, base32 text and URI), confirmed with a code and only then written to the Keychain. It never goes to
 * chat, logs, the audit log, argv or any file. Dependencies are injected (`createTotpRegistrar`): the
 * integrator wires the real Keychain, the state store (`agent_totp_state`) and the line prompt.
 */
import type { Command } from "commander";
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
}

const SETUP_ATTEMPTS = 3;

async function renderTerminalQr(uri: string): Promise<string> {
  const { default: QRCode } = await import("qrcode");
  return QRCode.toString(uri, { type: "terminal", small: true });
}

export function createTotpRegistrar(deps: TotpCliDeps): (program: Command, ctx: CliContext) => void {
  return (program, ctx) => {
    const totp = program
      .command("totp")
      .description(
        "Set up and inspect the confirmation code (authenticator app) used to approve sensitive actions",
      );

    ctx.action(
      totp
        .command("setup")
        .description(
          "Enroll an authenticator app: shows a QR code once, stores the seed only in the macOS Keychain",
        )
        .option("--force", "replace an existing enrollment (asks for confirmation)")
        .addHelpText(
          "after",
          `
Run it in your own terminal (it refuses when output is captured). Scan the QR code with any standard
authenticator app (SHA-1, 6 digits, 30 seconds). Prefer a device other than the phone that has WhatsApp:
then a stolen phone alone is not enough. The seed is shown only once: terminal scrollback keeps it.

Example:
  $ wa totp setup`,
        ),
      async (call) => {
        if (!ctx.deps.io.interactive) {
          throw new UsageError(
            "wa totp setup needs an interactive terminal.",
            "Run it yourself in a terminal window: the seed must never be printed where an agent or a log can read it.",
          );
        }
        const store = deps.stateStore();
        const gate = new TotpGate({ keychain: deps.keychain, store, clock: () => ctx.now() });
        const enrolled = store.load().enrolledAt !== null || deps.keychain.exists();
        if (enrolled) {
          if (!call.opts.force) {
            throw new UsageError(
              "An authenticator is already enrolled.",
              "Use --force to replace it (the old authenticator entry stops working).",
            );
          }
          if (!(await ctx.deps.io.confirm("Replace the existing authenticator enrollment?")))
            throw new UsageError("Aborted: nothing was changed.");
        }
        const seed = generateSeed();
        try {
          const uri = buildOtpauthUri(seed);
          ctx.print("Scan this QR code with your authenticator app:\n");
          ctx.print(await renderTerminalQr(uri));
          ctx.print(`Or type the key by hand: ${base32Encode(seed)}`);
          ctx.print(`otpauth URI: ${uri}`);
          ctx.print(
            "\nThis is shown only once, and your terminal scrollback keeps it: clear it when you are done.\nBest practice: use a device other than the phone that has WhatsApp.\n",
          );
          let confirmed: { counter: number } | null = null;
          for (let attempt = 1; attempt <= SETUP_ATTEMPTS && !confirmed; attempt++) {
            const typed = await deps.prompt("Type the 6-digit code now shown by the app: ");
            confirmed = matchTotp(seed, typed, ctx.now());
            if (!confirmed)
              ctx.warn("That code does not match. Check the clock on both devices and try again.");
          }
          if (!confirmed) {
            throw new CommandFailure(
              "The confirmation code did not match; nothing was stored.",
              "Run `wa totp setup` again.",
            );
          }
          try {
            deps.keychain.write(seed);
          } catch {
            throw new CommandFailure(
              "Could not store the seed in the macOS Keychain; nothing was enrolled.",
              "Run `wa totp setup` again to get a new QR code.",
            );
          }
          gate.markEnrolled(ctx.now(), confirmed.counter);
          ctx.print("Done: the authenticator is enrolled. The seed lives only in the macOS Keychain.");
        } finally {
          seed.fill(0);
        }
      },
    );

    ctx.action(
      totp
        .command("unlock")
        .description("Clear the lockout after too many wrong codes (run it yourself, in this terminal)"),
      async () => {
        const gate = new TotpGate({
          keychain: deps.keychain,
          store: deps.stateStore(),
          clock: () => ctx.now(),
        });
        gate.unlock();
        ctx.print("The confirmation code is unlocked; the wrong-code counter was cleared.");
      },
    );

    ctx.action(
      totp
        .command("reset")
        .description(
          "Forget the enrolled authenticator (removes the seed from the Keychain; asks to confirm)",
        ),
      async () => {
        if (!ctx.deps.io.interactive) {
          throw new UsageError("wa totp reset needs an interactive terminal.");
        }
        if (!(await ctx.deps.io.confirm("Remove the authenticator enrollment? Phone grants stop working.")))
          throw new UsageError("Aborted: nothing was changed.");
        deps.keychain.remove();
        new TotpGate({ keychain: deps.keychain, store: deps.stateStore(), clock: () => ctx.now() }).reset();
        ctx.print("Done: the authenticator was removed. Run `wa totp setup` to enroll again.");
      },
    );

    ctx.action(
      totp
        .command("status")
        .description("Show whether the authenticator is enrolled and whether it is locked"),
      async (call) => {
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
            ["Enrolled", status.enrolled ? "yes" : "no (run `wa totp setup`)"],
            ["Last accepted", status.lastOkAt ? new Date(status.lastOkAt).toISOString() : null],
            [
              "Locked",
              status.lockedUntil === null ? "no" : `until ${new Date(status.lockedUntil).toISOString()}`,
            ],
            ["Wrong codes in a row", status.failedCount],
          ]),
        );
      },
    );
  };
}
