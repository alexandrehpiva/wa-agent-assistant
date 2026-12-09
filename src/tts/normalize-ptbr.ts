/**
 * pt-BR text normalization for speech. Pure function, used before any engine: what comes out is read as is. The
 * Portuguese words in the rule tables and replacements below are language data (the spoken forms). Order of the
 * steps (each assumes the previous one):
 *
 * 1. Markdown: code blocks become "Segue um trecho de código."; tables become "column: value"; headings, lists and
 *    quotes become sentences; emphasis, links and inline code lose their markup.
 * 2. URLs, e-mails, file paths and long codes (hex, UUID, hashes) become a short description.
 * 3. Emojis disappear; arrows become a comma.
 * 4. Abbreviations are expanded (this also avoids cutting a sentence at the abbreviation's period).
 * 5. Numbers: currency, percentages, dates, times, phone numbers and documents (digit by digit), units, ordinals,
 *    acronyms with a number, ranges, decimals and pt-BR integers.
 * 6. Acronyms of 2 to 5 capital letters are spelled out, except those spoken as a word (`SPOKEN_ACRONYMS`).
 * 7. Punctuation: a dash becomes a comma, an ellipsis becomes a pause, quotes disappear.
 *
 * Paragraphs come out separated by a blank line (the `chunker` uses it for the longer pause).
 */

// ---------------------------------------------------------------------------------------------------------------
// Numbers in words
// ---------------------------------------------------------------------------------------------------------------

export type Gender = "m" | "f";

const UNITS = [
  "zero",
  "um",
  "dois",
  "três",
  "quatro",
  "cinco",
  "seis",
  "sete",
  "oito",
  "nove",
  "dez",
  "onze",
  "doze",
  "treze",
  "catorze",
  "quinze",
  "dezesseis",
  "dezessete",
  "dezoito",
  "dezenove",
];
const TENS = [
  "",
  "",
  "vinte",
  "trinta",
  "quarenta",
  "cinquenta",
  "sessenta",
  "setenta",
  "oitenta",
  "noventa",
];
const HUNDREDS = [
  "",
  "cento",
  "duzentos",
  "trezentos",
  "quatrocentos",
  "quinhentos",
  "seiscentos",
  "setecentos",
  "oitocentos",
  "novecentos",
];
/** Scales above a thousand: [singular, plural]. */
const SCALES: ReadonlyArray<readonly [string, string]> = [
  ["milhão", "milhões"],
  ["bilhão", "bilhões"],
  ["trilhão", "trilhões"],
];
/** Above this the number is read digit by digit. */
const MAX_CARDINAL = 999_999_999_999_999;

function unitWord(n: number, gender: Gender): string {
  if (gender === "f" && n === 1) return "uma";
  if (gender === "f" && n === 2) return "duas";
  return UNITS[n] ?? String(n);
}

function hundredWord(h: number, gender: Gender): string {
  const word = HUNDREDS[h] ?? "";
  return gender === "f" && h >= 2 ? word.replace(/os$/, "as") : word;
}

function below100(n: number, gender: Gender): string {
  if (n < 20) return unitWord(n, gender);
  const tens = TENS[Math.floor(n / 10)] ?? "";
  const unit = n % 10;
  return unit === 0 ? tens : `${tens} e ${unitWord(unit, gender)}`;
}

function below1000(n: number, gender: Gender): string {
  if (n === 100) return "cem";
  const h = Math.floor(n / 100);
  const rest = n % 100;
  const words: string[] = [];
  if (h > 0) words.push(hundredWord(h, gender));
  if (rest > 0) words.push(below100(rest, gender));
  return words.join(" e ");
}

/**
 * Integer in words in pt-BR. "e" (and) links the last group when it is below a hundred or a round number of
 * hundreds ("mil e quinhentos", "dois mil e vinte e seis"); otherwise a comma ("quarenta e oito mil, setecentos e
 * cinquenta"). Feminine gender applies to units, hundreds and thousands ("duas mil e duzentas"), not to million (a
 * noun).
 */
