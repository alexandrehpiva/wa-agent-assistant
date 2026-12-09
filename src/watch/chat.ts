/**
 * Watch commands in the owner's own chat, handled by the DAEMON without a model: `/watches` (`/vigias`) lists;
 * `/watch pause NAME`, `/watch resume NAME`, `/watch delete NAME` (`/vigia pausa|retoma|apaga NOME`); and the owner's numeric answer to the open card.
 *
 * Only exact commands (slash) and the structural answer to the card (digits). A free-text request ("pause the Atlas
 * watch", "which watches?") goes on to the assistant, which understands the language and uses the tools
 * (`wa_watch_list`, `wa_watch_pause`, `wa_watch_resume`, `wa_watch_delete`).
 */
import { WaError } from "../core/types.js";
import { t } from "../i18n/index.js";
import { alternation, wordsOf } from "../i18n/vocabulary.js";
import type { WatchService } from "./service.js";
import { safe } from "./text.js";

type WatchAction = "pause" | "resume" | "remove";

/** Verbs accepted after `/watch` (exact command; case does not matter), in every supported language. */
const VERB_ACTION: Record<string, WatchAction> = Object.fromEntries([
  ...wordsOf((v) => v.watchPauseVerbs).map((word) => [word, "pause"] as const),
  ...wordsOf((v) => v.watchResumeVerbs).map((word) => [word, "resume"] as const),
  ...wordsOf((v) => v.watchRemoveVerbs).map((word) => [word, "remove"] as const),
]);

const LIST = new RegExp(`^\\/(${alternation(wordsOf((v) => v.watchListWords))})\\s*$`, "iu");
const VERB = new RegExp(
  `^\\/(?:${alternation(wordsOf((v) => v.watchWords))})\\s+(${alternation(Object.keys(VERB_ACTION))})\\s+(.{1,60})$`,
  "iu",
);

/** The action for the owner's text, or `null` when it is not about a watch. */
export function matchWatchChat(text: string, service: WatchService): (() => Promise<string>) | null {
  const typed = text.trim();
  if (LIST.test(typed)) return async () => service.listText();
  const verb = VERB.exec(typed);
  if (verb) {
    const action = VERB_ACTION[(verb[1] as string).toLowerCase()] as WatchAction;
    const name = (verb[2] as string).trim();
    return async () => {
      try {
        if (action === "pause") return t("chat.watch.paused", { name: safe(service.pause(name).job.name) });
        if (action === "resume")
          return t("chat.watch.resumed", { name: safe(service.resume(name).job.name) });
        return t("chat.watch.deleted", { name: safe(service.remove(name).removed) });
      } catch (error) {
        if (error instanceof WaError && error.code === "NOT_FOUND") {
          return t("chat.watch.notFound", { name: safe(name) });
        }
        throw error;
      }
    };
  }
  // Numeric answer to the open card: decided NOW (synchronously), so a message that is not an answer is not swallowed.
  const answer = service.answerProposal(typed);
  if (answer !== null) return async () => answer;
  return null;
}
