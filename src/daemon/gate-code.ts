/**
 * Authenticator-app channel of the human gate, in the daemon composition.
 *
 * Terminal: `verifyTerminalCode` checks the code the CLI sent, with the SAME `TotpGate` as the chat (the same
 * 5 attempts, locks and replay protection, kept in `agent_totp_state`). It opens `agent.sqlite` only for that,
 * so it works even with the assistant disabled (enrollment is done by `wa totp setup`, directly in that file).
 *
 * WhatsApp: `GateCodeBridge.askOwner` asks in the own chat, in plain words, what will be released, opens a
 * `gate.<action>:<id>` request at the code gate (valid for 10 minutes, one per action) and waits. The outcome
 * arrives through the secrets screen (the code message is revoked or claimed by it, as always). A "yes" without
 * a code matches no request: nothing happens. The assistant neither asks nor answers: only the daemon opens the
 * request, and only the owner types the code.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createOwnerVoice, type OwnerVoice, PromptSituation } from "../agent/approvals/prompts.js";
import {
  type GateAuthenticator,
  type GateOwnerAsk,
  plainWords,
  type TerminalCodeOutcome,
} from "../agent/human-gate/index.js";
import { DbPurpose } from "../core/db-key.js";
import type { SqlDatabase } from "../core/sql.js";
import { TOTP_STATE_SQL } from "../core/totp-state.js";
import { t } from "../i18n/index.js";
import type { SeedKeychain } from "../secrets/keychain.js";
import type { CodeIntakeEvent } from "../secrets/secret-screen.js";
import { MAX_FAILED_ATTEMPTS, SqliteTotpStateStore, TotpGate } from "../secrets/totp-gate.js";
import { openDatabase } from "../store/db-driver.js";

export const GATE_REQUEST_PREFIX = "gate.";
const DEFAULT_VALIDITY_MS = 10 * 60_000;

/**
 * `denied` is only the owner's explicit refusal (`/cancel`). A request replaced by another (`superseded`) and a
 * gate locked by wrong codes (`locked`) have their own answers, so they are not recorded as "the owner denied" for
 * 24 hours.
 */
type AskAnswer = "approved" | "denied" | "timeout" | "unavailable" | "busy" | "superseded" | "locked";

/** What the assistant composition lends to the channel when the runtime starts. */
export interface GateCodePorts {
  gate: Pick<TotpGate, "openRequest" | "cancelRequest" | "pendingRequest">;
  sendToOwner(text: string): Promise<unknown>;
}

/** Wording of an ask, one picked per request (the same request id always gets the same variant). */
function askTexts(words: string): readonly string[] {
  return [
    t("daemon.gateCode.ask.wantReally", { words }),
    t("daemon.gateCode.ask.needConfirmation", { words }),
    t("daemon.gateCode.ask.changeWaiting", { words }),
  ];
}

/** Accepted-code wordings, one picked per request id. */
function acceptedTexts(words: string): readonly string[] {
  return [
    t("daemon.gateCode.accepted.thanksDeleted", { words }),
    t("daemon.gateCode.accepted.codeRightDoingNow", { words }),
    t("daemon.gateCode.accepted.done", { words }),
  ];
}

/**
 * Request from a command without a terminal: fixed text, no variation, with who asked, the whole change and what
 * to do if the owner does not recognize it. A prompt injection in a session may ask to unlock an attacker's
 * number; the text exists so the owner reads the number before typing the code.
 */
function noTerminalAskText(requester: string, words: string): string {
  return t("daemon.gateCode.noTerminalAsk", { requester, words });
}

/** Cap on the phrase in the chat: fits the whole list of changes the gate accepts describing. */
const MAX_WORDS_CHARS = 700;

function pickText(texts: readonly string[], seed: string): string {
  const digest = createHash("sha256").update(seed).digest();
  return texts[(digest[0] ?? 0) % texts.length] ?? texts[0] ?? "";
}

interface PendingAsk {
  id: string;
  words: string;
  promise: Promise<AskAnswer>;
  settle(answer: AskAnswer): void;
}

export interface GateCodeBridgeOptions {
  now?: () => number;
  newId?: () => string;
  validityMs?: number;
  voice?: OwnerVoice;
  setTimer?: (fn: () => void, ms: number) => { cancel(): void };
}

