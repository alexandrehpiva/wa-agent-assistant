/**
 * Authenticator code typed in the terminal, which the CLI sends along with the call (`x-wa-gate-code`). The
 * server keeps the value only in the async context of the call in progress (never in a log, never on disk) and
 * the gate checks it against the `TotpGate`. Without a code, the gate returns `gate_code_required` and the CLI
 * prompts in the terminal.
 *
 * Call without a terminal: a CLI without a TTY (an agent session or another program) has nowhere to type the
 * code and sends `x-wa-gate-channel: whatsapp`. For the actions that accept this path, the gate asks the owner
 * for the code in their own chat and waits. The header is only a channel request: it authorizes nothing.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { t } from "../../i18n/index.js";

export interface GateCodeScope {
  /** 6-digit code the owner typed in the terminal; `null` when the call carried none. */
  code: string | null;
  /** The caller has no terminal and asks for the code to be requested from the owner on WhatsApp. */
  noTerminal: boolean;
  /**
   * Who asked, as the message to the owner words it, when the request originates inside the daemon (a card the
   * owner answered) rather than from a command. Fixed daemon text, never from the caller.
   */
  requester?: string;
}

const storage = new AsyncLocalStorage<GateCodeScope>();

/** Header with which a terminal-less CLI requests the WhatsApp channel, and the only accepted value. */
export const GATE_CHANNEL_HEADER = "x-wa-gate-channel";
export const GATE_CHANNEL_WHATSAPP = "whatsapp";

/** Runs `fn` with the terminal code visible to the gate (only within this call). */
export function runWithGateCode<T>(
  code: string | null,
  fn: () => T,
  options: { noTerminal?: boolean; requester?: string } = {},
): T {
  return storage.run(
    {
      code,
      noTerminal: options.noTerminal === true,
      ...(options.requester ? { requester: options.requester } : {}),
    },
    fn,
  );
}

/** Who asked, when the call in progress originated inside the daemon; `null` for commands. */
export function currentGateRequester(): string | null {
  return storage.getStore()?.requester ?? null;
}

/** The owner answered the daemon card that offers adding a closed session to the open-in-VSCode list. */
export const OPEN_CARD_REQUESTER = () => t("approvalsFlow.terminalCode.openCardRequester");

/** Terminal code of the call in progress, or `null`. */
export function currentGateCode(): string | null {
  return storage.getStore()?.code ?? null;
}

/** Did the call in progress come from a terminal-less CLI that requested the WhatsApp channel? */
export function currentCallHasNoTerminal(): boolean {
  return storage.getStore()?.noTerminal === true;
}

/** Reasons the server returns in `details.reason` and the client understands in order to ask for the code. */
export const GATE_CODE_REQUIRED = "gate_code_required";
export const GATE_CODE_WRONG = "gate_code_wrong";
