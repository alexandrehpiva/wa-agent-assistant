/**
 * Human gate of the daemon.
 *
 * Rules: the `assistant` actor is denied without asking anything; the text is built from structured data; a
 * `denied`/`timeout`/`unavailable` result denies (fail closed); at most 3 requests per 10 minutes, then automatic
 * denial for 10 minutes with a notice; one request at a time. Assistant approval codes never satisfy the gate:
 * this module imports nothing from `approvals`.
 *
 * Channels: the default is the owner's authenticator app code, typed in the terminal (`cli` actor: the CLI
 * prompts for the code with hidden input and sends it along with the call) or on WhatsApp (the daemon asks in
 * the owner's own chat, in plain words, and waits for the code). The macOS popup is optional
 * (`humanGateMacDialog`, off by default). A "yes" without a code never releases a gate action.
 *
 * Command without a terminal: a CLI without a TTY (an agent session or another program on the Mac) requests the
 * WhatsApp channel. Only the `noTerminalActions` actions accept this path, only when the phrase states the whole
 * change, at most `noTerminalAsksPerHour` per hour, and an identical request the owner denied or let expire is
 * not repeated for 24 hours. The message says who asked, so the owner does not type the code on reflex.
 */

import { createHash } from "node:crypto";
import type { Clock, GateAction, HumanGate, HumanPresencePort } from "../../core/agent-ports.js";
import type { ActorKind } from "../../core/types.js";
import { WaError } from "../../core/types.js";
import { t } from "../../i18n/index.js";
import {
  type ConfigChange,
  type ConfigDiff,
  type DiffOptions,
  diffConfigs,
  type EffectiveConfig,
} from "./config-diff.js";
import { buildDialogBody, DIALOG_TITLE } from "./dialog-text.js";
import { describeGateRequest, describeGateRequestExactly, type GateWordsOptions } from "./gate-words.js";
import {
  currentCallHasNoTerminal,
  currentGateCode,
  currentGateRequester,
  GATE_CODE_REQUIRED,
  GATE_CODE_WRONG,
  runWithGateCode,
} from "./terminal-code.js";

export type GateOutcome =
  | "approved"
  | "denied"
  | "timeout"
  /** The code request was replaced by another before the owner answered (not a refusal by the owner). */
  | "superseded"
  | "unavailable"
  | "assistant-denied"
  | "rate-limited"
  | "gate-off"
  | "action-not-gated"
  | "no-escalation"
  /** The owner was asked on WhatsApp (the outcome comes later). */
  | "asked"
  /** Terminal call without a code: the CLI must prompt for it. */
  | "code-required"
  | "code-wrong"
  | "code-locked"
  /** Command without a terminal: the owner already denied (or let expire) this same request recently. */
  | "recently-denied"
  /** Command without a terminal: the phrase does not fit whole in the message, so the request is not made. */
  | "too-broad";

/** Audit line for each gate decision (action, outcome, claimed actor). */
export interface GateDecision {
  action: GateAction;
  outcome: GateOutcome;
  claimedActor: ActorKind | "unknown";
  at: number;
}

export type TerminalCodeOutcome =
  | "approved"
  | "wrong"
  | "locked"
  | "malformed"
  | "replayed"
  | "not_enrolled"
  | "unavailable";

/** Asks the owner, on WhatsApp, for the code of a gate action. `words` is the phrase for what will be released. */
export interface GateOwnerAsk {
  action: GateAction;
  words: string;
  /**
   * Who asked, told to the owner. Present only on a request from a command without a terminal: the message
   * then warns that the request did not come from the owner and that, if they do not recognize it, they just
   * need not answer.
   */
  requester?: string;
}

/** Memory of no-terminal requests the owner denied or let expire (the implementation persists to disk). */
export interface DeniedRequestMemory {
  recentlyDenied(fingerprint: string): Promise<boolean>;
  remember(fingerprint: string): Promise<void>;
}

/**
 * Keys whose looser change only passes with the authenticator app code, on any path: neither the Mac popup,
 * nor `humanGate: "off"`, nor the actions table waives it. A new account runs the assistant with credentials the
 * owner has not yet approved.
 */
