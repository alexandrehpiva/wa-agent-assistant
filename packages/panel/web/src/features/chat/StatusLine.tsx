import { t } from "../../i18n/pt-BR.js";
import type { StatusLine as Status } from "./chat-state.js";
import { usageClock } from "./use-chat-controller.js";

function textOf(status: Status): string {
  switch (status.kind) {
    case "offline":
      return t.chat.status.offline;
    case "working":
      return t.chat.status.working;
    case "queued":
      return t.chat.status.queued(status.ahead);
    case "paused":
      return t.chat.status.paused;
    case "usage_wait":
      return t.chat.status.usageWait(usageClock(status.resetAt));
    case "ready":
      return t.chat.status.ready;
  }
}

/** One line under the conversation: ready, working, in line, paused, waiting for the usage limit, or no connection. */
export function StatusLine({ status }: { status: Status }) {
  return (
    <p className="chat-status" role="status" data-kind={status.kind}>
      <span className="chat-status-dot" aria-hidden="true" />
      <span>{textOf(status)}</span>
    </p>
  );
}