/** The part of the channel that lives while the assistant runs (needs the secrets screen and the own chat). */
export class GateCodeBridge {
  private ports: GateCodePorts | null = null;
  private readonly pending = new Map<string, PendingAsk>();
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly validityMs: number;
  private readonly voice: OwnerVoice;
  private readonly setTimer: NonNullable<GateCodeBridgeOptions["setTimer"]>;
  private readonly timers = new Map<string, { cancel(): void }>();

  constructor(options: GateCodeBridgeOptions = {}) {
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? (() => randomUUID().slice(0, 8));
    this.validityMs = options.validityMs ?? DEFAULT_VALIDITY_MS;
    this.voice = options.voice ?? createOwnerVoice();
    this.setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const timer = setTimeout(fn, ms);
        timer.unref();
        return { cancel: () => clearTimeout(timer) };
      });
  }

  /** The assistant runtime started (or stopped, with `null`): stopping drops the waiting requests. */
  bind(ports: GateCodePorts | null): void {
    if (ports === null) this.cancelAll("unavailable");
    this.ports = ports;
  }

  /** Is the assistant running and can the WhatsApp channel ask? */
  isBound(): boolean {
    return this.ports !== null;
  }

  /** `true` if the id belongs to a gate request (the composition does not pass the event to another module). */
  owns(requestId: string | null): boolean {
    return requestId?.startsWith(GATE_REQUEST_PREFIX) === true;
  }

  async askOwner(request: GateOwnerAsk): Promise<AskAnswer> {
    const ports = this.ports;
    if (!ports) return "unavailable";
    // One request per action: repeating the same action with the SAME change joins the request in progress (the
    // same question is not asked again). With a different change the first one's "approved" does not apply to it: busy.
    const existing = this.pending.get(request.action);
    if (existing) {
      return existing.words === plainWords(request.words, MAX_WORDS_CHARS) ? existing.promise : "busy";
    }
    // The code gate holds a single request: another module's pending request (unlock, restart) is not replaced.
    if (this.pending.size > 0 || ports.gate.pendingRequest() !== null) return "busy";
    const words = plainWords(request.words, MAX_WORDS_CHARS);
    const id = `${GATE_REQUEST_PREFIX}${request.action}:${this.newId()}`;
    let settle: (answer: AskAnswer) => void = () => undefined;
    const promise = new Promise<AskAnswer>((resolve) => {
      settle = resolve;
    });
    const entry: PendingAsk = { id, words, promise, settle };
    this.pending.set(request.action, entry);
    ports.gate.openRequest({ id, validUntil: this.now() + this.validityMs });
    this.timers.set(
      id,
      this.setTimer(() => {
        if (this.finish(request.action, entry, "timeout")) ports.gate.cancelRequest(id);
      }, this.validityMs),
    );
    try {
      await ports.sendToOwner(
        request.requester
          ? noTerminalAskText(plainWords(request.requester), words)
          : pickText(askTexts(words), id),
      );
    } catch {
      if (this.finish(request.action, entry, "unavailable")) ports.gate.cancelRequest(id);
    }
    return promise;
  }

  /** Outcome of a message claimed by the secrets screen for a gate request. */
  async onCodeResult(event: Pick<CodeIntakeEvent, "requestId" | "outcome" | "justLocked">): Promise<boolean> {
    if (!this.owns(event.requestId)) return false;
    const found = [...this.pending.entries()].find(([, entry]) => entry.id === event.requestId);
    if (!found) return true;
    const [action, entry] = found;
    const ports = this.ports;
    const say = (text: string): Promise<unknown> => (ports ? ports.sendToOwner(text) : Promise.resolve());
    const requestId = entry.id;
    switch (event.outcome) {
      case "accepted":
        this.finish(action, entry, "approved");
        await say(pickText(acceptedTexts(entry.words), requestId));
        return true;
      case "wrong":
      case "locked":
        if (event.outcome === "locked" || event.justLocked === true) {
          if (this.finish(action, entry, "locked")) ports?.gate.cancelRequest(requestId);
          await say(this.voice.render(PromptSituation.CodeLockedOut, { requestId }));
        } else {
          await say(this.voice.render(PromptSituation.CodeWrong, { requestId }));
        }
        return true;
      case "malformed":
        await say(this.voice.render(PromptSituation.CodeWrong, { requestId }));
        return true;
      case "replayed":
        await say(this.voice.render(PromptSituation.CodeReplayed, { requestId }));
        return true;
      case "not_enrolled":
        if (this.finish(action, entry, "unavailable")) ports?.gate.cancelRequest(requestId);
        await say(t("daemon.gateCode.notEnrolled"));
        return true;
      case "unavailable":
        if (this.finish(action, entry, "unavailable")) ports?.gate.cancelRequest(requestId);
        await say(t("daemon.gateCode.unavailable"));
        return true;
      case "expired":
      case "no_request":
        this.finish(action, entry, "timeout");
        return true;
    }
  }

  /** Another module opened a code request and the gate replaced ours: the gate request no longer accepts a code. */
  dropSuperseded(requestId: string): boolean {
    const found = [...this.pending.entries()].find(([, entry]) => entry.id === requestId);
    return found ? this.finish(found[0], found[1], "superseded") : false;
  }

  /** `/cancel` or startup: the owner gave up, the request is dropped and the action is denied. */
  cancelAll(answer: Exclude<AskAnswer, "approved" | "busy"> = "denied"): void {
    for (const [action, entry] of [...this.pending.entries()]) {
      if (this.finish(action, entry, answer)) this.ports?.gate.cancelRequest(entry.id);
    }
  }

  private finish(action: string, entry: PendingAsk, answer: AskAnswer): boolean {
    if (this.pending.get(action) !== entry) return false;
    this.pending.delete(action);
    this.timers.get(entry.id)?.cancel();
    this.timers.delete(entry.id);
    entry.settle(answer);
    return true;
  }
}