export function cardinal(n: number, gender: Gender = "m"): string {
  if (!Number.isSafeInteger(n) || n < 0 || n > MAX_CARDINAL) return digitsAloud(String(n));
  if (n === 0) return "zero";
  const groups: number[] = [];
  for (let rest = n; rest > 0; rest = Math.floor(rest / 1000)) groups.push(rest % 1000);
  const words: Array<{ text: string; value: number }> = [];
  for (let i = groups.length - 1; i >= 0; i--) {
    const value = groups[i] ?? 0;
    if (value === 0) continue;
    let text: string;
    if (i === 0) text = below1000(value, gender);
    else if (i === 1) text = value === 1 ? "mil" : `${below1000(value, gender)} mil`;
    else {
      const [singular, plural] = SCALES[i - 2] ?? ["", ""];
      text = value === 1 ? `um ${singular}` : `${below1000(value, "m")} ${plural}`;
    }
    words.push({ text, value });
  }
  let out = words[0]?.text ?? "";
  for (let i = 1; i < words.length; i++) {
    const current = words[i];
    if (!current) continue;
    const isLast = i === words.length - 1;
    const joinWithE = isLast && (current.value < 100 || current.value % 100 === 0);
    out += `${joinWithE ? " e " : ", "}${current.text}`;
  }
  return out;
}

const ORDINAL_UNITS = [
  "",
  "primeiro",
  "segundo",
  "terceiro",
  "quarto",
  "quinto",
  "sexto",
  "sétimo",
  "oitavo",
  "nono",
];
const ORDINAL_TENS = [
  "",
  "décimo",
  "vigésimo",
  "trigésimo",
  "quadragésimo",
  "quinquagésimo",
  "sexagésimo",
  "septuagésimo",
  "octogésimo",
  "nonagésimo",
];
const ORDINAL_HUNDREDS = [
  "",
  "centésimo",
  "ducentésimo",
  "trecentésimo",
  "quadringentésimo",
  "quingentésimo",
  "sexcentésimo",
  "septingentésimo",
  "octingentésimo",
  "noningentésimo",
];

/** Ordinal in words from 1 to 999 ("vigésimo primeiro", "segunda"); outside that, the cardinal. */
export function ordinal(n: number, gender: Gender = "m"): string {
  if (!Number.isInteger(n) || n < 1 || n > 999) return cardinal(n, gender);
  const words = [
    ORDINAL_HUNDREDS[Math.floor(n / 100)] ?? "",
    ORDINAL_TENS[Math.floor((n % 100) / 10)] ?? "",
    ORDINAL_UNITS[n % 10] ?? "",
  ].filter((w) => w.length > 0);
  return words.map((w) => (gender === "f" ? w.replace(/o$/, "a") : w)).join(" ");
}

/** Digits read one by one, in groups of three (the last group never ends up with a single digit). */
export function digitsAloud(digits: string): string {
  const only = digits.replace(/\D/g, "");
  if (only.length === 0) return "";
  const groups: string[] = [];
  for (let i = 0; i < only.length; i += 3) groups.push(only.slice(i, i + 3));
  const last = groups[groups.length - 1];
  if (groups.length > 1 && last !== undefined && last.length === 1) {
    groups.pop();
    groups[groups.length - 1] += last;
  }
  return groups.map((g) => [...g].map((d) => UNITS[Number(d)]).join(" ")).join(", ");
}

/** Digit groups already separated in the original (phone, tax id): each group read digit by digit. */
function digitGroupsAloud(raw: string): string {
  return (raw.match(/\d+/g) ?? []).map((g) => [...g].map((d) => UNITS[Number(d)]).join(" ")).join(", ");
}

/** Decimal part: with a leading zero (or long), digit by digit; otherwise as a number ("3,14" = três vírgula catorze). */
function decimalPart(digits: string): string {
  if (digits.startsWith("0") || digits.length > 3) return [...digits].map((d) => UNITS[Number(d)]).join(" ");
  return cardinal(Number(digits));
}

