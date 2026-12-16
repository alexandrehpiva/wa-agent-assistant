import { useEffect } from "react";
import type { Subject } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import { subjectHref } from "../../routes.js";
import { InfoNotice } from "../../ui/InfoNotice.js";
import { useSubject } from "../subjects/use-subjects.js";

/**
 * A merged subject is a tombstone: its link keeps working by taking the owner to the destination. `replace` keeps the
 * back button from landing on the tombstone again, and the origin travels in the address so a reload keeps the notice.
 */
export function useTombstoneRedirect(subject: Subject | undefined, from: string | undefined): boolean {
  const destination = subject?.state === "merged" ? subject.mergedInto : null;
  const origin = from ?? subject?.id;
  useEffect(() => {
    if (destination && origin) window.location.replace(subjectHref(destination, origin));
  }, [destination, origin]);
  return destination !== null && destination !== undefined;
}

/** "<origem> foi mesclado neste assunto", with a way to dismiss it. The title is the merged subject's own. */
export function TombstoneNotice({ fromId, onDismiss }: { fromId: string; onDismiss: () => void }) {
  const { data } = useSubject(fromId);
  return (
    <div className="tombstone-notice">
      <InfoNotice>{t.organization.tombstone.notice(data?.title ?? null)}</InfoNotice>
      <button type="button" className="btn btn-quiet" onClick={onDismiss}>
        {t.organization.tombstone.dismiss}
      </button>
    </div>
  );
}
