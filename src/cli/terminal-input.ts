/**
 * Terminal input with no dependencies on the rest of the CLI: a leaf used by `runtime.ts` and by the command
 * modules, so they do not import `runtime.ts` and form a cycle.
 */

/** Reads `--home <dir>` / `--home=<dir>` before parsing, since the real dependencies depend on it. */
export function extractHome(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--home") return argv[i + 1];
    if (arg.startsWith("--home=")) return arg.slice("--home=".length);
  }
  return undefined;
}

/** Reads a line with hidden typing (raw-mode TTY); `null` when empty or cancelled. */
export function readHidden(question: string): Promise<string | null> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stderr.write(question);
    let value = "";
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    const finish = (result: string | null): void => {
      stdin.off("data", onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
      process.stderr.write("\n");
      resolve(result);
    };
    const onData = (chunk: Buffer): void => {
      for (const ch of chunk.toString("utf8")) {
        if (ch === "\r" || ch === "\n") {
          finish(value.trim() === "" ? null : value.trim());
          return;
        }
        if (ch === "\u0003" || ch === "\u0004") {
          finish(null);
          return;
        }
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else if (ch >= " ") value += ch;
      }
    };
    stdin.on("data", onData);
  });
}
