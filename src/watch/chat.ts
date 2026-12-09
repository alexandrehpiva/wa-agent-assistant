/**
 * Watch commands in the owner's own chat, handled by the DAEMON without a model: `/watches` lists; `/watch pause
 * NAME`, `/watch resume NAME`, `/watch delete NAME`; and the owner's numeric answer to the open card.
 *
 * Only exact commands (slash) and the structural answer to the card (digits). A free-text request ("pause the Atlas
 * watch", "which watches?") goes on to the assistant, which understands the language and uses the tools
 * (`wa_watch_list`, `wa_watch_pause`, `wa_watch_resume`, `wa_watch_delete`).
 */
import { WaError } from "../core/types.js";
import type { WatchService } from "./service.js";
import { safe } from "./text.js";

/** Verbs accepted after `/watch` (exact command; case does not matter). */
const VERB_ACTION: Record<string, "pause" | "resume" | "remove"> = {
  pause: "pause",
  resume: "resume",
  delete: "remove",
};

const LIST = /^\/watches\s*$/i;
const VERB = new RegExp(`^\\/watch\\s+(${Object.keys(VERB_ACTION).join("|")})\\s+(.{1,60})$`, "i");

/** The action for the owner's text, or `null` when it is not about a watch. */
export function matchWatchChat(text: string, service: WatchService): (() => Promise<string>) | null {
  const t = text.trim();
  if (LIST.test(t)) return async () => service.listText();
  const verb = VERB.exec(t);
  if (verb) {
    const action = VERB_ACTION[(verb[1] as string).toLowerCase()] as "pause" | "resume" | "remove";
    const name = (verb[2] as string).trim();
    return async () => {
      try {
        if (action === "pause") return `Paused the watch "${safe(service.pause(name).job.name)}".`;
        if (action === "resume") return `Resumed the watch "${safe(service.resume(name).job.name)}".`;
        return `Deleted the watch "${safe(service.remove(name).removed)}".`;
      } catch (error) {
        if (error instanceof WaError && error.code === "NOT_FOUND") {
          return `No watch named "${safe(name)}". See the names with /watches.`;
        }
        throw error;
      }
    };
  }
  // Numeric answer to the open card: decided NOW (synchronously), so a message that is not an answer is not swallowed.
  const answer = service.answerProposal(t);
  if (answer !== null) return async () => answer;
  return null;
}