/** pt-BR written number ("48.750", "3,5", "1.234,56") in words; `null` if it is not a number of that format. */
export function numberWords(raw: string, gender: Gender = "m"): string | null {
  const match = /^(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d+))?$/.exec(raw);
  if (!match) return null;
  const intDigits = (match[1] ?? "").replace(/\./g, "");
  const intValue = Number(intDigits);
  if (!Number.isSafeInteger(intValue) || intValue > MAX_CARDINAL) return digitsAloud(intDigits);
  const intText = cardinal(intValue, gender);
  return match[2] === undefined ? intText : `${intText} vírgula ${decimalPart(match[2])}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Editable tables
// ---------------------------------------------------------------------------------------------------------------

/** Names of the letters in pt-BR, to spell out acronyms. */
export const LETTER_NAMES: Readonly<Record<string, string>> = {
  A: "á",
  B: "bê",
  C: "cê",
  D: "dê",
  E: "é",
  F: "efe",
  G: "gê",
  H: "agá",
  I: "i",
  J: "jota",
  K: "cá",
  L: "éle",
  M: "eme",
  N: "ene",
  O: "ó",
  P: "pê",
  Q: "quê",
  R: "erre",
  S: "esse",
  T: "tê",
  U: "u",
  V: "vê",
  W: "dáblio",
  X: "xis",
  Y: "ípsilon",
  Z: "zê",
};

/**
 * Acronyms spoken as a word in pt-BR (the rest are spelled out). Editable: each entry has a test. The key is the
 * acronym in capitals; the value is how it is sent to the engine.
 */
export const SPOKEN_ACRONYMS: Readonly<Record<string, string>> = {
  PIX: "Pix",
  ONU: "Onu",
  SUS: "Sus",
  FAQ: "Faq",
  OK: "okei",
  CEP: "Cep",
  NASA: "Nasa",
  FIFA: "Fifa",
  OTAN: "Otan",
  ENEM: "Enem",
  SESC: "Sesc",
  SENAI: "Senai",
  BRICS: "Brics",
  UNICEF: "Unicef",
};

const MONTHS = [
  "",
  "janeiro",
  "fevereiro",
  "março",
  "abril",
  "maio",
  "junho",
  "julho",
  "agosto",
  "setembro",
  "outubro",
  "novembro",
  "dezembro",
];

interface UnitWord {
  singular: string;
  plural: string;
  gender: Gender;
}

/** Units read after a number ("200 ms" = duzentos milissegundos). */
const UNITS_TABLE: Readonly<Record<string, UnitWord>> = {
  ms: { singular: "milissegundo", plural: "milissegundos", gender: "m" },
  s: { singular: "segundo", plural: "segundos", gender: "m" },
  seg: { singular: "segundo", plural: "segundos", gender: "m" },
  min: { singular: "minuto", plural: "minutos", gender: "m" },
  h: { singular: "hora", plural: "horas", gender: "f" },
  "km/h": { singular: "quilômetro por hora", plural: "quilômetros por hora", gender: "m" },
  km: { singular: "quilômetro", plural: "quilômetros", gender: "m" },
  m: { singular: "metro", plural: "metros", gender: "m" },
  cm: { singular: "centímetro", plural: "centímetros", gender: "m" },
  mm: { singular: "milímetro", plural: "milímetros", gender: "m" },
  kg: { singular: "quilo", plural: "quilos", gender: "m" },
  TB: { singular: "terabyte", plural: "terabytes", gender: "m" },
  GB: { singular: "gigabyte", plural: "gigabytes", gender: "m" },
  MB: { singular: "megabyte", plural: "megabytes", gender: "m" },
  KB: { singular: "kilobyte", plural: "kilobytes", gender: "m" },
  kB: { singular: "kilobyte", plural: "kilobytes", gender: "m" },
  Mbps: { singular: "megabit por segundo", plural: "megabits por segundo", gender: "m" },
  kbps: { singular: "kilobit por segundo", plural: "kilobits por segundo", gender: "m" },
};

interface Currency {
  singular: string;
  plural: string;
}

const CURRENCIES: Readonly<Record<string, Currency>> = {
  R$: { singular: "real", plural: "reais" },
  US$: { singular: "dólar", plural: "dólares" },
  "€": { singular: "euro", plural: "euros" },
};

/** Abbreviations: [regex, expansion]. Order matters ("Dra." before "Dr."). */
const ABBREVIATIONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}])Dra\.(?=\s)/gu, "doutora"],
  [/(?<![\p{L}])Dr\.(?=\s)/gu, "doutor"],
  [/(?<![\p{L}])Srta\.(?=\s)/gu, "senhorita"],
  [/(?<![\p{L}])Sra\.(?=\s)/gu, "senhora"],
  [/(?<![\p{L}])Sr\.(?=\s)/gu, "senhor"],
  [/(?<![\p{L}])Profa\.(?=\s)/gu, "professora"],
  [/(?<![\p{L}])Prof\.(?=\s)/gu, "professor"],
  [/(?<![\p{L}])Eng\.(?=\s)/gu, "engenheiro"],
  [/(?<![\p{L}])Av\.(?=\s)/gu, "avenida"],
  [/(?<![\p{L}])[Pp]ág\.(?=\s)/gu, "página"],
  [/(?<![\p{L}])[Tt]el\.(?=\s)/gu, "telefone"],
  [/(?<![\p{L}])[Oo]bs\.(?=\s|:)/gu, "observação"],
  [/(?<![\p{L}])[Aa]prox\.(?=\s)/gu, "aproximadamente"],
  [/(?<![\p{L}])[Pp]\.\s?ex\./gu, "por exemplo"],
  [/(?<![\p{L}])[Ee]x\.:/gu, "exemplo:"],
  [/(?<![\p{L}])vs\.(?=\s)/gu, "versus"],
  [/(?<![\p{L}])[Nn]\.?\s?[º°](?=\s?\d)/gu, "número"],
];

// ---------------------------------------------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------------------------------------------

const TERMINAL = /[.!?…:;]$/;

function withTerminal(sentence: string): string {
  const trimmed = sentence.trim();
  if (trimmed.length === 0) return "";
  return TERMINAL.test(trimmed) ? trimmed : `${trimmed}.`;
}

function capitalize(text: string): string {
  return text.length === 0 ? text : (text[0] ?? "").toUpperCase() + text.slice(1);
}

/** Lowercases the first letter, unless the word is an acronym ("Rodar" becomes "rodar", "API" stays). */
function lowerFirst(text: string): string {
  return /^\p{Lu}\p{Ll}/u.test(text) ? (text[0] ?? "").toLowerCase() + text.slice(1) : text;
}

/** Numbered list item: "primeiro" up to the tenth; after that "item onze". */
export function listOrdinal(n: number): string {
  return n >= 1 && n <= 10 ? ordinal(n) : `item ${cardinal(n)}`;
}

const TABLE_SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function tableCells(line: string): string[] {
  const cells = line.trim().split("|");
  if (cells[0]?.trim() === "") cells.shift();
  if (cells[cells.length - 1]?.trim() === "") cells.pop();
  return cells.map((c) => c.trim());
}

/** Step 1: Markdown line by line. Returns text with paragraphs separated by a blank line. */
function stripMarkdown(text: string): string {
  const fenced = text.replace(
    /^[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]{0,3}\1[^\n]*$|(?![\s\S]))/gm,
    "\n\nSegue um trecho de código.\n\n",
  );
  const lines = fenced.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const next = lines[i + 1];
    // Table: header with "|", separator line, data rows.
    if (line.includes("|") && next !== undefined && TABLE_SEPARATOR.test(next)) {
      const header = tableCells(line);
      i += 2;
      const rows: string[] = [];
      while (i < lines.length && (lines[i] ?? "").includes("|")) {
        const cells = tableCells(lines[i] ?? "");
        const pairs = cells
          .map((cell, c) => (cell.length === 0 ? "" : header[c] ? `${header[c]}: ${cell}` : cell))
          .filter((p) => p.length > 0);
        if (pairs.length > 0) rows.push(withTerminal(pairs.join(", ")));
        i++;
      }
      i--;
      out.push("", ...rows, "");
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push("");
      continue;
    }
    const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      out.push("", withTerminal(heading[1] ?? ""), "");
      continue;
    }
    let body = line.replace(/^\s*(?:>\s?)+/, "");
    const bullet = /^\s*[-*+•]\s+(.*)$/.exec(body);
    const numbered = /^\s*(\d{1,3})[.)]\s+(.*)$/.exec(body);
    if (bullet) body = withTerminal(bullet[1] ?? "");
    else if (numbered)
      body = withTerminal(
        `${capitalize(listOrdinal(Number(numbered[1])))}, ${lowerFirst(numbered[2] ?? "")}`,
      );
    out.push(body);
  }
  return out
    .join("\n")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, "$1")
    .replace(/<((?:https?:\/\/|mailto:)[^>\s]+)>/g, "$1")
    .replace(/<\/?[a-zA-Z][^>]*>/g, " ")
    .replace(/(\*\*|__)(?=\S)([\s\S]+?)(?<=\S)\1/g, "$2")
    .replace(/(?<![\w*])\*(?=\S)([^*\n]+?)(?<=\S)\*(?![\w*])/g, "$1")
    .replace(/(?<![\p{L}\p{N}_])_(?=\S)([^_\n]+?)(?<=\S)_(?![\p{L}\p{N}_])/gu, "$1")
    .replace(/~~(?=\S)([^~\n]+?)(?<=\S)~~/g, "$1")
    .replace(/`+([^`\n]*)`+/g, "$1");
}

