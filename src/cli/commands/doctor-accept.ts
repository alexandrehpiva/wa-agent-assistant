/**
 * `wa doctor accept [id] [--decided-on YYYY-MM-DD]` and `wa doctor revoke <id>`. They record (or undo) the user's
 * decision about an environment warning of `wa doctor` through the daemon route `doctorAcceptedUpdate` (the key
 * `assistant.doctor.acceptedWarnings` is `neutral`: it only changes how the doctor displays, it asks for no code
 * and enables nothing).
 */
import type { Command } from "commander";
import { isoLocal } from "../../core/text.js";
import { WaError } from "../../core/types.js";
import { ACCEPTABLE_WARNINGS, type AcceptedWarning, DoctorWarningId } from "../../policy/index.js";
import { type CliContext, UsageError } from "../context.js";
import { renderTable } from "../render.js";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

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

export function acceptableIds(): string[] {
  return Object.values(DoctorWarningId);
}

function requireKnownId(id: string): DoctorWarningId {
  const found = Object.values(DoctorWarningId).find((known) => known === id);
  if (!found) throw new UsageError(`Unknown warning "${id}". Acceptable: ${acceptableIds().join(", ")}.`);
  return found;
}

/** The list with the warning's decision replaced (accepting again replaces the previous one). */
export function withAccepted(
  current: readonly AcceptedWarning[],
  id: DoctorWarningId,
  decidedOn: string,
): AcceptedWarning[] {
  if (!DAY.test(decidedOn)) throw new UsageError(`--decided-on must be YYYY-MM-DD, got "${decidedOn}".`);
  return [...current.filter((w) => w.id !== id), { id, state: ACCEPTABLE_WARNINGS[id].state, decidedOn }];
}

export function withoutAccepted(current: readonly AcceptedWarning[], id: DoctorWarningId): AcceptedWarning[] {
  return current.filter((w) => w.id !== id);
}

export function registerDoctorAccept(doctor: Command, ctx: CliContext): void {
  const read = async (): Promise<AcceptedWarning[]> => {
    const cfg = await callRoute<{ doctor?: { acceptedWarnings?: AcceptedWarning[] } }>(
      ctx,
      "agentConfig",
      {},
    );
    return cfg.doctor?.acceptedWarnings ?? [];
  };
  const write = (acceptedWarnings: AcceptedWarning[]) =>
    callRoute<{ acceptedWarnings: AcceptedWarning[] }>(ctx, "doctorAcceptedUpdate", { acceptedWarnings });

  ctx.action(
    doctor
      .command("accept")
      .description("Record that a doctor warning is already decided (no id: list what can be accepted)")
      .argument("[id]", `warning to accept: ${acceptableIds().join(", ")}`)
      .option("--decided-on <date>", "day of your decision, YYYY-MM-DD (default: today)"),
    async (call) => {
      const current = await read();
      const raw = String(call.args[0] ?? "").trim();
      if (raw === "") {
        const rows = Object.values(DoctorWarningId).map((id) => ({
          id,
          what: ACCEPTABLE_WARNINGS[id].what,
          accepted: current.find((w) => w.id === id)?.decidedOn ?? "no",
        }));
        await ctx.emit(call, rows, () =>
          renderTable(rows, [
            { header: "id", value: (r) => r.id },
            { header: "what", value: (r) => r.what },
            { header: "accepted on", value: (r) => r.accepted },
          ]),
        );
        return;
      }
      const id = requireKnownId(raw);
      const decidedOn =
        call.opts.decidedOn === undefined
          ? isoLocal(ctx.now(), await ctx.timeZone()).slice(0, 10)
          : String(call.opts.decidedOn);
      const out = await write(withAccepted(current, id, decidedOn));
      await ctx.emit(
        call,
        out,
        () =>
          `${ACCEPTABLE_WARNINGS[id].what} accepted (decision of ${decidedOn}). Undo: wa doctor revoke ${id}`,
      );
    },
  );

  ctx.action(
    doctor
      .command("revoke")
      .description("Undo an accepted doctor warning (it shows up again)")
      .argument("<id>", `warning to revoke: ${acceptableIds().join(", ")}`),
    async (call) => {
      const id = requireKnownId(String(call.args[0] ?? "").trim());
      const out = await write(withoutAccepted(await read(), id));
      await ctx.emit(call, out, () => `${ACCEPTABLE_WARNINGS[id].what}: acceptance revoked.`);
    },
  );
}
