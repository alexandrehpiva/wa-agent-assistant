/**
 * Navigation rules of the group browser, pure and testable: what a URL may be, what counts as payment and account,
 * and what a form submission may be. It is a security policy over URL, path and method, not natural-language reading.
 * The pinning proxy and the browser interception use the same functions.
 */
import { type PhotoResolver, resolveHost, vetPublicUrl } from "../photo-fetch.js";

/** Stable reasons a browser request is refused (audit and the message to the tool). */
export const NAV_BLOCK_REASONS = [
  "scheme",
  "private_network",
  "payment_path",
  "account_path",
  "form_submit",
  "invalid_url",
] as const;
export type NavBlockReason = (typeof NAV_BLOCK_REASONS)[number];

/**
 * Payment and order closing: ALWAYS blocked (with or without a logged-in session). The list mixes English segments with
 * Portuguese ones because the target shops are Brazilian and their URLs use Portuguese words.
 */
const PAYMENT_SEGMENTS = [
  "checkout",
  "check-out",
  "pagamento",
  "pagamentos",
  "pagar",
  "payment",
  "payments",
  "pay",
  "finalizar",
  "finalizacao",
  "finalizar-compra",
  "finalize",
  "place-order",
  "order-confirm",
  "confirmar-pedido",
  "confirmacao-de-pedido",
  "billing",
];

/** Account data: blocked when the window is a logged-in session (the assistant never changes address, password or profile). */
const ACCOUNT_SEGMENTS = [
  "senha",
  "alterar-senha",
  "password",
  "change-password",
  "endereco",
  "enderecos",
  "address",
  "addresses",
  "cartoes",
  "cards",
  "meus-dados",
  "minha-conta",
  "my-account",
  "account",
  "perfil",
  "profile",
  "seguranca",
  "security",
];

const segmentsOf = (path: string): string[] =>
  path
    .toLowerCase()
    .split("/")
    .map((part) => decodeURIComponent(part.replace(/\+/g, " ")).trim())
    .filter((part) => part !== "");

/** Is the path (or the payment subdomain) a payment one? */
export function isPaymentUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  if (/^(checkout|pay|payment|pagamento|secure-pay)\./.test(host)) return true;
  return segmentsOf(url.pathname).some((segment) => PAYMENT_SEGMENTS.includes(segment));
}

/** Is the path an account data one (password, address, cards)? */
export function isAccountUrl(url: URL): boolean {
  return segmentsOf(url.pathname).some((segment) => ACCOUNT_SEGMENTS.includes(segment));
}

export interface RequestFacts {
  url: string;
  method: string;
  /** Resource type in Chrome (`Document`, `XHR`, `Fetch`, `Image`...). */
  resourceType: string;
}

export type RequestVerdict = { ok: true } | { ok: false; reason: NavBlockReason };

/**
 * Verdict on a browser request. `loggedIn` = logged-in session window (copied cookies): there, form submission
 * (navigation with a method other than GET) and account pages are also denied. Payment is always denied. The network
 * check (public address) is the caller's, because it resolves names.
 */
export function judgeRequest(facts: RequestFacts, loggedIn: boolean): RequestVerdict {
  let url: URL;
  try {
    url = new URL(facts.url);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, reason: "scheme" };
  if (isPaymentUrl(url)) return { ok: false, reason: "payment_path" };
  if (loggedIn) {
    if (isAccountUrl(url)) return { ok: false, reason: "account_path" };
    const method = facts.method.toUpperCase();
    if (facts.resourceType === "Document" && method !== "GET" && method !== "HEAD")
      return { ok: false, reason: "form_submit" };
  }
  return { ok: true };
}

/** Does the URL point to a public network (resolved host, all addresses public, port 80 or 443)? */
export async function isPublicNavigation(
  raw: string,
  resolve: PhotoResolver = resolveHost,
): Promise<boolean> {
  return (await vetPublicUrl(raw, resolve)) !== null;
}