/** Inline numbered list ("passos: 1) revisar; 2) agendar") becomes "primeiro, revisar; segundo, agendar". */
function inlineEnumerators(text: string): string {
  return text.replace(
    /(^|[\s:;,])(\d{1,2})\)\s+/gm,
    (_m, before: string, n: string) => `${before}${listOrdinal(Number(n))}, `,
  );
}

function spokenDomain(host: string): string {
  return host
    .replace(/^www\./i, "")
    .replace(/:\d+$/, "")
    .split(".")
    .filter((label) => label.length > 0)
    .join(" ponto ");
}

/** Step 2: URLs, e-mails, paths and codes. */
function replaceLinksAndCodes(text: string): string {
  let out = text.replace(
    /\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi,
    (url: string, offset: number, all: string) => {
      const trailing = /[.,;:!?)\]]+$/.exec(url)?.[0] ?? "";
      const clean = trailing ? url.slice(0, -trailing.length) : url;
      const host = clean.replace(/^https?:\/\//i, "").split(/[/?#]/)[0] ?? "";
      const domain = spokenDomain(host);
      const before = all.slice(Math.max(0, offset - 25), offset);
      const spoken = /\blinks?\b/i.test(before) ? domain : `um link de ${domain}`;
      return `${spoken}${trailing}`;
    },
  );
  out = out.replace(
    /(?<![\w.+-])[\w.+-]+@([\w-]+(?:\.[\w-]+)+)/g,
    (_m, domain: string) => `um e-mail de ${spokenDomain(domain)}`,
  );
  out = out.replace(/(?<![\w])[A-Za-z]:\\[^\s]+/g, "um caminho de arquivo");
  out = out.replace(
    /(?<![\w/~.])(?:(?:~|\.{1,2})\/(?:[\w.@-]+\/?)+|\/[\w.@-]+(?:\/[\w.@-]+)+\/?)/g,
    (path: string) => `um caminho de arquivo${/\.+$/.exec(path)?.[0] ?? ""}`,
  );
  out = out.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "um código");
  out = out.replace(/\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,}\b/gi, "um código");
  out = out.replace(/(?<![\w-])(?=[\w+/=-]*\d)(?=[\w+/=-]*[A-Za-z])[\w+/=-]{24,}/g, "um código");
  return out;
}

