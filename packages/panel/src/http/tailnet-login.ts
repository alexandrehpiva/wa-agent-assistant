/**
 * Sign-in by Tailscale identity (ADR 0005). `tailscale serve` adds `Tailscale-User-Login` to requests that
 * come from the tailnet. The header is trusted only on a configured remote host reached by HTTPS: a request
 * on the loopback Host (`127.0.0.1`, `localhost`) never qualifies, so a local process cannot forge it.
 */
import type { FastifyRequest } from "fastify";

export interface TailnetLoginPolicy {
  remoteHosts: readonly string[];
  ownerLogins: readonly string[];
}

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? undefined : value;
}

export interface TailnetCheck {
  hostAllowed: boolean;
  https: boolean;
  recognizedAsOwner: boolean;
}

/** Each condition of the identity sign-in, apart, so a refusal can say which one failed. */
export function checkTailnetOwner(request: FastifyRequest, policy: TailnetLoginPolicy): TailnetCheck {
  const host = single(request.headers.host);
  const login = single(request.headers["tailscale-user-login"])?.trim().toLowerCase();
  return {
    hostAllowed: host !== undefined && policy.remoteHosts.includes(host),
    https: single(request.headers["x-forwarded-proto"])?.trim().toLowerCase() === "https",
    recognizedAsOwner: login !== undefined && policy.ownerLogins.includes(login),
  };
}

/** True when the request is on a remote host, came by HTTPS and names a login of the owner list. */
export function isTailnetOwner(request: FastifyRequest, policy: TailnetLoginPolicy): boolean {
  const check = checkTailnetOwner(request, policy);
  return check.hostAllowed && check.https && check.recognizedAsOwner;
}
