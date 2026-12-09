/**
 * Bridge between the credential vault (agent-vault) and the owner's own chat.
 *
 * Flow: the vault sends `approval_needed` -> the bridge sends the owner a short, fixed message, no model -> the
 * owner replies with the 6 digits (or `KQE 123456`, or `deny`) -> the `VaultSecretScreen` claims the reply BEFORE
 * it is stored and hands it over here -> the bridge calls `approve`/`deny` on the vault socket -> confirms in
 * fixed text. The code passes only through the arguments of `submit` and the line written to the socket: it never
 * goes to a log, database, event or the reply message. The vault is the one that checks the code (the seed is its
 * own) and enforces the attempt limit.
 *
 * Site code: the `code_needed` notice opens a separate request, with its own slot; the owner's reply
 * (`KQE 123456`, or just the digits when it is the only request) arrives through the same screen, goes to the
 * vault through `submit_site_code` and the outcome (`accepted`, `no_request`) comes back in fixed text. It closes
 * at `expiresAt`, on `window_closed` or `panic` for the same code, and if the connection drops. The site code has
 * the same rule: only in a local variable, never in a log, database, event or reply.
 *
 * The vault is the only server; the bridge is a client. Without the socket (vault off) it stays quiet and retries.
 * Text coming from the vault (the agent's reason) is untrusted: reduced to one line, 140 characters, no link.
 */

import { safeLine } from "../core/owner-text.js";
import type { VaultIntakeNote, VaultIntakePort } from "../secrets/vault-code-screen.js";
import type { Logger } from "../service/ports.js";
import { type VaultConnector, type VaultLink, VaultLinkError, type VaultNoticeLine } from "./vault-link.js";

export { safeLine };

const TICK_MS = 15_000;
/** After the expiry in the vault, this much more before the bridge forgets the request on its own (the vault's notice arrives first). */
const EXPIRY_GRACE_MS = 30_000;
/** A recently closed request still recognizes the owner's late reply (it does not become conversation nor go to the model). */
const RECENT_MS = 10 * 60_000;
const MAX_REASON_CHARS = 140;
const MAX_ITEM_CHARS = 60;
const MAX_ITEMS = 3;
const MAX_RECENT = 20;
const CLOCK_LOCALE = "en-GB";
const SHORT_CODE = /^[A-Za-z0-9]{3,8}$/;

enum NoticeKind {
  ApprovalNeeded = "approval_needed",
  CodeNeeded = "code_needed",
  CodeRejected = "code_rejected",
  NumberOnScreen = "number_on_screen",
  WindowClosed = "window_closed",
  RequestClosed = "request_closed",
  AccessGranted = "access_granted",
  GateLocked = "gate_locked",
  Panic = "panic",
}

/** Vault protocol error codes the bridge handles in its own way. */
enum VaultError {
  Panic = "panic",
  BadRequest = "bad_request",
}

const METHOD_SUBMIT_SITE_CODE = "submit_site_code";
/** `codeKind` of the `code_needed` notice: where the code the owner will look at comes from. */
const CODE_KIND_APP = "app";
const MAX_SITE_NOTICE_CHARS = 600;

enum Outcome {
  Accepted = "accepted",
  Wrong = "wrong",
  Replayed = "replayed",
  Locked = "locked",
  Expired = "expired",
  NoRequest = "no_request",
}

export interface VaultBridgePorts {
  sendToOwner(text: string): Promise<unknown>;
  /** Does the WhatsApp code gate itself have a pending request? (then bare six digits are its own) */
  gateRequestPending(now: number): boolean;
}

export interface VaultBridgeOptions {
  connect: VaultConnector;
  logger?: Logger;
  now?: () => number;
  /** Test: no timer of its own (the test calls `tick`). */
  setTimer?: (fn: () => void, ms: number) => { cancel(): void };
}

interface OpenRequest {
  shortCode: string;
  items: string[];
  reason: string;
  minutes: number;
  expiresAt: number;
  hasRecipe: boolean;
  /** Epoch ms when the bridge opened the request: an owner reply older than this does not count. */
  openedAt: number;
  /** `approve` in progress: vault notices about this request come from the bridge itself. */
  busy: boolean;
}

