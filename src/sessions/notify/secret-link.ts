/**
 * Temporary secret link (`wa notify --kind secret_link --session <id> [--ttl <s>] --text -`): the one case where the
 * daemon sends the owner a text WITHOUT redaction, because a login link with a one-time token (a long random
 * query value) is exactly what the redactor masks and then the owner cannot open it.
 *
 * The exception is narrow and every gate must pass, otherwise the WHOLE message is refused (never sent redacted
 * "just in case", never sent unredacted):
 *  - destination: only the owner's own chat (the transport is `WaService.sendSelfEphemeralText`);
 *  - content: one or more http(s) links whose host is on `allowedHosts` (default: the tailnet and loopback) plus a
 *    short text (default up to 300 characters) around them; no user or password before the host; no other URL
 *    scheme; no link carrying a secret the daemon knows (run or MCP token);
 *  - the text OUTSIDE the links still goes through the normal redaction;
 *  - lifetime: the message is deleted for everyone after `ttl` (default 120 s, at most 600 s), by a schedule that
 *    is persisted (ids and times only) and survives a restart.
 * The text is never stored: not in the notification store (a fixed placeholder is stored instead, which is what
 * feeds the owner's next-reply context), not in the audit (session, hosts, ttl, outcome), not in logs.
 */
import { randomUUID } from "node:crypto";
import { DEFAULT_SECRET_LINK_HOSTS } from "../../core/ephemeral-secret.js";
import { t } from "../../i18n/index.js";
import type { NotifyDenialReason } from "./config.js";
import type { NotifyStore, StoredNotification } from "./ports.js";
import { stripUnsafeChars } from "./text.js";

export const SECRET_LINK_KIND = "secret_link";

/** Stored in place of the text, so the owner's next reply still has a context line and nothing secret is kept. */
export const SECRET_LINK_PLACEHOLDER = "[temporary message with a link, deleted]";

export interface SecretLinkConfig {
  enabled: boolean;
  /**
   * Hosts a link may point to: exact name or IPv4, `*.suffix` for every subdomain (not the suffix itself), or an
   * IPv4 CIDR range (`100.64.0.0/10`).
   */
  allowedHosts: readonly string[];
  defaultTtlSec: number;
  maxTtlSec: number;
  /** Longest text accepted (characters, links included). */
  maxChars: number;
  maxUrls: number;
  perSessionPerHour: number;
  globalPerHour: number;
}

export { DEFAULT_SECRET_LINK_HOSTS };

export const DEFAULT_SECRET_LINK_CONFIG: SecretLinkConfig = {
  enabled: true,
  allowedHosts: DEFAULT_SECRET_LINK_HOSTS,
  defaultTtlSec: 120,
  maxTtlSec: 600,
  maxChars: 300,
  maxUrls: 3,
  perSessionPerHour: 10,
  globalPerHour: 30,
};

// ---- host allow list -------------------------------------------------------------------------

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function ipv4ToInt(host: string): number | null {
  const m = IPV4.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return (
    (((parts[0] as number) << 24) |
      ((parts[1] as number) << 16) |
      ((parts[2] as number) << 8) |
      (parts[3] as number)) >>>
    0
  );
}

const normalizeHost = (host: string): string =>
  host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");

/** True when `hostname` (as the URL parser normalizes it) matches one of the rules. Strict: no partial matches. */
export function hostAllowed(hostname: string, rules: readonly string[]): boolean {
  const host = normalizeHost(hostname);
  if (host === "") return false;
  const hostInt = ipv4ToInt(host);
  for (const rawRule of rules) {
    const rule = normalizeHost(rawRule);
    if (rule === "") continue;
    const slash = rule.indexOf("/");
    if (slash > 0) {
      const base = ipv4ToInt(rule.slice(0, slash));
      const bits = Number(rule.slice(slash + 1));
      if (hostInt === null || base === null || !Number.isInteger(bits) || bits < 0 || bits > 32) continue;
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      if ((hostInt & mask) >>> 0 === (base & mask) >>> 0) return true;
    } else if (rule.startsWith("*.")) {
      const suffix = rule.slice(1); // ".ts.net"
      if (host.length > suffix.length && host.endsWith(suffix) && hostInt === null) return true;
    } else if (host === rule) {
      return true;
    }
  }
  return false;
}

// ---- content check ---------------------------------------------------------------------------

/** Redaction port: the normal redactor (also knows the daemon's own run and MCP tokens). */
export type SecretLinkRedact = (text: string) => {
  text: string;
  redactions: number;
  counts: Record<string, number>;
};

