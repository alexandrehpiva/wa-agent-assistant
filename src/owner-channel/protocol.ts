/**
 * Protocol `owner-channel@1` (contract in `docs/OWNER-CHANNEL.md`): constants and pure validation of the lines that a
 * provider (a local program of the account owner, such as the Teams CLI) exchanges with the daemon. No I/O here.
 *
 * Validation at the edge: each `params` is checked against the limits in section 4 of the contract; whatever does not
 * fit becomes a typed error code, never an exception. The texts (`title`, `lines`) leave here raw and are only reduced
 * to a safe single line in the broker, which is what builds the message to the owner.
 */

export const PROTOCOL_VERSION = "owner-channel@1";

/** Longest line accepted in both directions; above that the receiver closes the connection (contract, section 3). */
export const MAX_LINE_BYTES = 16 * 1024;

export enum Method {
  Hello = "hello",
  OpenRequest = "open_request",
  Verdict = "verdict",
  CancelRequest = "cancel_request",
}

/** Request kinds. Only `ApprovalCode` is open in v1; the others are reserved and answer `unsupported_kind`. */
export enum RequestKind {
  ApprovalCode = "approval_code",
  OneTimeCode = "one_time_code",
  Secret = "secret",
  Credentials = "credentials",
}

export const SUPPORTED_KINDS: readonly RequestKind[] = [RequestKind.ApprovalCode];

export enum ErrorCode {
  BadRequest = "bad_request",
  HelloRequired = "hello_required",
  UnknownMethod = "unknown_method",
  Internal = "internal",
  UnsupportedProtocol = "unsupported_protocol",
  UnsupportedKind = "unsupported_kind",
  ChannelUnavailable = "channel_unavailable",
  TooManyOpen = "too_many_open",
  NoRequest = "no_request",
}

/** Provider verdict after checking the code with its own seed. */
export enum VerdictOutcome {
  Accepted = "accepted",
  Wrong = "wrong",
  Replayed = "replayed",
  Locked = "locked",
  Failed = "failed",
}

export enum EventType {
  Code = "code",
  Denied = "denied",
  Expired = "expired",
  ChannelClosed = "channel_closed",
}

export enum ChannelClosedReason {
  AssistantStopped = "assistant_stopped",
}

/** Server-to-provider events (section 5). `code` is the only place the owner's code travels. */
export type ServerEvent =
  | { type: EventType.Code; requestId: string; code: string }
  | { type: EventType.Denied; requestId: string }
  | { type: EventType.Expired; requestId: string }
  | { type: EventType.ChannelClosed; reason: ChannelClosedReason };

/** Limits from section 4. */
export const LIMITS = {
  providerLabelMax: 40,
  titleMax: 80,
  linesMin: 1,
  linesMax: 8,
  lineMax: 160,
  itemMax: 40,
  ttlMinSeconds: 60,
  ttlMaxSeconds: 600,
} as const;

const PROVIDER_ID = /^[a-z0-9][a-z0-9-]{1,39}$/;

export type Parsed<T> = { ok: true; value: T } | { ok: false; code: ErrorCode };

const bad = <T>(code: ErrorCode = ErrorCode.BadRequest): Parsed<T> => ({ ok: false, code });
const good = <T>(value: T): Parsed<T> => ({ ok: true, value });

export interface ClientMessage {
  id: number;
  method: string;
  params: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textBetween(value: unknown, min: number, max: number): string | null {
  if (typeof value !== "string") return null;
  return value.length >= min && value.length <= max ? value : null;
}

/** One provider line already decoded from JSON: `{ id, method, params }`. */
export function parseClientMessage(raw: unknown): Parsed<ClientMessage> {
  if (!isRecord(raw)) return bad();
  const { id, method, params } = raw;
  if (typeof id !== "number" || !Number.isSafeInteger(id)) return bad();
  if (typeof method !== "string" || method === "") return bad();
  if (params !== undefined && !isRecord(params)) return bad();
  return good({ id, method, params: params ?? {} });
}

export function isKnownMethod(method: string): method is Method {
  return (Object.values(Method) as string[]).includes(method);
}

export interface ProviderInfo {
  id: string;
  label: string;
}

export function parseHello(params: Record<string, unknown>): Parsed<ProviderInfo> {
  if (typeof params.protocol !== "string") return bad();
  if (params.protocol !== PROTOCOL_VERSION) return bad(ErrorCode.UnsupportedProtocol);
  const provider = params.provider;
  if (!isRecord(provider)) return bad();
  const id = provider.id;
  if (typeof id !== "string" || !PROVIDER_ID.test(id)) return bad();
  const label = textBetween(provider.label, 1, LIMITS.providerLabelMax);
  if (label === null) return bad();
  return good({ id, label });
}

export interface OpenRequestParams {
  kind: RequestKind;
  title: string;
  lines: string[];
  authenticatorItem: string;
  ttlSeconds: number;
}

export function parseOpenRequest(params: Record<string, unknown>): Parsed<OpenRequestParams> {
  const kind = params.kind;
  if (typeof kind !== "string") return bad();
  if (!(SUPPORTED_KINDS as readonly string[]).includes(kind)) return bad(ErrorCode.UnsupportedKind);
  const title = textBetween(params.title, 1, LIMITS.titleMax);
  if (title === null) return bad();
  const rawLines = params.lines;
  if (!Array.isArray(rawLines) || rawLines.length < LIMITS.linesMin || rawLines.length > LIMITS.linesMax) {
    return bad();
  }
  const lines: string[] = [];
  for (const line of rawLines) {
    const text = textBetween(line, 1, LIMITS.lineMax);
    if (text === null) return bad();
    lines.push(text);
  }
  const authenticatorItem = textBetween(params.authenticatorItem, 1, LIMITS.itemMax);
  if (authenticatorItem === null) return bad();
  const ttl = params.ttlSeconds;
  if (
    typeof ttl !== "number" ||
    !Number.isInteger(ttl) ||
    ttl < LIMITS.ttlMinSeconds ||
    ttl > LIMITS.ttlMaxSeconds
  ) {
    return bad();
  }
  return good({ kind: kind as RequestKind, title, lines, authenticatorItem, ttlSeconds: ttl });
}

export interface VerdictParams {
  requestId: string;
  outcome: VerdictOutcome;
}

export function parseVerdict(params: Record<string, unknown>): Parsed<VerdictParams> {
  const requestId = textBetween(params.requestId, 1, 80);
  if (requestId === null) return bad();
  const outcome = params.outcome;
  if (typeof outcome !== "string" || !(Object.values(VerdictOutcome) as string[]).includes(outcome)) {
    return bad();
  }
  return good({ requestId, outcome: outcome as VerdictOutcome });
}

export function parseCancel(params: Record<string, unknown>): Parsed<{ requestId: string }> {
  const requestId = textBetween(params.requestId, 1, 80);
  return requestId === null ? bad() : good({ requestId });
}

// --- server lines ----------------------------------------------------------------------------

export function okLine(id: number | null, result: object): string {
  return `${JSON.stringify({ id, ok: true, result })}\n`;
}

export function errorLine(id: number | null, code: ErrorCode): string {
  return `${JSON.stringify({ id, ok: false, error: { code } })}\n`;
}

export function eventLine(event: ServerEvent): string {
  return `${JSON.stringify({ event })}\n`;
}
