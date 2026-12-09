/**
 * The change to the list of sessions the daemon may open waited for the owner's code and, meanwhile, the
 * configuration changed. If the list in effect is already exactly the requested one (for example, an identical
 * earlier request was approved with the same code), there is nothing to undo nor to ask again: the request is
 * fulfilled.
 */
export function openListAlreadyApplied(current: readonly string[], requested: readonly string[]): boolean {
  const normalize = (list: readonly string[]): string[] =>
    [...new Set(list.map((entry) => entry.trim().toLowerCase()))].sort();
  const a = normalize(current);
  const b = normalize(requested);
  return a.length === b.length && a.every((entry, index) => entry === b[index]);
}