/** Step 3: emojis and arrows. */
function replaceSymbols(text: string): string {
  return text
    .replace(/\s*(?:->|=>|→|⇒|➜|➔|➡|⟶|←|⇐|↔|⇔)\s*/g, ", ")
    .replace(
      /\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|\uFE0F|\u200D|\u20E3|[✓✗✘]/gu,
      "",
    );
}

/** Step 4: abbreviations. Keeps the capital at the start of a sentence. */
function expandAbbreviations(text: string): string {
  let out = text;
  for (const [pattern, word] of ABBREVIATIONS) {
    out = out.replace(pattern, (_m: string, offset: number, all: string) => {
      const before = all.slice(0, offset);
      const atStart = /(^|[.!?…]\s+|\n\s*)$/.test(before);
      return atStart ? capitalize(word) : word;
    });
  }
  return out
    .replace(/(?<![\p{L}])etc\.(?=\s+[\p{Lu}]|\s*$)/gmu, "etcétera.")
    .replace(/(?<![\p{L}])etc\./gu, "etcétera");
}

function moneyWords(currency: Currency, intValue: number, cents: number): string {
  const parts: string[] = [];
  if (intValue > 0) {
    const roundMillion = intValue >= 1_000_000 && intValue % 1_000_000 === 0;
    const noun = intValue === 1 ? currency.singular : `${roundMillion ? "de " : ""}${currency.plural}`;
    parts.push(`${cardinal(intValue)} ${noun}`);
  }
  if (cents > 0) parts.push(`${cardinal(cents)} ${cents === 1 ? "centavo" : "centavos"}`);
  return parts.length === 0 ? `zero ${currency.plural}` : parts.join(" e ");
}

