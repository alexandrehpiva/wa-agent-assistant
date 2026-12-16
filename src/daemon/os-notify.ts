/**
 * Desktop notice to the owner when the channel that went down is WhatsApp itself, chosen by platform: macOS keeps
 * `notifyMac` exactly as it was; Linux uses `notify-send`; WSL shows a Windows toast through `powershell.exe` and
 * falls back to `notify-send` (WSLg). Where nothing is available the notice degrades to one log line.
 *
 * Never throws, never blocks (fire and forget with a short timeout, the child is killed on timeout), no shell: the
 * text only travels as an argv element after `--` (notify-send) or as base64 inside the encoded script
 * (PowerShell), so quotes, backticks, `$()` and line breaks in it are plain data.
 */
import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { EnvKey, processEnv, readEnv } from "../core/env.js";
import { type PlatformKind, platformKind } from "../core/platform.js";
import { notifyMac } from "./mac-notify.js";

/** How long a notifier process may run before it is killed. */
export const OS_NOTIFY_TIMEOUT_MS = 10_000;
const MAX_TITLE_CHARS = 200;
const MAX_BODY_CHARS = 1_000;
const NOTIFY_SEND = "notify-send";
const POWERSHELL = "powershell.exe";
const APP_NAME = "wa-agent-assistant";

export type OsNotifyOutcome = "macos" | "toast" | "notify-send" | "logged";

export interface OsNotifyDeps {
  kind: PlatformKind;
  /** Runs a program without a shell; resolves `true` on exit 0, `false` on any failure or timeout. Never rejects. */
  exec(file: string, args: readonly string[], timeoutMs: number): Promise<boolean>;
  /** Absolute path of an executable on the PATH, or `null`. */
  which(command: string): string | null;
  /** The no-notifier degradation: one line. */
  log(line: string): void;
  /** macOS entry point (`notifyMac`). */
  notifyMac(title: string, body: string): void;
}

function plainText(text: string, max: number): string {
  const flat = Array.from(text, (ch) => {
    const code = ch.charCodeAt(0);
    return code < 0x20 || code === 0x7f ? " " : ch;
  }).join("");
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Notification servers may render a small markup subset in the body: the text is shown as is. */
function escapeMarkup(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** `notify-send` argv: options first, then `--`, so a title that starts with `-` is not an option. */
export function notifySendArgs(title: string, body: string): string[] {
  return [
    `--app-name=${APP_NAME}`,
    "--",
    plainText(title, MAX_TITLE_CHARS),
    escapeMarkup(plainText(body, MAX_BODY_CHARS)),
  ];
}

function utf8Base64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

/**
 * The PowerShell script of the toast. The texts are base64 (alphabet `A-Za-z0-9+/=`), decoded inside the script,
 * and go into the XML as text nodes, so nothing in them is parsed as PowerShell or as XML.
 */
export function toastScript(title: string, body: string): string {
  const t64 = utf8Base64(plainText(title, MAX_TITLE_CHARS));
  const b64 = utf8Base64(plainText(body, MAX_BODY_CHARS));
  return [
    "$ErrorActionPreference = 'Stop'",
    "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
    `$title = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${t64}'))`,
    `$body = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'))`,
    "$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
    "$nodes = $xml.GetElementsByTagName('text')",
    "$nodes.Item(0).AppendChild($xml.CreateTextNode($title)) | Out-Null",
    "$nodes.Item(1).AppendChild($xml.CreateTextNode($body)) | Out-Null",
    "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)",
    "$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
    "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)",
  ].join("\n");
}

/** `powershell.exe` argv: the script travels as `-EncodedCommand` (base64 of UTF-16LE), never as a command line. */
export function powershellArgs(title: string, body: string): string[] {
  const encoded = Buffer.from(toastScript(title, body), "utf16le").toString("base64");
  return ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded];
}

/**
 * Shows the notice where the platform can. Resolves with how it was delivered; `logged` means no notifier worked.
 * Never rejects.
 */
export async function notifyOwnerOs(
  title: string,
  body: string,
  deps: OsNotifyDeps = realOsNotifyDeps(),
): Promise<OsNotifyOutcome | "unsupported"> {
  try {
    if (deps.kind === "macos") {
      deps.notifyMac(title, body);
      return "macos";
    }
    if (deps.kind !== "linux" && deps.kind !== "wsl") return "unsupported";
    if (deps.kind === "wsl") {
      const powershell = deps.which(POWERSHELL);
      if (powershell && (await deps.exec(powershell, powershellArgs(title, body), OS_NOTIFY_TIMEOUT_MS))) {
        return "toast";
      }
    }
    const notifySend = deps.which(NOTIFY_SEND);
    if (notifySend && (await deps.exec(notifySend, notifySendArgs(title, body), OS_NOTIFY_TIMEOUT_MS))) {
      return "notify-send";
    }
    deps.log(`desktop notification not shown (no notifier available): ${plainText(title, MAX_TITLE_CHARS)}`);
    return "logged";
  } catch {
    // The notice is best effort: the daemon log already records the state.
    return "logged";
  }
}

function findOnPath(command: string, pathEnv: string): string | null {
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, command);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not here; keep looking.
    }
  }
  return null;
}

/** Real dependencies: the process platform, `execFile` (no shell) and the PATH of the process. */
export function realOsNotifyDeps(env: NodeJS.ProcessEnv = processEnv()): OsNotifyDeps {
  return {
    kind: platformKind(process.platform, env),
    exec: (file, args, timeoutMs) =>
      new Promise<boolean>((resolve) => {
        try {
          execFile(file, [...args], { timeout: timeoutMs, windowsHide: true }, (error) => resolve(!error));
        } catch {
          resolve(false);
        }
      }),
    which: (command) => findOnPath(command, readEnv(EnvKey.Path, env) ?? ""),
    log: (line) => {
      process.stderr.write(`${line}\n`);
    },
    notifyMac,
  };
}