export const BROWSER_SESSION_PATH = "group.browser.session";
const AUTHENTICATOR_ONLY_PATHS: ReadonlySet<string> = new Set(["assistant.backends", BROWSER_SESSION_PATH]);

/**
 * Actions that only ever pass with the authenticator code, whatever `humanGate`, the actions table or the popup say.
 * The Settings area (panel) puts the code on its own card, so its confirmation never falls back to a popup on the Mac
 * or to a gate that was turned off.
 */
const AUTHENTICATOR_ONLY_ACTIONS: ReadonlySet<GateAction> = new Set<GateAction>([
  "assistant.settings.update",
  "assistant.webChannel.update",
]);

/** The change (only the looser ones) includes a key that requires the authenticator code. */
export function needsAuthenticatorCode(changes: readonly ConfigChange[]): boolean {
  return changes.some((change) => AUTHENTICATOR_ONLY_PATHS.has(change.path));
}

/** Who asked, in the code message for a browser window with cookies (fixed daemon text). */
export const BROWSER_SESSION_REQUESTER = () => t("approvalsFlow.humanGate.browserSessionRequester");

/** Who asked, as the message to the owner words it, when the call came from a command without a terminal. */
export const NO_TERMINAL_REQUESTER = () => t("approvalsFlow.humanGate.noTerminalRequester");

/** Actions a command without a terminal may request through WhatsApp. The others stay terminal-only. */
export const NO_TERMINAL_WHATSAPP_ACTIONS: readonly GateAction[] = [
  "policy.update",
  "inbox.open.update",
  "assistant.groups.update",
  "assistant.webChannel.update",
  "assistant.settings.update",
  "editor.quit.vscode",
  "group.browser.session",
];
const DEFAULT_NO_TERMINAL_ASKS_PER_HOUR = 300;
const HOUR_MS = 3_600_000;

/** Authenticator app channel (the implementation lives in the daemon composition: Keychain, TotpGate and the owner's own chat). */
export interface GateAuthenticator {
  /** Checks the code typed in the terminal (same lockouts and replay protection as the chat code). */
  verifyTerminalCode(code: string): Promise<TerminalCodeOutcome>;
  /**
   * Attempts left before the code gate locks, and until when it is locked (epoch ms). `null` when it cannot be read.
   * Optional: only the daemon composition provides it, for the Settings area to tell the owner how many tries remain.
   */
  terminalGateStatus?(): Promise<{ attemptsLeft: number; lockedUntil: number | null } | null>;
  /** Asks in the own chat and waits for the code. `busy` = another code request is already pending. */
  askOwner(
    request: GateOwnerAsk,
  ): Promise<"approved" | "denied" | "timeout" | "unavailable" | "busy" | "superseded" | "locked">;
}

export interface HumanGateOptions {
  /** Native macOS popup; only used with `macDialog` on (or with `macDialog` absent, the legacy mode). */
  presence?: HumanPresencePort;
  /**
   * Authenticator app channel. With `macDialog` off and without this channel, every gate action is denied
   * (fail closed, with instructions on how to configure it).
   */
  authenticator?: GateAuthenticator;
  /**
   * Is the popup on? Read on every call, from the approved baseline. Absent = legacy mode (popup), which the
   * gate unit tests use.
   */
  macDialog?: () => boolean;
  clock: Clock;
  /** Owner's time zone for the dialog time (`assistant.timezone`; `null` or absent = the computer's time zone). */
  timeZone?: () => string | null;
  /** Current `policy.humanGate` mode (read on every call: a configuration reload applies immediately). */
  getMode: () => "dialog" | "off";
  /** Gate actions table (`policy.humanGate.actions`); absent = all on. */
  isActionGated?: (action: GateAction) => boolean;
  /** Records each decision (the integrator wires this to the audit table). */
  audit?: (decision: GateDecision) => void;
  /** Notice to the owner (self-chat) when the dialog limit triggers. */
  notify?: (text: string) => void;
  dialogTimeoutSec?: number;
  maxDialogs?: number;
  windowMs?: number;
  lockoutMs?: number;
  diffOptions?: DiffOptions;
  /** Name saved in the address book for a recipient-list entry (request phrase). */
  recipientName?: GateWordsOptions["recipientName"];
  /** Actions that accept a WhatsApp request coming from a command without a terminal (default: `NO_TERMINAL_WHATSAPP_ACTIONS`). */
  noTerminalActions?: readonly GateAction[];
  /** Cap on requests to the owner coming from a command without a terminal, per hour (default 3). */
  noTerminalAsksPerHour?: number;
  /** Denied or expired no-terminal requests; without this, the same request may return (only the hourly cap applies). */
  deniedRequests?: DeniedRequestMemory;
}