const MULTIPLIERS: Readonly<Record<string, string>> = {
  mil: "mil",
  milhão: "milhão",
  milhões: "milhões",
  mi: "milhões",
  bilhão: "bilhão",
  bilhões: "bilhões",
  bi: "bilhões",
};

function timeWords(hours: number, minutes: number): string {
  if (minutes === 0) return `${cardinal(hours, "f")} ${hours === 1 ? "hora" : "horas"}`;
  return `${cardinal(hours, "f")} e ${cardinal(minutes)}`;
}

function dateWords(day: number, month: number, year: string | undefined): string | null {
  if (day < 1 || day > 31 || month < 1 || month > 12) return null;
  const dayText = day === 1 ? "primeiro" : cardinal(day);
  const yearText = year === undefined ? "" : ` de ${cardinal(Number(year))}`;
  return `${dayText} de ${MONTHS[month]}${yearText}`;
}

function spell(letters: string): string {
  return [...letters].map((l) => LETTER_NAMES[l] ?? l).join(" ");
}

function acronymWords(letters: string): string {
  return SPOKEN_ACRONYMS[letters] ?? spell(letters);
}

const NOT_WORD_BEFORE = "(?<![\\p{L}\\p{N}])";
const NOT_WORD_AFTER = "(?![\\p{L}\\p{N}])";

