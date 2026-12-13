/** Text helpers of the web channel. They only cut and measure; they never read the words. */
import { CHAT_LIMITS, type ChatMessage } from "@wa-agent/contracts";

/** The first `max` characters of a text, never cutting a character in half. */
export function cutChars(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join("");
}

/** The excerpt stored with a quote or shown in a pin: the text, or the name of the first file when there is none. */
export function excerptOf(
  message: Pick<ChatMessage, "text" | "attachments">,
  max: number = CHAT_LIMITS.excerptMax,
): string {
  const text = message.text.trim();
  if (text !== "") return cutChars(text, max);
  const file = message.attachments[0];
  return file ? cutChars(file.name, max) : "";
}