const URL_IN_TEXT = /https?:\/\/[^\s<>"'`]+/gi;
const OTHER_SCHEME = /\b[a-z][a-z0-9+.-]*:\/\//i;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}]+$/;

export type SecretLinkRefusal = Extract<
  NotifyDenialReason,
  "empty_text" | "secret_link_invalid" | "secret_link_host_not_allowed"
>;

export type SecretLinkCheck =
  | { ok: true; text: string; hosts: string[]; redactions: number }
  | { ok: false; reason: SecretLinkRefusal; detail: string };

/**
 * Validates `text` (already without control characters) and returns what may be sent: the links byte for byte and
 * the text around them redacted. Pure: no I/O, no clock.
 */
export function checkSecretLinkText(
  text: string,
  config: Pick<SecretLinkConfig, "allowedHosts" | "maxChars" | "maxUrls">,
  redact: SecretLinkRedact,
): SecretLinkCheck {
  const invalid = (detail: string): SecretLinkCheck => ({ ok: false, reason: "secret_link_invalid", detail });
  if (text === "") return { ok: false, reason: "empty_text", detail: t("sessionsNotify.cli.emptyText") };
  const length = [...text].length;
  if (length > config.maxChars) {
    return invalid(t("sessionsNotify.secretLink.tooLong", { length, max: config.maxChars }));
  }
  const matches = [...text.matchAll(URL_IN_TEXT)];
  if (matches.length === 0) return invalid(t("sessionsNotify.secretLink.noUrl"));
  if (matches.length > config.maxUrls) {
    return invalid(t("sessionsNotify.secretLink.tooManyUrls", { max: config.maxUrls }));
  }

  const hosts: string[] = [];
  let out = "";
  let cursor = 0;
  let redactions = 0;
  const outside = (piece: string): SecretLinkCheck | null => {
    if (OTHER_SCHEME.test(piece)) return invalid(t("sessionsNotify.secretLink.otherScheme"));
    const result = redact(piece);
    redactions += result.redactions;
    out += result.text;
    return null;
  };
  for (const match of matches) {
    const start = match.index ?? 0;
    const refused = outside(text.slice(cursor, start));
    if (refused) return refused;
    const raw = match[0];
    let url: URL;
    try {
      url = new URL(raw.replace(TRAILING_PUNCTUATION, ""));
    } catch {
      return invalid(t("sessionsNotify.secretLink.badUrl"));
    }
    if (url.username !== "" || url.password !== "") {
      return invalid(t("sessionsNotify.secretLink.credentialsInUrl"));
    }
    if (!hostAllowed(url.hostname, config.allowedHosts)) {
      return {
        ok: false,
        reason: "secret_link_host_not_allowed",
        detail: t("sessionsNotify.secretLink.hostNotAllowed", { host: url.hostname }),
      };
    }
    if ((redact(raw).counts.known_secret ?? 0) > 0)
      return invalid(t("sessionsNotify.secretLink.knownSecret"));
    hosts.push(url.hostname.toLowerCase());
    out += raw;
    cursor = start + raw.length;
  }
  const tail = outside(text.slice(cursor));
  if (tail) return tail;
  return { ok: true, text: out, hosts: [...new Set(hosts)], redactions };
}

// ---- service ---------------------------------------------------------------------------------

export type SecretLinkReply =
  | {
      accepted: true;
      notifyId: string;
      ttlSec: number;
      /** Epoch ms at which the daemon deletes the message. */
      expiresAt: number;
      /** Spans outside the links that the normal redaction masked. */
      redactions: number;
      /** The policy is in dry-run: nothing left the machine. */
      dryRun: boolean;
    }
  | { accepted: false; reason: NotifyDenialReason; detail?: string };

/** Audit event with metadata only: session, link hosts, ttl, outcome. Never the text. */
export interface SecretLinkAuditEvent {
  event: "secret_link_sent" | "secret_link_denied";
  reason?: NotifyDenialReason;
  sessionId: string;
  hosts?: string[];
  ttlSec?: number;
  /** `pending`: the deletion is scheduled (the reaper audits the result). */
  deletion?: "pending" | "not_sent";
  at: number;
}

export function secretLinkAuditDetail(event: SecretLinkAuditEvent): string {
  return [
    `session=${event.sessionId.slice(0, 8)}`,
    event.reason ? `reason=${event.reason}` : undefined,
    event.hosts && event.hosts.length > 0 ? `hosts=${event.hosts.join(",")}` : undefined,
    event.ttlSec === undefined ? undefined : `ttl=${event.ttlSec}`,
    event.deletion ? `deleted=${event.deletion === "pending" ? "pending" : "no"}` : undefined,
  ]
    .filter((part): part is string => part !== undefined)
    .join(" ");
}

export interface SecretLinkSessionRef {
  sessionId: string;
  sessionName: string;
  sessionCode: string;
}

export interface SecretLinkServiceDeps {
  config: () => SecretLinkConfig;
  /** Sends the validated text to the own chat and schedules its deletion (see `service/ephemeral-secret-reaper`). */
  send: (input: { text: string; ttlMs: number; sessionId: string }) => Promise<{
    expiresAt: number;
    outcome: "sent" | "dry_run";
  }>;
  /** Only the placeholder goes in: `insert` is how the owner's next-reply context learns the session spoke. */
  store: Pick<NotifyStore, "isMuted" | "insert">;
  redact: SecretLinkRedact;
  audit: (event: SecretLinkAuditEvent) => void;
  now: () => number;
  newId?: () => string;
}

export interface SecretLinkService {
  send(input: { session: SecretLinkSessionRef; text: string; ttlSec?: number }): Promise<SecretLinkReply>;
}

const HOUR_MS = 3_600_000;

export function createSecretLinkService(deps: SecretLinkServiceDeps): SecretLinkService {
  const stamps = new Map<string, number[]>();
  const newId = deps.newId ?? (() => `ntf:${randomUUID()}`);

  function tryTake(key: string, limit: number): boolean {
    const now = deps.now();
    const live = (stamps.get(key) ?? []).filter((at) => now - at < HOUR_MS);
    if (live.length >= limit) {
      stamps.set(key, live);
      return false;
    }
    live.push(now);
    stamps.set(key, live);
    return true;
  }

  return {
    async send(input) {
      const cfg = deps.config();
      const { sessionId } = input.session;
      const deny = (reason: NotifyDenialReason, detail?: string): SecretLinkReply => {
        deps.audit({ event: "secret_link_denied", reason, sessionId, deletion: "not_sent", at: deps.now() });
        return detail === undefined ? { accepted: false, reason } : { accepted: false, reason, detail };
      };

      if (!cfg.enabled) return deny("secret_link_disabled", t("sessionsNotify.secretLink.disabled"));
      if (deps.store.isMuted(sessionId)) return deny("muted");

      const ttlSec = input.ttlSec ?? cfg.defaultTtlSec;
      if (!Number.isInteger(ttlSec) || ttlSec < 1 || ttlSec > cfg.maxTtlSec) {
        return deny(
          "secret_link_ttl_invalid",
          t("sessionsNotify.secretLink.ttlInvalid", { max: cfg.maxTtlSec }),
        );
      }

      const checked = checkSecretLinkText(stripUnsafeChars(input.text).trim(), cfg, deps.redact);
      if (!checked.ok) return deny(checked.reason, checked.detail);

      if (!tryTake(`s:${sessionId}`, cfg.perSessionPerHour)) return deny("rate_limited_session");
      if (!tryTake("g", cfg.globalPerHour)) return deny("rate_limited_global");

      let sent: { expiresAt: number; outcome: "sent" | "dry_run" };
      try {
        sent = await deps.send({ text: checked.text, ttlMs: ttlSec * 1000, sessionId });
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        return deny(
          "secret_link_send_failed",
          t("sessionsNotify.secretLink.sendFailed", { reason: typeof code === "string" ? code : "error" }),
        );
      }

      const at = deps.now();
      const notification: StoredNotification = {
        id: newId(),
        delegationId: `local:${sessionId}:secret`,
        sessionId,
        sessionName: input.session.sessionName,
        sessionCode: input.session.sessionCode,
        kind: "final_report",
        source: "tool",
        text: SECRET_LINK_PLACEHOLDER,
        textSha256: `secret_link:${newId()}`,
        state: "relayed",
        assistantRunId: "",
        depth: 1,
        questionMessageId: null,
        receivedAt: at,
      };
      try {
        deps.store.insert(notification);
      } catch {
        // The record only feeds the next-reply context; the link already went out and its deletion is scheduled.
      }
      deps.audit({
        event: "secret_link_sent",
        sessionId,
        hosts: checked.hosts,
        ttlSec,
        deletion: sent.outcome === "dry_run" ? "not_sent" : "pending",
        at,
      });
      return {
        accepted: true,
        notifyId: notification.id,
        ttlSec,
        expiresAt: sent.expiresAt,
        redactions: checked.redactions,
        dryRun: sent.outcome === "dry_run",
      };
    },
  };
}
