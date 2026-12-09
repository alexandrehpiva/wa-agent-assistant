/**
 * Secret redactor for transcript excerpts (the secrets policy of the threat model).
 * Format-pattern based, best effort: it does not catch arbitrary secrets in prose. Each occurrence becomes
 * `[redacted:<type>]`. Replaceable by injection (the replies module's redactor can take over later).
 */

export interface RedactionResult {
  text: string;
  count: number;
}
export type Redactor = (text: string) => RedactionResult;

interface Rule {
  type: string;
  pattern: RegExp;
  replace?: (match: string, ...groups: string[]) => string;
}

const MARK = (type: string) => `[redacted:${type}]`;

const RULES: Rule[] = [
  {
    type: "private_key",
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  },
  { type: "api_key", pattern: /\bsk-[A-Za-z0-9_-]{16,}/g },
  { type: "aws_key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { type: "github_token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,})/g },
  { type: "slack_token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { type: "google_key", pattern: /\bAIza[0-9A-Za-z_-]{35}/g },
  { type: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  {
    type: "authorization",
    pattern: /\b(Authorization\s*:\s*)(?:Bearer|Basic|Token)?\s*[A-Za-z0-9._~+/=-]{8,}/gi,
    replace: (_m, head) => `${head}${MARK("authorization")}`,
  },
  { type: "bearer", pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi },
  {
    type: "url_credentials",
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi,
    replace: (_m, scheme) => `${scheme}${MARK("url_credentials")}@`,
  },
  {
    type: "credential",
    pattern:
      /\b([A-Za-z0-9_-]*(?:password|passwd|senha|segredo|secret|token|api[_-]?key)[A-Za-z0-9_-]*["']?)(\s*[:=]\s*)(?!\[redacted)(?:"[^"\n]*"|'[^'\n]*'|[^\s"',;]+)/gi,
    replace: (_m, key, sep) => `${key}${sep}${MARK("credential")}`,
  },
  {
    // "my password is hunter22x" / "a senha é abc123xyz": the value has a digit or a symbol.
    type: "secret_in_prose",
    pattern:
      /\b((?:pass(?:word|phrase|code)?|pin|senha|segredo|secret|token)\s+(?:is|was|will be|=|é|eh|era|foi|:)\s+["'“]?)(?!\[redacted)(?=[^\s"',;”]*[\d!@#$%^&*_+=/-])([^\s"',;”]{4,})/giu,
    replace: (_m, head) => `${head}${MARK("secret_in_prose")}`,
  },
];

/** High entropy only outside code blocks (a hash inside a code block is usually legitimate). */
const ENTROPY_RULES: Rule[] = [
  { type: "hex_secret", pattern: /\b[0-9a-fA-F]{40,}\b/g },
  {
    type: "base64_secret",
    pattern: /\b(?=[A-Za-z0-9+]*[0-9])(?=[A-Za-z0-9+]*[A-Z])(?=[A-Za-z0-9+]*[a-z])[A-Za-z0-9+]{40,}={0,2}/g,
  },
];

function apply(text: string, rule: Rule, counter: { n: number }): string {
  return text.replace(rule.pattern, (...args: unknown[]) => {
    counter.n += 1;
    const groups = args.slice(1, -2) as string[];
    return rule.replace ? rule.replace(args[0] as string, ...groups) : MARK(rule.type);
  });
}

/** Creates a redactor; `knownSecrets` returns literal values known to the daemon (run tokens etc.). */
export function createRedactor(knownSecrets: () => readonly string[] = () => []): Redactor {
  return (input) => {
    const counter = { n: 0 };
    let text = input;
    for (const secret of knownSecrets()) {
      if (secret.length >= 8 && text.includes(secret)) {
        const parts = text.split(secret);
        counter.n += parts.length - 1;
        text = parts.join(MARK("known_secret"));
      }
    }
    for (const rule of RULES) text = apply(text, rule, counter);
    const segments = text.split("```");
    for (let i = 0; i < segments.length; i += 2) {
      let seg = segments[i] ?? "";
      for (const rule of ENTROPY_RULES) seg = apply(seg, rule, counter);
      segments[i] = seg;
    }
    return { text: segments.join("```"), count: counter.n };
  };
}

export const defaultRedactor: Redactor = createRedactor();
