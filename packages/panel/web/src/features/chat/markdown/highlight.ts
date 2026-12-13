/**
 * Light syntax highlighting for the code blocks of a message: comments, strings, numbers and keywords, found by a
 * single scan of the code itself. It does not parse the language and has no dependency; a language it does not know is
 * drawn with strings, numbers and comments only. This reads program text, never the words of a message.
 */

export type TokenKind = "comment" | "string" | "number" | "keyword" | "plain";

export interface Token {
  kind: TokenKind;
  text: string;
}

interface Family {
  /** Source of the regular expression that matches a comment. */
  comments: string;
  keywords: ReadonlySet<string>;
  /** Whether `true`, `false` and `null` style words count as keywords for the family. */
  caseInsensitiveKeywords?: boolean;
}

const words = (list: string): ReadonlySet<string> => new Set(list.split(" "));

const C_LIKE = words(
  "abstract as async await break case catch class const continue default delete do else enum export extends " +
    "false final finally fn for from func function if impl implements import in interface is let match mod new null " +
    "nil of package private protected pub public return self static struct super switch this throw throws trait " +
    "true try type typeof undefined use val var void while with yield",
);
const SCRIPT = words(
  "and as assert async await break class continue def del elif else except False finally for from global if " +
    "import in is lambda None nonlocal not or pass raise return True try while with yield " +
    "case do done echo esac export fi function in local select then until set unset",
);
const SQL = words(
  "select from where insert into values update set delete create table alter drop index join left right inner " +
    "outer on group by order having limit offset and or not null as distinct union all primary key foreign " +
    "references default count sum avg min max",
);
const JSON_WORDS = words("true false null");

const FAMILIES: Record<string, Family> = {
  cLike: { comments: String.raw`\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)`, keywords: C_LIKE },
  script: { comments: String.raw`#[^\n]*`, keywords: SCRIPT },
  sql: {
    comments: String.raw`--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)`,
    keywords: SQL,
    caseInsensitiveKeywords: true,
  },
  json: { comments: "(?!)", keywords: JSON_WORDS },
  plain: { comments: "(?!)", keywords: new Set() },
};

const LANGUAGE_FAMILY: Record<string, keyof typeof FAMILIES> = {};
for (const [family, names] of Object.entries({
  cLike:
    "js javascript jsx ts typescript tsx java kotlin kt swift c cpp c++ cs csharp go golang rust rs php scala dart",
  script: "py python sh bash shell zsh ruby rb yaml yml toml dockerfile makefile r perl",
  sql: "sql postgres mysql sqlite",
  json: "json jsonc",
} as Record<string, string>)) {
  for (const name of names.split(" ")) LANGUAGE_FAMILY[name] = family;
}

/** The family used for a language name, or the one that only marks strings and numbers. */
function familyOf(language: string | null): Family {
  const key = language === null ? undefined : LANGUAGE_FAMILY[language.toLowerCase()];
  return FAMILIES[key ?? "plain"] ?? (FAMILIES.plain as Family);
}

const QUOTED = String.raw`"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?`;
const BACKTICKED = String.raw`\x60(?:\\.|[^\x60\\])*\x60?`;
const STRING = `${QUOTED}|${BACKTICKED}`;
const NUMBER = String.raw`\b\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\b0x[0-9a-fA-F]+\b`;
const WORD = String.raw`[A-Za-z_$][\w$]*`;

export function tokenize(code: string, language: string | null): Token[] {
  const family = familyOf(language);
  const pattern = new RegExp(
    `(?<comment>${family.comments})|(?<string>${STRING})|(?<number>${NUMBER})|(?<word>${WORD})`,
    "g",
  );
  const tokens: Token[] = [];
  let cursor = 0;
  const push = (kind: TokenKind, text: string) => {
    if (text === "") return;
    const last = tokens.at(-1);
    if (last?.kind === kind && kind === "plain") last.text += text;
    else tokens.push({ kind, text });
  };
  for (const match of code.matchAll(pattern)) {
    const index = match.index ?? 0;
    push("plain", code.slice(cursor, index));
    const groups = match.groups ?? {};
    const text = match[0];
    if (groups.comment !== undefined && groups.comment !== "") push("comment", text);
    else if (groups.string !== undefined) push("string", text);
    else if (groups.number !== undefined) push("number", text);
    else {
      const lookup = family.caseInsensitiveKeywords === true ? text.toLowerCase() : text;
      push(family.keywords.has(lookup) ? "keyword" : "plain", text);
    }
    cursor = index + text.length;
  }
  push("plain", code.slice(cursor));
  return tokens;
}