export interface GateAuthenticatorOptions {
  stateDir: string;
  keychain: SeedKeychain;
  bridge: GateCodeBridge;
  clock?: () => number;
  logger?: { warn: (obj: object, msg?: string) => void };
}

/** The full channel the gate uses: terminal (own `TotpGate`) and WhatsApp (the bridge). */
export function createGateAuthenticator(options: GateAuthenticatorOptions): GateAuthenticator {
  const clock = options.clock ?? Date.now;
  return {
    async verifyTerminalCode(code): Promise<TerminalCodeOutcome> {
      const path = join(options.stateDir, "agent.sqlite");
      if (!existsSync(path)) return "not_enrolled";
      let db: SqlDatabase | null = null;
      try {
        db = openDatabase(path, { purpose: DbPurpose.Agent });
        db.exec("PRAGMA busy_timeout = 5000");
        db.exec(TOTP_STATE_SQL);
        const gate = new TotpGate({
          keychain: options.keychain,
          store: new SqliteTotpStateStore(db),
          clock,
          ...(options.logger ? { logger: options.logger } : {}),
        });
        const result = await gate.verifyCli(code, clock());
        switch (result.outcome) {
          case "accepted":
            return "approved";
          case "wrong":
            return "wrong";
          case "malformed":
            return "malformed";
          case "locked":
            return "locked";
          case "replayed":
            return "replayed";
          case "not_enrolled":
            return "not_enrolled";
          default:
            return "unavailable";
        }
      } catch (error) {
        options.logger?.warn(
          { err: error instanceof Error ? error.message : String(error) },
          "gate terminal code check failed",
        );
        return "unavailable";
      } finally {
        db?.close();
      }
    },
    async terminalGateStatus() {
      const path = join(options.stateDir, "agent.sqlite");
      if (!existsSync(path)) return null;
      let db: SqlDatabase | null = null;
      try {
        db = openDatabase(path, { purpose: DbPurpose.Agent });
        db.exec("PRAGMA busy_timeout = 5000");
        db.exec(TOTP_STATE_SQL);
        const state = new SqliteTotpStateStore(db).load();
        const now = clock();
        const locked = state.lockedUntil !== null && now < state.lockedUntil;
        // An expired lock gives the attempts back in full (the gate resets the count on the next check).
        const failed = locked || state.lockedUntil === null ? state.failedCount : 0;
        return {
          attemptsLeft: locked ? 0 : Math.max(0, MAX_FAILED_ATTEMPTS - failed),
          lockedUntil: locked ? state.lockedUntil : null,
        };
      } catch {
        return null;
      } finally {
        db?.close();
      }
    },
    askOwner: (request) => options.bridge.askOwner(request),
  };
}