/** Step 5: numbers, in the order that keeps one pattern from eating another. */
function replaceNumbers(text: string): string {
  let out = text;
  // Currency with a multiplier: "R$ 3 milhões" = três milhões de reais; "R$ 2 mil" = dois mil reais.
  out = out.replace(
    /(R\$|US\$|€)\s?(\d+)(?:,(\d+))?\s(mil|milhão|milhões|mi|bilhão|bilhões|bi)(?![\p{L}])/gu,
    (_m, symbol: string, int: string, dec: string | undefined, mult: string) => {
      const currency = CURRENCIES[symbol] ?? { singular: "", plural: "" };
      const multiplier = MULTIPLIERS[mult] ?? mult;
      const value =
        dec === undefined ? cardinal(Number(int)) : `${cardinal(Number(int))} vírgula ${decimalPart(dec)}`;
      return `${value} ${multiplier}${multiplier === "mil" ? "" : " de"} ${currency.plural}`;
    },
  );
  // Currency: "R$ 48.750,00" = quarenta e oito mil, setecentos e cinquenta reais.
  out = out.replace(
    /(R\$|US\$|€)\s?(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?(?!\d)/g,
    (_m, symbol: string, int: string, cents: string | undefined) => {
      const currency = CURRENCIES[symbol] ?? { singular: "", plural: "" };
      const intValue = Number(int.replace(/\./g, ""));
      const centsValue = cents === undefined ? 0 : Number(cents.padEnd(2, "0"));
      return moneyWords(currency, intValue, centsValue);
    },
  );
  // Percentage.
  out = out.replace(
    /(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d+))?\s?%/g,
    (_m, int: string, dec: string | undefined) =>
      `${numberWords(dec === undefined ? int : `${int},${dec}`) ?? int} por cento`,
  );
  // ISO date and dd/mm/yyyy.
  out = out.replace(
    new RegExp(`${NOT_WORD_BEFORE}(\\d{4})-(\\d{2})-(\\d{2})${NOT_WORD_AFTER}`, "gu"),
    (m, y: string, mo: string, d: string) => dateWords(Number(d), Number(mo), y) ?? m,
  );
  out = out.replace(
    new RegExp(`${NOT_WORD_BEFORE}(\\d{1,2})/(\\d{1,2})/(\\d{4}|\\d{2})${NOT_WORD_AFTER}`, "gu"),
    (m, d: string, mo: string, y: string) => dateWords(Number(d), Number(mo), y) ?? m,
  );
  // dd/mm without a year: only with two digits on both sides or after "dia", "em", "até"... (avoids fractions and "24/7").
  out = out.replace(
    new RegExp(
      `(\\b(?:dia|dias|em|até|desde|de|para|no|na|a partir de)\\s)?${NOT_WORD_BEFORE}(\\d{1,2})/(\\d{1,2})${NOT_WORD_AFTER}(?!/)`,
      "giu",
    ),
    (m, lead: string | undefined, d: string, mo: string) => {
      if (lead === undefined && (d.length !== 2 || mo.length !== 2)) return m;
      const words = dateWords(Number(d), Number(mo), undefined);
      return words === null ? m : `${lead ?? ""}${words}`;
    },
  );
  // Times: "14h30", "9h", "14:30".
  out = out.replace(
    new RegExp(`${NOT_WORD_BEFORE}([01]?\\d|2[0-3])h([0-5]\\d)?(?:min)?${NOT_WORD_AFTER}`, "gu"),
    (_m, h: string, min: string | undefined) => timeWords(Number(h), min === undefined ? 0 : Number(min)),
  );
  out = out.replace(
    new RegExp(`${NOT_WORD_BEFORE}([01]?\\d|2[0-3]):([0-5]\\d)(?::[0-5]\\d)?${NOT_WORD_AFTER}`, "gu"),
    (_m, h: string, min: string) => timeWords(Number(h), Number(min)),
  );
  // Documents and phone numbers: digit by digit, in the original groups.
  out = out.replace(/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g, digitGroupsAloud);
  out = out.replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, digitGroupsAloud);
  out = out.replace(/(?:\+\d{1,3}\s?)?(?:\(\d{2,3}\)\s?|\b\d{2}\s)?\b\d{4,5}-\d{4}\b/g, digitGroupsAloud);
  out = out.replace(/\b\d{5}-\d{3}\b/g, digitGroupsAloud);
  // Units.
  out = out.replace(
    new RegExp(
      `${NOT_WORD_BEFORE}(\\d{1,3}(?:\\.\\d{3})+|\\d+)(?:,(\\d+))?\\s?(km/h|ms|seg|min|km|cm|mm|kg|TB|GB|MB|KB|kB|Mbps|kbps|s|h|m)${NOT_WORD_AFTER}`,
      "gu",
    ),
    (m, int: string, dec: string | undefined, unit: string) => {
      const info = UNITS_TABLE[unit];
      if (!info) return m;
      const raw = dec === undefined ? int : `${int},${dec}`;
      const words = numberWords(raw, dec === undefined ? info.gender : "m") ?? raw;
      const one = dec === undefined && Number(int.replace(/\./g, "")) === 1;
      return `${words} ${one ? info.singular : info.plural}`;
    },
  );
  // Ordinals and degrees.
  out = out.replace(/(\d{1,3})\.?\s?([ºª])/g, (_m, n: string, mark: string) =>
    ordinal(Number(n), mark === "ª" ? "f" : "m"),
  );
  out = out.replace(/(-?\d+(?:,\d+)?)\s?°\s?C\b/g, "$1 graus Celsius").replace(/(\d)\s?°/g, "$1 graus");
  // Acronym with a number: "S24" = esse 24, "INC-2048" = i ene cê 2048, "5G" = 5 gê.
  out = out.replace(
    new RegExp(`${NOT_WORD_BEFORE}([A-Z]{1,5})-?(\\d+)([A-Z]{0,3})${NOT_WORD_AFTER}`, "gu"),
    (_m, letters: string, digits: string, tail: string) =>
      [acronymWords(letters), digits, tail ? acronymWords(tail) : ""].filter((p) => p.length > 0).join(" "),
  );
  out = out.replace(
    new RegExp(`${NOT_WORD_BEFORE}(\\d+)([A-Z]{1,3})${NOT_WORD_AFTER}`, "gu"),
    (_m, digits: string, letters: string) => `${digits} ${acronymWords(letters)}`,
  );
  // Slash between numbers that is not a date ("24/7").
  out = out.replace(/(\d)\s?\/\s?(?=\d)/g, "$1 barra ");
  // Ranges "3-5" and "3–5"; negatives.
  out = out.replace(
    new RegExp(`${NOT_WORD_BEFORE}(\\d{1,4})\\s?[–-]\\s?(\\d{1,4})${NOT_WORD_AFTER}`, "gu"),
    "$1 a $2",
  );
  out = out.replace(/(^|[\s(])-(?=\d)/gm, "$1menos ");
  // Remaining numbers.
  out = out.replace(
    new RegExp(
      `${NOT_WORD_BEFORE}(?:\\d{1,3}(?:\\.\\d{3})+(?:,\\d+)?|\\d+(?:\\.\\d+)+|\\d+(?:,\\d+)?)${NOT_WORD_AFTER}`,
      "gu",
    ),
    (m: string) => {
      if (/^\d+(?:\.\d+)+$/.test(m) && !/^\d{1,3}(?:\.\d{3})+$/.test(m))
        return m
          .split(".")
          .map((p) => numberWords(p) ?? p)
          .join(" ponto ");
      const intPart = m.split(",")[0]?.replace(/\./g, "") ?? m;
      const plainRun = !m.includes(".") && !m.includes(",");
      if (plainRun && (intPart.length >= 6 || (intPart.length >= 2 && intPart.startsWith("0"))))
        return digitsAloud(intPart);
      return numberWords(m) ?? m;
    },
  );
  return out;
}

