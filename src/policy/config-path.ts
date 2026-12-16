/**
 * Dotted-path access to a validated configuration object (`assistant.limits.runsPerHour`). The Settings registry names
 * its keys by these paths; the code that reads or writes a registered key goes through here so a path never has to be
 * split by hand.
 */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The value at `path` below `root`, or `undefined` when any step is missing. `rootName` is the first path segment. */
export function getConfigPath(root: unknown, rootName: string, path: string): unknown {
  if (!path.startsWith(`${rootName}.`)) return undefined;
  let current: unknown = root;
  for (const part of path.slice(rootName.length + 1).split(".")) {
    if (!isPlainObject(current)) return undefined;
    current = current[part];
  }
  return current;
}

/**
 * Sets `value` at `path` below `root`, in place. Every step but the last must already be an object (a registered key
 * always sits in a section the schema fills in); a missing step is an error, never silently created.
 */
export function setConfigPath(root: unknown, rootName: string, path: string, value: unknown): void {
  if (!path.startsWith(`${rootName}.`)) throw new Error(`path "${path}" is not under "${rootName}"`);
  const parts = path.slice(rootName.length + 1).split(".");
  const last = parts.pop();
  let current: unknown = root;
  for (const part of parts) {
    if (!isPlainObject(current) || !isPlainObject(current[part])) {
      throw new Error(`path "${path}" does not exist in the configuration`);
    }
    current = current[part];
  }
  if (!isPlainObject(current) || last === undefined) {
    throw new Error(`path "${path}" does not exist in the configuration`);
  }
  current[last] = value;
}
