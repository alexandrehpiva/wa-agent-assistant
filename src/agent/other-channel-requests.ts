/**
 * The `<other_channel_requests>` block (ADR 0006). Each channel has its own conversation, so a turn on one channel does
 * not see what was said on the other. To keep the owner from repeating himself, the turn receives the last few requests
 * he made on the other channel: his own words and the time, nothing the assistant or a third party wrote.
 */
import type { ChannelId } from "../core/channel-ports.js";
import { clipWithMarker, isoLocal } from "../core/text.js";
import { t } from "../i18n/index.js";
import { neutralize } from "./prompt.js";
import type { TrustedEntry } from "./trusted-history.js";

/** How many requests of the other channel a turn receives. */
export const OTHER_CHANNEL_REQUESTS = 3;
/** Each request is clipped to this size; the full text stays in its own conversation. */
export const OTHER_CHANNEL_REQUEST_CHARS = 2_000;

/**
 * `entries` are the trusted-log entries of the OTHER conversation, in any order. Only the owner's own messages are
 * used (a guard on top of the filter the store already applies), the newest three, oldest first. `null` when there is
 * none.
 */
export function buildOtherChannelRequestsBlock(
  entries: readonly TrustedEntry[],
  otherChannel: ChannelId,
): string | null {
  const requests = entries
    .filter((entry) => entry.kind === "owner" && entry.text.trim() !== "")
    .sort((a, b) => a.at - b.at)
    .slice(-OTHER_CHANNEL_REQUESTS);
  if (requests.length === 0) return null;
  const marker = t("agentRuntime.trustedHistory.readRest");
  return [
    "<other_channel_requests>",
    t("agentRuntime.otherChannel.intro", {
      channel: t(`agentRuntime.otherChannel.channels.${otherChannel}`),
    }),
    ...requests.map(
      (entry) =>
        `- [${isoLocal(entry.at)}] ${clipWithMarker(neutralize(entry.text).trim(), OTHER_CHANNEL_REQUEST_CHARS, marker).replace(/\n/g, "\n  ")}`,
    ),
    "</other_channel_requests>",
  ].join("\n");
}