/** Site code request: only the short code and the deadline; the owner's code is never stored. */
interface SiteCodeRequest {
  shortCode: string;
  expiresAt: number;
  /** Epoch ms when the bridge opened the request. */
  openedAt: number;
  /** `submit_site_code` in progress. */
  busy: boolean;
}

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString(CLOCK_LOCALE, { hour: "2-digit", minute: "2-digit" });
}

/** Request message: only the item label, reason, minutes and short code. No secret. */
export function requestMessage(request: OpenRequestView, openCount: number, now: number): string {
  const items = request.items.map((item) => safeLine(item, MAX_ITEM_CHARS)).filter(Boolean);
  const left = Math.max(1, Math.ceil((request.expiresAt - now) / 60_000));
  const how =
    openCount > 1
      ? `There are ${openCount} open requests: reply with the request code in front. To approve: ${request.shortCode} and the 6 digits from the Vault. To deny: deny ${request.shortCode}.`
      : "To approve, reply with just the 6-digit Vault code (your authenticator). To deny, reply deny.";
  return [
    `Vault: request ${request.shortCode}`,
    `Item: ${items.length > 0 ? items.join("; ") : "(no name)"}`,
    `The agent said: '${safeLine(request.reason, MAX_REASON_CHARS)}'`,
    `Valid for ${request.minutes} min once approved. The request expires in ${left} min.${request.hasRecipe ? " Includes a login recipe proposed by the agent." : ""}`,
    how,
    "If it was not you, ignore it: it expires on its own.",
  ].join("\n");
}

export type OpenRequestView = Pick<
  OpenRequest,
  "shortCode" | "items" | "reason" | "minutes" | "expiresAt" | "hasRecipe"
>;

const TEXT = {
  accepted: (code: string, until: number | undefined) =>
    `Vault: request ${code} approved${until === undefined ? "" : ` until ${clock(until)}`}. The agent can log in now.`,
  grantedElsewhere: (code: string, until: number | undefined) =>
    `Vault: request ${code} approved from the terminal${until === undefined ? "" : ` until ${clock(until)}`}.`,
  wrong: (code: string) =>
    `Vault: the code did not match request ${code}. Check that it is the Vault item in the authenticator (not the WhatsApp one) and send it again.`,
  replayed: (code: string) =>
    `Vault: that code was already used on request ${code}. Wait for the next one and send it again.`,
  locked: () => "Vault: locked after repeated wrong codes. Unlock it from the Mac terminal.",
  closed: (code: string) =>
    `Vault: request ${code} already expired or no longer exists (maybe you already approved it from the terminal). Nothing was approved just now.`,
  siteAsk: (code: string, label: string, kind: unknown, until: number) =>
    `Vault: the login at ${label || "a site"} asked for the code ${kind === CODE_KIND_APP ? "from the app" : "sent by SMS or e-mail"}. Reply with ${code} and the digits (e.g. ${code} 123456). Valid until ${clock(until)}.`,
  siteHow: (code: string) => `To reply, send ${code} and the digits of the code (e.g. ${code} 123456).`,
  siteAccepted: (code: string) =>
    `Vault: I received the code for request ${code} and already sent it to the site. Just wait.`,
  siteNoRequest: (code: string) =>
    `Vault: code request ${code} had already expired or was answered. The code was not used; the agent must try the login again.`,
  siteBadFormat: () =>
    "Vault: that code does not have the right format (4 to 10 digits). Send it again, digits only.",
  siteUnreachable: (code: string) =>
    `Vault: I could not deliver the code for request ${code}. The agent must try the login again.`,
  siteAmbiguous: (codes: readonly string[]) =>
    `Vault: more than one request is waiting for a code (${codes.join(", ")}). I deleted your reply without using it. Send it again with the request code in front, for example: ${codes[0] ?? "KQE"} and the digits.`,
  siteLostLink: () =>
    "Vault: I lost the connection to the vault; the site code request can no longer be answered here. The agent must try the login again.",
  denied: (code: string) => `Vault: request ${code} denied. Nothing was approved.`,
  expired: (code: string) => `Vault: request ${code} expired without approval. Nothing was approved.`,
  deniedElsewhere: (code: string) =>
    `Vault: request ${code} was denied (from the terminal). Nothing was approved.`,
  ambiguous: (codes: readonly string[]) =>
    `Vault: more than one request is open (${codes.join(", ")}). I discarded your reply without using it. Reply again with the request code in front, for example: ${codes[0] ?? "KQE"} and the 6 digits, or deny ${codes[0] ?? "KQE"}.`,
  unreachable: (code: string) =>
    `Vault: I could not reach the vault just now. If you still want to approve request ${code}, use the terminal: agent-vault approve ${code}`,
  lostLink: () =>
    "Vault: I lost the connection to the vault; open requests can no longer be approved here. If you still need to, use the terminal: agent-vault pending and agent-vault approve.",
  panic: () =>
    "Vault: panic activated. Everything revoked; new requests are refused until you re-enable it from the terminal.",
  panicBlocked: () => "Vault: the vault is in panic mode. Re-enable it from the terminal with a code.",
};

