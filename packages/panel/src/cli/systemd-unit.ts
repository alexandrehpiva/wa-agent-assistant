export const SYSTEMD_UNIT_NAME = "wa-panel.service";

export interface UnitInput {
  description: string;
  /** Program and arguments; the first one must be an absolute path. */
  execStart: string[];
  workingDirectory: string;
  stdoutPath: string;
  stderrPath: string;
  environment: Record<string, string>;
  restartSeconds: number;
}

const PLAIN_WORD = /^[A-Za-z0-9_\-./:@=+,]+$/;

function assertSingleLine(value: string): void {
  if (/[\r\n\0]/.test(value)) throw new Error("A systemd unit value cannot contain a line break.");
}

/** `%` starts a specifier in every value of a unit, so a literal one is doubled. */
function escapeSpecifiers(value: string): string {
  return value.replaceAll("%", "%%");
}

function quote(value: string, escapes: (text: string) => string): string {
  return `"${escapes(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/** One word of `ExecStart=`: quoted when needed, with `%` and `$` (variable expansion) written literally. */
function execWord(value: string): string {
  assertSingleLine(value);
  if (PLAIN_WORD.test(value)) return value;
  return quote(value, (text) => escapeSpecifiers(text).replaceAll("$", "$$$$"));
}

/** One `Environment=` assignment, quoted as a whole so values with spaces stay together. */
function environmentLine(key: string, value: string): string {
  assertSingleLine(key);
  assertSingleLine(value);
  return `Environment=${quote(`${key}=${value}`, escapeSpecifiers)}`;
}

function pathValue(value: string): string {
  assertSingleLine(value);
  return escapeSpecifiers(value);
}

/** A systemd user unit: starts at login and is restarted whenever it stops. */
export function renderUnit(input: UnitInput): string {
  const environment = Object.entries(input.environment).map(([key, value]) => environmentLine(key, value));
  return [
    "[Unit]",
    `Description=${pathValue(input.description)}`,
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${input.execStart.map(execWord).join(" ")}`,
    `WorkingDirectory=${pathValue(input.workingDirectory)}`,
    ...environment,
    "Restart=always",
    `RestartSec=${input.restartSeconds}`,
    `StandardOutput=append:${pathValue(input.stdoutPath)}`,
    `StandardError=append:${pathValue(input.stderrPath)}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}