/** Three or more consecutive capitalized words are shouting, not acronyms: they become lowercase. */
function lowerShouting(text: string): string {
  return text.replace(/(?<![\p{L}])\p{Lu}{2,}(?:[\s,!?.]+\p{Lu}+){2,}(?![\p{L}])/gu, (m) =>
    /\p{Lu}{6,}|[^\p{ASCII}]/u.test(m) ? m.toLowerCase() : m,
  );
}

/** Step 6: acronyms. */
function replaceAcronyms(text: string): string {
  return text.replace(new RegExp(`${NOT_WORD_BEFORE}[A-Z]{2,6}${NOT_WORD_AFTER}`, "gu"), (m) =>
    m.length <= 5 || SPOKEN_ACRONYMS[m] ? acronymWords(m) : m,
  );
}

/** Step 7: punctuation and spaces. */
function tidyPunctuation(text: string): string {
  return text
    .replace(/\[\[|\]\]/g, " ")
    .replace(/\s*(?:—|–|--)\s*/g, ", ")
    .replace(/\s+-\s+/g, ", ")
    .replace(/(?:\.{3,}|…)(?=\s+\p{Lu}|\s*$)/gmu, ".")
    .replace(/\s*(?:\.{3,}|…)\s*/g, ", ")
    .replace(/[“”"«»„]/g, "")
    .replace(/(?<!\p{L})['‘’]|['‘’](?!\p{L})/gu, "")
    .replace(/\s*&\s*/g, " e ")
    .replace(/\be\/ou\b/g, "e ou")
    .replace(/(?<=\p{L})\/(?=\p{L})/gu, " ")
    .replace(/[*#|~^\\<>={}]/g, " ")
    .replace(/(?<=\p{L})_(?=\p{L})/gu, " ")
    .replace(/([!?])\1+/g, "$1")
    .replace(/[ \t]+/g, " ")
    .replace(/ +([.,;:!?])/g, "$1")
    .replace(/([,;:])(?:\s*[,;:])+/g, "$1")
    .replace(/[,;:]\s*([.!?])/g, "$1")
    .replace(/\.(?:\s*\.)+/g, ".")
    .replace(/^[ \t]*[,;:.][ \t]*/gm, "")
    .replace(/([,;:.!?])(?=\p{L})/gu, "$1 ");
}

/**
 * Normalizes a pt-BR text for speech. Pure function: the same text always gives the same output. Blank lines
 * separate paragraphs; single line breaks become a space.
 */
export function normalizePtBr(input: string): string {
  let text = input
    .normalize("NFC")
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, " ")
    .replace(/[\u200B\u200C\u2060]/g, "");
  text = stripMarkdown(text);
  text = inlineEnumerators(text);
  text = replaceLinksAndCodes(text);
  text = replaceSymbols(text);
  text = expandAbbreviations(text);
  text = lowerShouting(text);
  text = replaceNumbers(text);
  text = replaceAcronyms(text);
  text = tidyPunctuation(text);
  return text
    .split(/\n[ \t]*\n+/)
    .map((paragraph) =>
      paragraph
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .join(" ")
        .replace(/ {2,}/g, " ")
        .trim(),
    )
    .filter((paragraph) => /[\p{L}\p{N}]/u.test(paragraph))
    .join("\n\n");
}
