/**
 * macOS Notification Center notice, to alert the owner when the channel that went down is WhatsApp itself. No
 * shell (`execFile`), text escaped in the AppleScript literal, never blocks nor throws. Does nothing outside macOS.
 */
import { execFile } from "node:child_process";

function appleScriptString(text: string): string {
  const plain = Array.from(text, (ch) => {
    const code = ch.charCodeAt(0);
    return code < 0x20 || code === 0x7f ? " " : ch;
  }).join("");
  return `"${plain.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function notifyMac(title: string, body: string): void {
  if (process.platform !== "darwin") return;
  const script = `display notification ${appleScriptString(body)} with title ${appleScriptString(title)} sound name "Basso"`;
  try {
    execFile("/usr/bin/osascript", ["-e", script], { timeout: 10_000 }, () => undefined);
  } catch {
    // The notice is best effort: the daemon log already records the state.
  }
}