/** A group assistant's request to open a browser with a copy of the owner's cookies for some sites. */
export interface BrowserSessionAsk {
  groupName: string;
  domains: readonly string[];
  minutes: number;
  /** Reason given by the model: untrusted text, shown to the owner already cleaned and truncated, labeled as such. */
  reason: string;
  /** Browser the cookies come from (readable name). */
  browser: string;
}

export interface ConfigHumanGate extends HumanGate {
  /**
   * Asks the owner for the authenticator code in their own chat (never by popup, never through the terminal) for
   * a browser window with copied cookies. Throws `POLICY_DENIED` if the owner does not approve.
   */
  requireBrowserSession(ask: BrowserSessionAsk): Promise<void>;
  /**
   * Compares the approved configuration with the proposal. Stricter or neutral passes without a dialog; looser
   * asks for the code with the diff. Returns the computed diff.
   */
  requireForConfigChange(
    action: GateAction,
    before: EffectiveConfig,
    after: EffectiveConfig,
    claimedActor: ActorKind | "unknown",
  ): Promise<ConfigDiff>;
}

const DEFAULT_TIMEOUT_SEC = 60;
const MAX_DIFF_DETAILS = 12;

function denyError(action: GateAction, reason: string): WaError {
  return new WaError("POLICY_DENIED", t("approvalsFlow.humanGate.denyError", { action, reason }), {
    action,
    reason,
  });
}

/** Fingerprint of the request (action and changes, with the new entries in full), without storing text. */
export function gateRequestFingerprint(action: GateAction, changes: readonly ConfigChange[]): string {
  const canonical = [...changes]
    .map((c) => [c.path, c.before, c.after, ...(c.added ?? [])].join("\u0000"))
    .sort()
    .join("\u0001");
  return createHash("sha256").update(`${action}\u0002${canonical}`).digest("hex");
}

type NoTerminalRefusal =
  | "unavailable"
  | "busy"
  | "rate-limited"
  | "recently-denied"
  | "too-broad"
  | "denied"
  | "superseded"
  | "locked"
  | "timeout";

/**
 * What the command without a terminal hears when there was no way (or no reason) to ask the owner. Each text is
 * read when it is needed, so it follows the language in effect at that moment; `words` fills `{words}`.
 */
const NO_TERMINAL_MESSAGES: Readonly<Record<NoTerminalRefusal, (words: string) => string>> = {
  unavailable: (words) => t("approvalsFlow.humanGate.noTerminalUnavailable", { words }),
  busy: () => t("approvalsFlow.humanGate.noTerminalBusy"),
  "rate-limited": () => t("approvalsFlow.humanGate.noTerminalRateLimited"),
  "recently-denied": () => t("approvalsFlow.humanGate.noTerminalRecentlyDenied"),
  "too-broad": () => t("approvalsFlow.humanGate.noTerminalTooBroad"),
  denied: () => t("approvalsFlow.humanGate.noTerminalDenied"),
  superseded: () => t("approvalsFlow.humanGate.noTerminalSuperseded"),
  locked: () => t("approvalsFlow.humanGate.noTerminalLocked"),
  timeout: () => t("approvalsFlow.humanGate.noTerminalTimeout"),
};

