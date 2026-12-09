/**
 * Secret redactor. Runs on every outbound assistant text, on approval summaries and on session excerpts. Each
 * occurrence becomes `[redacted:<type>]` and is counted (the count goes to the audit log; the original text is
 * never recorded).
 *
 * Honest limits: it is pattern based. It does not catch an arbitrary secret in prose, nor a secret broken by
 * spaces or encoded another way. What prevents secret files from being read is the earlier layer (the
 * `permissions.deny` rules and the absence of built-in tools).
 */

export interface RedactionResult {
  text: string;
  /** Total number of replaced spans. */
  redactions: number;
  /** Count per type (only types that occurred). */
  counts: Record<string, number>;
}

export interface RedactOptions {
  /**
   * Keeps http(s) links out of the high-entropy rule. A listing or product link has long random-looking segments
   * that this rule mistakes for a secret, and a masked link does not open. The named secret patterns (credentials
   * in the URL, known token, `token=` etc.) still apply inside the link.
   */
  keepUrls?: boolean;
}

export interface Redactor {
  redact(text: string, options?: RedactOptions): RedactionResult;
  /** Registers a secret value known to the daemon (run token, MCP token). Kept in memory only. */
  registerSecret(value: string): void;
  clearSecrets(): void;
}

interface Pattern {
  type: string;
  regex: RegExp;
  /** When present, decides the replacement text from the matched span. */
  replace?: (match: string, ...groups: string[]) => string;
}

const tag = (type: string): string => `[redacted:${type}]`;

/**
 * Secret stated in prose ("my password is hunter22x", "a senha é abc123xyz"): keyword + verb + value. The value
 * must contain a digit or symbol so that "the token is expired" passes. A letters-only secret ("correct horse
 * battery") stays out of reach: that is the documented limit of pattern-based redaction.
 */
const PROSE_SECRET =
  /\b((?:pass(?:word|phrase|code)?|pin|senha|segredo|secret|token)\s+(?:is|was|will be|=|é|eh|era|foi|:)\s+["'“]?)(?!\[redacted:)(?=[^\s"',;”]*[\d!@#$%^&*_+=/-])([^\s"',;”]{4,})/giu;

/** Specific patterns, applied in order (most specific first) in any context. */
const SPECIFIC_PATTERNS: readonly Pattern[] = [
  {
    type: "private_key",
    // Includes a block without the `END` (truncated): erases up to the end of the text, the safe side.
    regex:
      /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  },
  { type: "anthropic_key", regex: /\bsk-ant-[A-Za-z0-9_-]{16,}/g },
  // `sk-` followed by 20+ characters with at least one digit (avoids hyphenated words such as `sk-learn-...`).
  { type: "openai_key", regex: /\bsk-(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{20,}/g },
  { type: "aws_access_key_id", regex: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA)[A-Z0-9]{16}\b/g },
  { type: "github_token", regex: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g },
  { type: "slack_token", regex: /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g },
  { type: "slack_webhook", regex: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]{20,}/g },
  { type: "google_api_key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { type: "jwt", regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  {
    type: "authorization_header",
    regex: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  },
  {
    type: "url_credentials",
    regex: /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi,
    replace: (_m, scheme) => `${scheme}${tag("url_credentials")}@`,
  },
  {
    type: "secret_assignment",
    // `password: x`, `API_KEY=x`, `client_secret = "x"`: keeps the key and erases only the value.
    regex:
      /\b((?:pass(?:word|wd)?|senha|segredo|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?token)\w*\s*[:=]\s*["']?)(?!\[redacted:)([^\s"',;]{6,})/gi,
    replace: (_m, prefix) => `${prefix}${tag("secret_assignment")}`,
  },
  {
    type: "secret_in_prose",
    regex: PROSE_SECRET,
    replace: (_m, prefix) => `${prefix}${tag("secret_in_prose")}`,
  },
];

const HEX_RUN = /\b[A-Fa-f0-9]{40,}\b/g;
const BASE64ISH_RUN = /(?<![A-Za-z0-9+_-])[A-Za-z0-9+_-]{40,}={0,2}(?![A-Za-z0-9+_-])/g;
const FENCE = /(```[\s\S]*?(?:```|$))/g;
/** http(s) link up to the first space or common markdown/quote delimiter. */
const URL_SPAN = /(https?:\/\/[^\s<>()[\]"'`]+)/gi;

/** Shannon entropy in bits per character. */
function entropy(value: string): number {
  const freq = new Map<string, number>();
  for (const ch of value) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of freq.values()) {
    const p = n / value.length;
    h -= p * Math.log2(p);
  }
  return h;
}

function looksLikeSecretBlob(value: string): boolean {
  if (!/\d/.test(value) || !/[A-Za-z]/.test(value)) return false;
  return entropy(value) >= 3.5;
}

function bump(counts: Record<string, number>, type: string, by = 1): void {
  counts[type] = (counts[type] ?? 0) + by;
}

/** Creates a redactor with an (optional) list of known secrets. Each instance has its own list. */
export function createRedactor(initialSecrets: readonly string[] = []): Redactor {
  const secrets = new Set<string>(initialSecrets.filter((s) => s.length >= 8));
  return {
    registerSecret(value) {
      // Values that are too short would erase ordinary text: only secrets of 8+ characters are kept.
      if (value.length >= 8) secrets.add(value);
    },
    clearSecrets() {
      secrets.clear();
    },
    redact(input, options = {}) {
      const counts: Record<string, number> = {};
      let text = input;

      // Known secrets first (exact comparison, longest to shortest).
      for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
        if (!text.includes(secret)) continue;
        const parts = text.split(secret);
        bump(counts, "known_secret", parts.length - 1);
        text = parts.join(tag("known_secret"));
      }

      for (const pattern of SPECIFIC_PATTERNS) {
        text = text.replace(pattern.regex, (...args: unknown[]) => {
          bump(counts, pattern.type);
          const groups = args.slice(0, -2).map(String);
          return pattern.replace ? pattern.replace(...(groups as [string, ...string[]])) : tag(pattern.type);
        });
      }

      // High entropy: only outside code blocks (legitimate identifiers and hashes live there).
      text = text
        .split(FENCE)
        .map((segment, index) => {
          if (index % 2 === 1) return segment;
          const pieces = options.keepUrls ? segment.split(URL_SPAN) : [segment];
          return pieces
            .map((piece, pieceIndex) => {
              if (options.keepUrls && pieceIndex % 2 === 1) return piece;
              let out = piece.replace(HEX_RUN, () => {
                bump(counts, "high_entropy_hex");
                return tag("high_entropy_hex");
              });
              out = out.replace(BASE64ISH_RUN, (blob) => {
                if (!looksLikeSecretBlob(blob)) return blob;
                bump(counts, "high_entropy_base64");
                return tag("high_entropy_base64");
              });
              return out;
            })
            .join("");
        })
        .join("");

      const redactions = Object.values(counts).reduce((a, b) => a + b, 0);
      return { text, redactions, counts };
    },
  };
}

/** Redactor with no known secrets, for direct use. */
export const defaultRedactor: Redactor = createRedactor();

export function redactSecrets(text: string, options?: RedactOptions): RedactionResult {
  return defaultRedactor.redact(text, options);
}
