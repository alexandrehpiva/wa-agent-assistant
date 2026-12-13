import { useEffect } from "react";
import { useApi, useChangeFeed, useToastStore } from "../../data/context.js";
import { useUndoToastSeconds } from "../../data/organize-settings.js";
import { t } from "../../i18n/pt-BR.js";
import { PROPOSALS_HREF } from "../../routes.js";

/**
 * Says so when the assistant makes a new suggestion while the screen is open. The notice of the live stream carries
 * only the id, so the suggestion is read to see that it is waiting (a decided one makes the same notice and is not
 * announced). It renders nothing: the notice goes to the shared region of notices.
 */
export function ProposalNotices() {
  const api = useApi();
  const feed = useChangeFeed();
  const toasts = useToastStore();
  const toastSeconds = useUndoToastSeconds();

  useEffect(() => {
    const seen = new Set<string>();
    return feed.subscribe((change) => {
      if (change.type !== "proposal" || seen.has(change.proposalId)) return;
      const { proposalId } = change;
      void api.listProposals("pending").then(
        (waiting) => {
          const found = waiting.find((proposal) => proposal.id === proposalId);
          if (!found || seen.has(proposalId)) return;
          seen.add(proposalId);
          toasts.push({
            text: t.proposals.noticeNew(found.title),
            seconds: toastSeconds(),
            action: {
              label: t.proposals.noticeAction,
              run: () => {
                window.location.hash = PROPOSALS_HREF;
              },
            },
          });
        },
        () => undefined,
      );
    });
  }, [api, feed, toasts, toastSeconds]);

  return null;
}
