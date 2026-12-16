/**
 * Pages of the Tailscale identity sign-in (ADR 0005). They are shown to a person in a browser, so the text is
 * pt-BR. They report what Tailscale said in a form that is safe to read aloud: the login is masked.
 */
import type { FastifyRequest } from "fastify";

/** Query marker that tells `/` the identity sign-in was just tried, so it must not redirect again. */
export const TAILNET_RETRY_QUERY = "login=tailnet";

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** `a***@example.com`: enough to tell two accounts apart without exposing the login. */
export function maskLogin(login: string | undefined): string {
  if (login === undefined || login.trim() === "") return "nenhum";
  const [name = "", domain] = login.trim().split("@");
  const first = name.slice(0, 1);
  return domain === undefined ? `${first}***` : `${first}***@${domain}`;
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:2rem auto;padding:0 1rem}code{background:#8882;padding:.1em .3em;border-radius:3px}</style>
</head><body>${body}</body></html>`;
}

/** The page that keeps the session cookie and then moves on by a navigation the page itself starts. */
export function signedInPage(): string {
  const target = `/?${TAILNET_RETRY_QUERY}`;
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta http-equiv="refresh" content="0;url=${target}"><meta name="robots" content="noindex">
<title>Entrando...</title></head><body><p>Entrando no painel...</p>
<script>location.replace(${JSON.stringify(target)});</script></body></html>`;
}

export interface TailnetReport {
  request: FastifyRequest;
  hostAllowed: boolean;
  https: boolean;
  recognizedAsOwner: boolean;
}

function report(input: TailnetReport): string {
  const login = input.request.headers["tailscale-user-login"];
  const reported = typeof login === "string" ? login : undefined;
  const yes = (value: boolean): string => (value ? "sim" : "não");
  return `<ul>
<li>Login informado pelo Tailscale: <code>${escapeHtml(maskLogin(reported))}</code></li>
<li>Reconhecido como dono do painel: ${yes(input.recognizedAsOwner)}</li>
<li>Endereço permitido: ${yes(input.hostAllowed)}</li>
<li>Conexão por https: ${yes(input.https)}</li>
</ul>`;
}

/** Shown when the sign-in was refused: says why, without any secret. */
export function refusedPage(input: TailnetReport): string {
  return page(
    "Entrada recusada",
    `<h1>Não foi possível entrar pelo Tailscale</h1>
<p>O painel não reconheceu este acesso como o do dono.</p>${report(input)}`,
  );
}

/** Shown instead of a redirect loop when the browser did not give the session cookie back. */
export function cookieLostPage(input: TailnetReport): string {
  return page(
    "Sessão não guardada",
    `<h1>Não consegui guardar a sessão neste navegador</h1>
<p>O Tailscale confirmou quem você é, mas o navegador não devolveu o cookie de sessão. Isso costuma
acontecer quando o endereço é aberto por um link de outro aplicativo, ou quando os cookies estão bloqueados.</p>
<p>Digite o endereço do painel na barra do navegador, ou <a href="/">tente de novo</a>, e confira se os
cookies deste site estão permitidos.</p>${report(input)}`,
  );
}
