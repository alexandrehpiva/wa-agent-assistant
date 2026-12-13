/**
 * Title tokens as spec section 5.1 defines them: lower case, accents removed, split on characters that are not letters
 * or digits, tokens shorter than 3 characters dropped. A structural signal only; it does not interpret meaning.
 */
const MIN_TOKEN_LENGTH = 3;
const COMBINING_MARKS = /\p{M}/gu;
const NOT_ALPHANUMERIC = /[^\p{L}\p{N}]+/u;

export function titleTokens(title: string): Set<string> {
  const plain = title.normalize("NFD").replace(COMBINING_MARKS, "").toLowerCase();
  return new Set(plain.split(NOT_ALPHANUMERIC).filter((token) => token.length >= MIN_TOKEN_LENGTH));
}

/** Jaccard overlap of two token sets: 0 when both are empty. */
export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return shared / (a.size + b.size - shared);
}