export function createHumanGate(options: HumanGateOptions): ConfigHumanGate {
  const timeoutSec = options.dialogTimeoutSec ?? DEFAULT_TIMEOUT_SEC;
  const maxDialogs = options.maxDialogs ?? 300;
  const windowMs = options.windowMs ?? 10 * 60_000;
  const lockoutMs = options.lockoutMs ?? 10 * 60_000;
  const noTerminalActions = new Set(options.noTerminalActions ?? NO_TERMINAL_WHATSAPP_ACTIONS);
  const noTerminalAsksPerHour = options.noTerminalAsksPerHour ?? DEFAULT_NO_TERMINAL_ASKS_PER_HOUR;
  let noTerminalAsks: number[] = [];
  let shown: number[] = [];
  let lockedUntil = 0;
  let queue: Promise<unknown> = Promise.resolve();

  const wordsOptions: GateWordsOptions = options.recipientName
    ? { recipientName: options.recipientName }
    : {};
  const record = (action: GateAction, outcome: GateOutcome, claimedActor: ActorKind | "unknown"): void => {
    // The browser-window request comes from the group assistant (the daemon), not from the terminal. For
    // routing it stays `cli` (asks on WhatsApp), but the audit shows it as `unknown`, which `wa audit` reads as
    // `daemon`, instead of "terminal".
    const label = action === BROWSER_SESSION_PATH ? "unknown" : claimedActor;
    options.audit?.({ action, outcome, claimedActor: label, at: options.clock.now() });
  };

  /** Reserves a dialog slot; `false` when the limit or the 10-minute lockout prevents it. */
  const reserveDialog = (): boolean => {
    const now = options.clock.now();
    if (now < lockedUntil) return false;
    shown = shown.filter((t) => now - t < windowMs);
    if (shown.length >= maxDialogs) {
      lockedUntil = now + lockoutMs;
      options.notify?.(t("approvalsFlow.humanGate.tooManyConfirmations"));
      return false;
    }
    shown.push(now);
    return true;
  };

  const runExclusive = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task, task);
    queue = next.catch(() => undefined);
    return next;
  };

  /** Popup path (legacy mode and `humanGateMacDialog` on). */
  const viaDialog = async (
    action: GateAction,
    details: Record<string, string | number | boolean>,
    claimedActor: ActorKind | "unknown",
  ): Promise<void> => {
    const presence = options.presence;
    const outcome = await runExclusive(async (): Promise<GateOutcome> => {
      if (!presence) return "unavailable";
      if (!reserveDialog()) return "rate-limited";
      const result = await presence
        .confirm({
          title: DIALOG_TITLE(),
          body: buildDialogBody(
            action,
            details,
            claimedActor,
            new Date(options.clock.now()),
            options.timeZone?.() ?? null,
          ),
          timeoutSec,
        })
        .catch((): "unavailable" => "unavailable");
      return result;
    });
    record(action, outcome, claimedActor);
    if (outcome === "approved") return;
    throw denyError(
      action,
      outcome === "rate-limited"
        ? t("approvalsFlow.humanGate.tooManyDialogs")
        : t("approvalsFlow.humanGate.dialogResult", { outcome }),
    );
  };

  /** Reserves a slot in the hourly cap for no-terminal requests; `false` when the cap was reached. */
  const reserveNoTerminalAsk = (): boolean => {
    const now = options.clock.now();
    noTerminalAsks = noTerminalAsks.filter((t) => now - t < HOUR_MS);
    if (noTerminalAsks.length >= noTerminalAsksPerHour) return false;
    noTerminalAsks.push(now);
    return true;
  };
  const releaseNoTerminalAsk = (): void => {
    noTerminalAsks = noTerminalAsks.slice(0, -1);
  };

  /**
   * Command without a terminal: asks the owner for the code on WhatsApp, stating the whole change and who
   * asked, and waits for the outcome. Only the code typed by the owner in their own chat releases; everything
   * else denies (fail closed). Only the question to the owner carries the folder of a new account; the error
   * returned to the caller and the notice state the count.
   */
  const viaWhatsAppForNoTerminal = async (
    authenticator: GateAuthenticator,
    action: GateAction,
    claimedActor: ActorKind | "unknown",
    changes: readonly ConfigChange[],
  ): Promise<void> => {
    const exact = describeGateRequestExactly(action, changes, wordsOptions);
    const counted = describeGateRequest(action, changes, { ...wordsOptions, hideAccountPaths: true });
    const refuse = (outcome: GateOutcome, refusal: NoTerminalRefusal): never => {
      record(action, outcome, claimedActor);
      throw new WaError("POLICY_DENIED", NO_TERMINAL_MESSAGES[refusal](counted), {
        action,
        reason: `gate_whatsapp_${refusal.replace("-", "_")}`,
        words: counted,
      });
    };
    if (!exact.complete) refuse("too-broad", "too-broad");
    const fingerprint = gateRequestFingerprint(action, changes);
    const denied = options.deniedRequests;
    if (denied && (await denied.recentlyDenied(fingerprint).catch(() => false))) {
      refuse("recently-denied", "recently-denied");
    }
    if (!reserveNoTerminalAsk()) refuse("rate-limited", "rate-limited");
    const answer = await runExclusive(async (): Promise<GateOutcome | "busy"> => {
      if (!reserveDialog()) return "rate-limited";
      record(action, "asked", claimedActor);
      const asked = await authenticator
        .askOwner({
          action,
          words: exact.words,
          requester: currentGateRequester() ?? NO_TERMINAL_REQUESTER(),
        })
        .catch((): "unavailable" => "unavailable");
      return asked === "locked" ? "code-locked" : asked;
    });
    if (answer === "approved") {
      record(action, "approved", claimedActor);
      return;
    }
    if (answer === "denied" || answer === "timeout") {
      // Only a denial blocks the same request for 24 hours. A request that expired without an answer can be
      // redone right away, when the owner asks; the hourly cap still applies.
      if (answer === "denied") await denied?.remember(fingerprint).catch(() => undefined);
      if (answer === "timeout") {
        options.notify?.(t("approvalsFlow.humanGate.requestExpired", { counted }));
      }
      refuse(answer, answer);
    }
    // A replaced request or a locked gate is not a refusal by the owner: nothing is remembered for 24 hours.
    if (answer === "superseded") refuse("superseded", "superseded");
    if (answer === "code-locked") refuse("code-locked", "locked");
    // Without a channel or with another request in progress the owner was not asked: the hourly slot is given back.
    if (answer === "busy" || answer === "unavailable") releaseNoTerminalAsk();
    if (answer === "busy") {
      record(action, "unavailable", claimedActor);
      throw new WaError("POLICY_DENIED", NO_TERMINAL_MESSAGES.busy(counted), {
        action,
        reason: "gate_whatsapp_busy",
        words: counted,
      });
    }
    if (answer === "rate-limited") refuse("rate-limited", "rate-limited");
    refuse("unavailable", "unavailable");
  };

  /** Authenticator app path: terminal code (`cli` actor) or a question on WhatsApp (the others). */
  const viaAuthenticator = async (
    action: GateAction,
    claimedActor: ActorKind | "unknown",
    changes: readonly ConfigChange[],
  ): Promise<void> => {
    const authenticator = options.authenticator;
    const words = describeGateRequest(action, changes, wordsOptions);
    // The error goes back to the caller (may be a program): a new account by count only, never by folder.
    const counted = describeGateRequest(action, changes, { ...wordsOptions, hideAccountPaths: true });
    if (!authenticator) {
      record(action, "unavailable", claimedActor);
      throw new WaError("POLICY_DENIED", t("approvalsFlow.humanGate.noChannel"), {
        action,
        reason: "gate_no_channel",
        words: counted,
      });
    }
    if (claimedActor === "cli") {
      const code = currentGateCode();
      if (code === null && currentCallHasNoTerminal() && noTerminalActions.has(action)) {
        await viaWhatsAppForNoTerminal(authenticator, action, claimedActor, changes);
        return;
      }
      if (code === null) {
        record(action, "code-required", claimedActor);
        throw new WaError("POLICY_DENIED", t("approvalsFlow.humanGate.codeRequired", { words: counted }), {
          action,
          reason: GATE_CODE_REQUIRED,
          words: counted,
        });
      }
      const verdict = await authenticator.verifyTerminalCode(code);
      if (verdict === "approved") {
        record(action, "approved", claimedActor);
        return;
      }
      const locked = verdict === "locked";
      const missing = verdict === "not_enrolled" || verdict === "unavailable";
      record(action, locked ? "code-locked" : missing ? "unavailable" : "code-wrong", claimedActor);
      throw new WaError(
        "POLICY_DENIED",
        locked
          ? t("approvalsFlow.humanGate.lockedWrongCodes")
          : verdict === "not_enrolled" || verdict === "unavailable"
            ? t("approvalsFlow.humanGate.notEnrolled")
            : verdict === "replayed"
              ? t("approvalsFlow.humanGate.codeReplayed")
              : t("approvalsFlow.humanGate.codeMismatch"),
        { action, reason: GATE_CODE_WRONG, verdict },
      );
    }
    const outcome = await runExclusive(async (): Promise<GateOutcome> => {
      if (!reserveDialog()) return "rate-limited";
      record(action, "asked", claimedActor);
      const answer = await authenticator
        .askOwner({ action, words })
        .catch((): "unavailable" => "unavailable");
      if (answer === "busy") return "unavailable";
      return answer === "locked" ? "code-locked" : answer;
    });
    record(action, outcome, claimedActor);
    if (outcome === "approved") return;
    throw denyError(
      action,
      outcome === "rate-limited"
        ? t("approvalsFlow.humanGate.tooManyRequests")
        : t("approvalsFlow.humanGate.codeResult", { outcome }),
    );
  };

  const authorize = async (
    action: GateAction,
    details: Record<string, string | number | boolean>,
    claimedActor: ActorKind | "unknown",
    changes: readonly ConfigChange[],
  ): Promise<void> => {
    if (claimedActor === "assistant") {
      record(action, "assistant-denied", claimedActor);
      throw denyError(action, t("approvalsFlow.humanGate.assistantCannotSatisfy"));
    }
    // A new account in the queue only with the authenticator code; `off` mode, the actions table and the popup do not apply.
    if (needsAuthenticatorCode(changes) || AUTHENTICATOR_ONLY_ACTIONS.has(action)) {
      await viaAuthenticator(action, claimedActor, changes);
      return;
    }
    if (options.getMode() === "off") {
      record(action, "gate-off", claimedActor);
      return;
    }
    if (options.isActionGated && !options.isActionGated(action)) {
      record(action, "action-not-gated", claimedActor);
      return;
    }
    if (options.macDialog === undefined || options.macDialog()) {
      await viaDialog(action, details, claimedActor);
      return;
    }
    await viaAuthenticator(action, claimedActor, changes);
  };

  const gate: ConfigHumanGate = {
    async requireBrowserSession(ask) {
      const change: ConfigChange = {
        path: BROWSER_SESSION_PATH,
        direction: "looser",
        before: "closed",
        after: "open",
        added: [JSON.stringify(ask)],
      };
      await runWithGateCode(
        null,
        () => authorize("group.browser.session", { group: ask.groupName }, "cli", [change]),
        { noTerminal: true, requester: BROWSER_SESSION_REQUESTER() },
      );
    },

    require: (action, details, claimedActor) => authorize(action, details, claimedActor, []),

    async requireForConfigChange(action, before, after, claimedActor) {
      const diff = diffConfigs(before, after, options.diffOptions);
      if (claimedActor === "assistant" || diff.requiresGate) {
        const details: Record<string, string> = {};
        const shownChanges = diff.looser.slice(0, MAX_DIFF_DETAILS);
        for (const change of shownChanges) details[change.path] = `${change.before} -> ${change.after}`;
        if (diff.looser.length > shownChanges.length) {
          details[t("approvalsFlow.humanGate.moreChanges")] = String(
            diff.looser.length - shownChanges.length,
          );
        }
        await authorize(action, details, claimedActor, diff.looser);
      } else {
        record(action, "no-escalation", claimedActor);
      }
      return diff;
    },
  };
  return gate;
}