export class VaultBridge implements VaultIntakePort {
  private ports: VaultBridgePorts | null = null;
  private link: VaultLink | null = null;
  private connecting = false;
  private readonly open = new Map<string, OpenRequest>();
  private readonly recent = new Map<string, number>();
  private readonly siteOpen = new Map<string, SiteCodeRequest>();
  private readonly siteRecent = new Map<string, number>();
  private readonly now: () => number;
  private readonly log: Logger | undefined;
  private readonly connect: VaultConnector;
  private readonly setTimer: NonNullable<VaultBridgeOptions["setTimer"]>;
  private timer: { cancel(): void } | null = null;
  private unreachableLogged = false;

  constructor(options: VaultBridgeOptions) {
    this.connect = options.connect;
    this.log = options.logger;
    this.now = options.now ?? Date.now;
    this.setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const handle = setInterval(fn, ms);
        handle.unref();
        return { cancel: () => clearInterval(handle) };
      });
  }

  /** The assistant runtime started (or stopped, with `null`). Stopping closes the connection and forgets the requests. */
  bind(ports: VaultBridgePorts | null): void {
    this.ports = ports;
    this.timer?.cancel();
    this.timer = null;
    if (ports === null) {
      this.dropLink();
      this.open.clear();
      this.siteOpen.clear();
      return;
    }
    this.timer = this.setTimer(() => void this.tick(), TICK_MS);
    void this.tick();
  }

  // --- secrets screen port -------------------------------------------------------

  openCodes(now: number): readonly string[] {
    this.expireLocal(now);
    return [...this.open.keys()];
  }

  recentCodes(now: number): readonly string[] {
    this.expireLocal(now);
    return [...this.recent.keys()];
  }

  openSiteCodes(now: number): readonly string[] {
    this.expireLocal(now);
    return [...this.siteOpen.keys()];
  }

  recentSiteCodes(now: number): readonly string[] {
    this.expireLocal(now);
    return [...this.siteRecent.keys()];
  }

  openedAt(shortCode: string, site: boolean): number | null {
    return (site ? this.siteOpen : this.open).get(shortCode)?.openedAt ?? null;
  }

  gateRequestPending(now: number): boolean {
    return this.ports?.gateRequestPending(now) ?? false;
  }

  /** Receives the site code only here. None of it is stored, logged or put in a serializable object. */
  submitSite(shortCode: string, code: string): void {
    void this.answerSite(shortCode, code);
  }

  /** Receives the code only here. None of it is stored, logged or put in a serializable object. */
  submit(shortCode: string, code: string): void {
    void this.approve(shortCode, code);
  }

  deny(shortCode: string): void {
    void this.refuse(shortCode);
  }

  note(note: VaultIntakeNote): void {
    switch (note.kind) {
      case "ambiguous":
        return void this.say(TEXT.ambiguous(note.openCodes));
      case "site_ambiguous":
        return void this.say(TEXT.siteAmbiguous(note.codes));
      case "site_closed":
        return void this.say(TEXT.siteNoRequest(note.shortCode));
      case "closed":
        return void this.say(TEXT.closed(note.shortCode));
    }
  }

  /** Owner's `/cancel`: denies the open requests (only removes power). */
  cancelAll(): void {
    for (const code of [...this.open.keys()]) void this.refuse(code, false);
    for (const code of [...this.siteOpen.keys()]) this.closeSite(code);
  }

  /** One pass: connects if needed and checks that the open requests still exist in the vault. */
  async tick(): Promise<void> {
    if (!this.ports) return;
    if (!this.link) return void (await this.establish());
    if (this.open.size > 0) await this.reconcile();
  }

  // --- connection -----------------------------------------------------------------

  private async establish(): Promise<void> {
    if (this.connecting || this.link) return;
    this.connecting = true;
    try {
      const link = await this.connect();
      link.onNotice((notice) => this.onNotice(notice));
      link.onClose(() => this.onClosed(link));
      this.link = link;
      this.unreachableLogged = false;
      await link.call("subscribe", {});
      await this.reconcile();
    } catch (error) {
      this.dropLink();
      if (!this.unreachableLogged) {
        this.unreachableLogged = true;
        this.log?.info(
          { event: "vault_unreachable", code: errorCode(error) },
          "vault bridge is waiting for the vault",
        );
      }
    } finally {
      this.connecting = false;
    }
  }

  private onClosed(link: VaultLink): void {
    if (this.link !== link) return;
    this.link = null;
    const hadSite = this.siteOpen.size > 0;
    for (const code of [...this.siteOpen.keys()]) this.closeSite(code);
    if (hadSite) this.say(TEXT.siteLostLink());
    if (this.open.size === 0) return;
    for (const code of [...this.open.keys()]) this.close(code);
    this.say(TEXT.lostLink());
  }

  private dropLink(): void {
    const link = this.link;
    this.link = null;
    link?.close();
  }

  /** Reads `pending_approvals`: announces the new ones and forgets (silently) those that disappeared. */
  private async reconcile(): Promise<void> {
    const link = this.link;
    if (!link) return;
    let list: unknown;
    try {
      list = await link.call("pending_approvals", {});
    } catch (error) {
      this.log?.warn(
        { event: "vault_reconcile_failed", code: errorCode(error) },
        "vault pending list failed",
      );
      return;
    }
    if (!Array.isArray(list)) return;
    const seen = new Set<string>();
    for (const raw of list) {
      const request = toRequest(raw);
      if (!request) continue;
      seen.add(request.shortCode);
      if (!this.open.has(request.shortCode)) this.add(request, true);
    }
    for (const [code, request] of [...this.open]) {
      if (!seen.has(code) && !request.busy) this.close(code);
    }
  }

  // --- vault notices -------------------------------------------------------------

  private onNotice(notice: VaultNoticeLine): void {
    const code =
      typeof notice.shortCode === "string" && SHORT_CODE.test(notice.shortCode) ? notice.shortCode : null;
    switch (notice.type) {
      case NoticeKind.ApprovalNeeded: {
        const request = toRequest(notice.approval);
        if (request && !this.open.has(request.shortCode)) this.add(request, true);
        return;
      }
      case NoticeKind.CodeNeeded:
        return void this.onCodeNeeded(notice);
      case NoticeKind.CodeRejected: {
        // The site refused the code. Closes the request and relays the vault's fixed text (no code).
        if (code) this.closeSite(code.toUpperCase());
        const text =
          typeof notice.text === "string" ? notice.text.trim().slice(0, MAX_SITE_NOTICE_CHARS) : "";
        if (text !== "") this.say(text);
        return;
      }
      case NoticeKind.NumberOnScreen: {
        // Informational notice only, with the number to type in the Authenticator. Opens no request and waits for no reply.
        const text =
          typeof notice.text === "string" ? notice.text.trim().slice(0, MAX_SITE_NOTICE_CHARS) : "";
        if (text !== "") this.say(text);
        return;
      }
      case NoticeKind.WindowClosed:
        if (code) this.closeSite(code);
        return;
      case NoticeKind.RequestClosed: {
        const request = code ? this.open.get(code) : undefined;
        if (!code || !request || request.busy) return;
        this.close(code);
        this.say(notice.closed === "denied" ? TEXT.deniedElsewhere(code) : TEXT.expired(code));
        return;
      }
      case NoticeKind.AccessGranted: {
        const request = code ? this.open.get(code) : undefined;
        if (!code || !request || request.busy) return;
        this.close(code);
        this.say(TEXT.grantedElsewhere(code, typeof notice.until === "number" ? notice.until : undefined));
        return;
      }
      case NoticeKind.GateLocked:
        this.say(TEXT.locked());
        return;
      case NoticeKind.Panic:
        for (const open of [...this.open.keys()]) this.close(open);
        for (const site of [...this.siteOpen.keys()]) this.closeSite(site);
        this.say(TEXT.panic());
        return;
      default:
        return;
    }
  }

  /** `code_needed`: opens the site code request (own slot) and sends the owner the vault's text. */
  private onCodeNeeded(notice: VaultNoticeLine): void {
    const shortCode =
      typeof notice.shortCode === "string" && SHORT_CODE.test(notice.shortCode)
        ? notice.shortCode.toUpperCase()
        : null;
    const expiresAt =
      typeof notice.expiresAt === "number" && Number.isFinite(notice.expiresAt) ? notice.expiresAt : 0;
    if (!shortCode || expiresAt <= this.now() || this.siteOpen.has(shortCode)) return;
    this.siteOpen.set(shortCode, { shortCode, expiresAt, openedAt: this.now(), busy: false });
    const vaultText = typeof notice.text === "string" ? notice.text.trim() : "";
    if (vaultText === "") {
      return void this.say(
        TEXT.siteAsk(shortCode, safeLine(notice.itemLabel, MAX_ITEM_CHARS), notice.codeKind, expiresAt),
      );
    }
    const shown = vaultText.slice(0, MAX_SITE_NOTICE_CHARS);
    this.say(shown.toUpperCase().includes(shortCode) ? shown : `${shown}\n${TEXT.siteHow(shortCode)}`);
  }

  // --- owner actions -------------------------------------------------------------

  /** Delivers the site code to the vault. The code lives only in this scope and in the line written to the socket. */
  private async answerSite(shortCode: string, code: string): Promise<void> {
    const request = this.siteOpen.get(shortCode);
    const link = this.link;
    if (!request || request.busy) return void this.say(TEXT.siteNoRequest(shortCode));
    if (!link) {
      this.closeSite(shortCode);
      return void this.say(TEXT.siteUnreachable(shortCode));
    }
    request.busy = true;
    let result: unknown;
    try {
      result = await link.call(METHOD_SUBMIT_SITE_CODE, { shortCode, siteCode: code });
    } catch (error) {
      request.busy = false;
      const failure = errorCode(error);
      if (failure === VaultError.BadRequest) return void this.say(TEXT.siteBadFormat());
      this.log?.warn({ event: "vault_site_code_failed", code: failure }, "vault site code failed");
      this.closeSite(shortCode);
      return void this.say(
        failure === VaultError.Panic ? TEXT.panicBlocked() : TEXT.siteUnreachable(shortCode),
      );
    }
    request.busy = false;
    this.closeSite(shortCode);
    const outcome = (result as { outcome?: unknown } | null)?.outcome;
    if (outcome === Outcome.Accepted) return void this.say(TEXT.siteAccepted(shortCode));
    if (outcome === Outcome.NoRequest) return void this.say(TEXT.siteNoRequest(shortCode));
    this.log?.warn({ event: "vault_site_code_unknown_outcome" }, "vault returned an unknown outcome");
    this.say(TEXT.siteUnreachable(shortCode));
  }

  private async approve(shortCode: string, code: string): Promise<void> {
    const request = this.open.get(shortCode);
    const link = this.link;
    if (!request || request.busy) return void this.say(TEXT.closed(shortCode));
    if (!link) {
      this.close(shortCode);
      return void this.say(TEXT.unreachable(shortCode));
    }
    request.busy = true;
    let result: unknown;
    try {
      result = await link.call("approve", { shortCode, code });
    } catch (error) {
      request.busy = false;
      if (errorCode(error) === VaultError.Panic) {
        this.close(shortCode);
        return void this.say(TEXT.panicBlocked());
      }
      this.log?.warn({ event: "vault_approve_failed", code: errorCode(error) }, "vault approve failed");
      this.close(shortCode);
      return void this.say(TEXT.unreachable(shortCode));
    }
    request.busy = false;
    const outcome = (result as { outcome?: unknown } | null)?.outcome;
    const until = (result as { until?: unknown } | null)?.until;
    switch (outcome) {
      case Outcome.Accepted:
        this.close(shortCode);
        return void this.say(TEXT.accepted(shortCode, typeof until === "number" ? until : undefined));
      case Outcome.Wrong:
        return void this.say(TEXT.wrong(shortCode));
      case Outcome.Replayed:
        return void this.say(TEXT.replayed(shortCode));
      case Outcome.Locked:
        return void this.say(TEXT.locked());
      case Outcome.Expired:
      case Outcome.NoRequest:
        this.close(shortCode);
        return void this.say(TEXT.closed(shortCode));
      default:
        this.log?.warn({ event: "vault_approve_unknown_outcome" }, "vault returned an unknown outcome");
        return void this.say(TEXT.unreachable(shortCode));
    }
  }

  private async refuse(shortCode: string, tell = true): Promise<void> {
    const request = this.open.get(shortCode);
    const link = this.link;
    if (!request) return tell ? void this.say(TEXT.closed(shortCode)) : undefined;
    request.busy = true;
    try {
      if (!link) throw new VaultLinkError("vault_unavailable");
      await link.call("deny", { shortCode });
    } catch (error) {
      request.busy = false;
      this.log?.warn({ event: "vault_deny_failed", code: errorCode(error) }, "vault deny failed");
      return void this.say(TEXT.unreachable(shortCode));
    }
    this.close(shortCode);
    if (tell) this.say(TEXT.denied(shortCode));
  }

  // --- state ---------------------------------------------------------------------

  private add(request: Omit<OpenRequest, "busy" | "openedAt">, announce: boolean): void {
    this.open.set(request.shortCode, { ...request, openedAt: this.now(), busy: false });
    if (announce) this.say(requestMessage(request, this.open.size, this.now()));
  }

  private close(shortCode: string): void {
    if (!this.open.delete(shortCode)) return;
    this.recent.set(shortCode, this.now());
    while (this.recent.size > MAX_RECENT) {
      const oldest = this.recent.keys().next().value;
      if (oldest === undefined) break;
      this.recent.delete(oldest);
    }
  }

  private closeSite(shortCode: string): void {
    if (!this.siteOpen.delete(shortCode)) return;
    this.siteRecent.set(shortCode, this.now());
    while (this.siteRecent.size > MAX_RECENT) {
      const oldest = this.siteRecent.keys().next().value;
      if (oldest === undefined) break;
      this.siteRecent.delete(oldest);
    }
  }

  private expireLocal(now: number): void {
    for (const [code, request] of [...this.siteOpen]) {
      if (!request.busy && now >= request.expiresAt) this.closeSite(code);
    }
    for (const [code, at] of [...this.siteRecent]) {
      if (now - at > RECENT_MS) this.siteRecent.delete(code);
    }
    for (const [code, request] of [...this.open]) {
      if (!request.busy && now > request.expiresAt + EXPIRY_GRACE_MS) this.close(code);
    }
    for (const [code, at] of [...this.recent]) {
      if (now - at > RECENT_MS) this.recent.delete(code);
    }
  }

  private say(text: string): void {
    const ports = this.ports;
    if (!ports) return;
    void ports.sendToOwner(text).catch(() => {
      this.log?.warn({ event: "vault_notice_not_sent" }, "could not tell the owner about the vault");
    });
  }
}

function errorCode(error: unknown): string {
  return error instanceof VaultLinkError ? error.code : "error";
}

/** Validates the request that came from the vault (nothing beyond short fields) before using it. */
function toRequest(raw: unknown): Omit<OpenRequest, "busy" | "openedAt"> | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const shortCode = value.shortCode;
  if (typeof shortCode !== "string" || !SHORT_CODE.test(shortCode)) return null;
  const items = Array.isArray(value.items)
    ? value.items.filter((item): item is string => typeof item === "string").slice(0, MAX_ITEMS)
    : [];
  const minutes =
    typeof value.minutes === "number" && Number.isFinite(value.minutes) ? Math.trunc(value.minutes) : 0;
  const expiresAt =
    typeof value.expiresAt === "number" && Number.isFinite(value.expiresAt) ? value.expiresAt : 0;
  if (minutes <= 0 || expiresAt <= 0) return null;
  return {
    shortCode: shortCode.toUpperCase(),
    items,
    reason: safeLine(value.reason, MAX_REASON_CHARS),
    minutes,
    expiresAt,
    hasRecipe: value.hasRecipe === true,
  };
}
