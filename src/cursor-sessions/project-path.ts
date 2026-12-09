/**
 * Cursor folder slug (`Users-...`) <-> real workspace path.
 * Measured encoding: ` - ` -> `-`, spaces -> `-`, `/` -> `-`, no leading `/`.
 */

export function encodeWorkspaceSlug(workspacePath: string): string {
  let s = workspacePath.trim();
  if (s.startsWith("/")) s = s.slice(1);
  s = s.replaceAll(" - ", "-");
  s = s.replaceAll(" ", "-");
  s = s.replaceAll("/", "-");
  return s;
}

/** Resolves the real workspace among candidates whose slug matches. Tie: the longest (most specific folder). */
export function resolveWorkspaceFromSlug(slug: string, candidates: readonly string[]): string | null {
  const wanted = slug.trim();
  if (wanted === "") return null;
  let best: string | null = null;
  for (const candidate of candidates) {
    const abs = candidate.trim();
    if (abs === "") continue;
    if (encodeWorkspaceSlug(abs) !== wanted) continue;
    if (best === null || abs.length > best.length) best = abs;
  }
  return best;
}

export const DEFAULT_CURSOR_PROJECT_ROOTS = ["~/.cursor/projects"] as const;

export function expandHome(pathWithTilde: string, home: string): string {
  if (pathWithTilde === "~") return home;
  if (pathWithTilde.startsWith("~/")) return `${home}/${pathWithTilde.slice(2)}`;
  return pathWithTilde;
}
