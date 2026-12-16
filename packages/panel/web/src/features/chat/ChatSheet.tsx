import {
  type ApprovalCard as ApprovalCardData,
  ChatCardKind,
  type ChatFlag,
  type ChatMessage,
} from "@wa-agent/contracts";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { t } from "../../i18n/pt-BR.js";
import { ActionMenu } from "../../ui/ActionMenu.js";
import { Dialog, FOCUSABLE } from "../../ui/Dialog.js";
import { ResizeHandle } from "../../ui/ResizeHandle.js";
import { ApprovalCard, GateCard } from "./ChatCards.js";
import { ChatInput } from "./ChatInput.js";
import { useChatInternals } from "./chat-internals.js";
import { statusLineOf, timelineOf } from "./chat-state.js";
import { FilesDialog } from "./FilesDialog.js";
import { FlagFilterDialog } from "./FlagFilterDialog.js";
import { MessageList, type RowContext } from "./MessageList.js";
import type { Quote } from "./message-actions.js";
import { PinnedStrip } from "./PinnedStrip.js";
import { authorOf } from "./QuoteBar.js";
import { SearchDialog } from "./SearchDialog.js";
import { StatusLine } from "./StatusLine.js";
import { SummaryDialog } from "./SummaryDialog.js";
import { useDragToClose } from "./use-drag-to-close.js";
import { useCoarsePointer } from "./use-media.js";
import { useMessageActions } from "./use-message-actions.js";

/** The card of an approval in the conversation (it carries the warnings the tray shows), or `null` when not loaded. */
function approvalCardOf(
  messages: readonly ChatMessage[],
  approval: { approvalId: string; messageId: string },
): ApprovalCardData | null {
  const holder = messages.find((message) => message.id === approval.messageId);
  for (const card of holder?.cards ?? []) {
    if (card.kind === ChatCardKind.Approval && card.approvalId === approval.approvalId) return card;
  }
  return null;
}

/** The sheet of the chat: a full sheet on a phone, a 420 px side panel on a wide screen. */
export function ChatSheet() {
  const internals = useChatInternals();
  const {
    controller,
    phone,
    close,
    draftConflict,
    answerConflict,
    quotes,
    toast,
    jump,
    goTo,
    missingOriginals,
  } = internals;
  const runAction = useMessageActions(internals);
  const { state } = controller;
  const sheet = useRef<HTMLElement>(null);
  const coarse = useCoarsePointer();
  const drag = useDragToClose(sheet, close);
  const [confirmingNew, setConfirmingNew] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const [filesOpen, setFilesOpen] = useState(false);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [flagFilterOpen, setFlagFilterOpen] = useState(false);
  // The flag the filter is on; it stays until the owner clears it.
  const [flagFilter, setFlagFilter] = useState<ChatFlag | null>(null);

  // The focus goes into the chat when it opens: the message box with a keyboard, the sheet itself on a phone (so the
  // on-screen keyboard does not jump up). It goes back to where it came from when the chat closes (the provider does that).
  useEffect(() => {
    const target = coarse ? sheet.current : sheet.current?.querySelector<HTMLElement>("[data-chat-input]");
    (target ?? sheet.current)?.focus({ preventScroll: true });
  }, [coarse]);

  /**
   * On a phone the sheet is a modal dialog: what is behind it is `inert`, and Tab goes round inside it instead of
   * leaving for the page chrome. A window over the sheet is in a portal, outside this element, and traps its own Tab.
   */
  function keepFocusInside(event: KeyboardEvent) {
    const root = sheet.current;
    if (!phone || event.key !== "Tab" || event.defaultPrevented || root === null) return;
    if (!(event.target instanceof Node) || !root.contains(event.target)) return;
    const controls = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
      (control) => control.closest("[inert], [hidden]") === null,
    );
    const first = controls[0];
    const last = controls.at(-1);
    if (first === undefined || last === undefined) return;
    const active = document.activeElement;
    if (event.shiftKey && (active === first || active === root)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function onKeyDown(event: KeyboardEvent) {
    keepFocusInside(event);
    // A window over the sheet (it is part of this tree) closes on its own Escape first.
    const windowOpen =
      confirmingNew || draftConflict !== null || filesOpen || summaryOpen || searchOpen || flagFilterOpen;
    if (event.key === "Escape" && !event.defaultPrevented && !windowOpen) {
      event.preventDefault();
      close();
    }
  }

  // The handle and the title pull the sheet down; the buttons in the header keep their taps.
  const dragProps = phone
    ? {
        onPointerDown: (event: React.PointerEvent<HTMLElement>) => {
          if ((event.target as Element).closest("button, a, input, [role=menu]")) return;
          drag.onPointerDown(event);
        },
        onPointerMove: drag.onPointerMove,
        onPointerUp: drag.onPointerUp,
        onPointerCancel: drag.onPointerCancel,
      }
    : {};

  async function startOver() {
    setConfirmingNew(false);
    const ok = await controller.newConversation();
    setFlash(ok ? null : t.chat.newFailed);
  }

  async function toggleFlag(messageId: string, flag: ChatFlag, on: boolean) {
    if ((await controller.setFlag(messageId, flag, on)) === "failed") internals.notify(t.chat.flags.failed);
  }

  const rowContext: RowContext = {
    coarse,
    transcripts: state.transcripts,
    byId: new Map(state.messages.map((message) => [message.id, message])),
    missingOriginals,
    onAction: (action, message, plainText) => void runAction(action, message, plainText),
    onToggleFlag: (message, flag, on) => void toggleFlag(message.id, flag, on),
    onGoTo: (messageId) => void goTo(messageId),
  };
  const semantics = phone ? { role: "dialog", "aria-modal": true } : { role: "complementary" };
  const items = timelineOf(state);
  const status = statusLineOf(state, controller.streamLive);
  return (
    <section
      ref={sheet}
      className="chat-sheet"
      data-mode={phone ? "sheet" : "side"}
      {...semantics}
      aria-label={t.chat.sheetLabel}
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      {phone ? null : <ResizeHandle edge="chat" />}
      <header className="chat-header" {...dragProps}>
        {phone ? <span className="chat-grab" aria-hidden="true" /> : null}
        <h2 className="chat-title">{t.chat.title}</h2>
        <div className="chat-header-actions">
          <ActionMenu
            label={t.chat.menu}
            items={[
              { id: "search", label: t.chat.search.menu, onSelect: () => setSearchOpen(true) },
              {
                id: "flags",
                label: t.chat.flags.filter.menu,
                onSelect: () => setFlagFilterOpen(true),
              },
              { id: "summary", label: t.chat.summary.menu, onSelect: () => setSummaryOpen(true) },
              { id: "files", label: t.chat.filesList.menu, onSelect: () => setFilesOpen(true) },
              { id: "new", label: t.chat.newConversation, onSelect: () => setConfirmingNew(true) },
            ]}
          />
          <button type="button" className="btn chat-close" aria-label={t.chat.close} onClick={close}>
            <span aria-hidden="true">×</span>
          </button>
        </div>
      </header>
      <PinnedStrip pins={state.pins} onGoTo={(messageId) => void goTo(messageId)} />
      {flash === null ? null : (
        <p className="chat-flash" role="alert">
          {flash}
        </p>
      )}
      {state.approvals.length > 0 || state.gate !== null ? (
        <section className="chat-tray" aria-label={t.chat.pendingTray}>
          {state.approvals.map((approval) => (
            <ApprovalCard
              key={approval.approvalId}
              approval={approval}
              card={approvalCardOf(state.messages, approval)}
              onDecide={controller.decideApproval}
            />
          ))}
          {state.gate === null ? null : (
            <GateCard key={state.gate.gateId} gate={state.gate} onSubmit={controller.submitGateCode} />
          )}
        </section>
      ) : null}
      {state.phase === "ready" ? (
        <MessageList
          items={items}
          empty={items.length === 0}
          context={rowContext}
          jump={jump}
          onResend={controller.resend}
          onDiscard={controller.discard}
          hasMoreBefore={state.hasMoreBefore}
          hasMoreAfter={state.hasMoreAfter}
          olderStatus={controller.olderStatus}
          onLoadOlder={() => void controller.loadOlder()}
          onToEnd={() => void controller.toEnd()}
        />
      ) : (
        <div className="chat-list-wrap chat-list-state">
          {state.phase === "error" ? (
            <div className="notice notice-error" role="alert">
              <span>{t.chat.loadError}</span>
              <button type="button" className="btn btn-quiet" onClick={controller.reload}>
                {t.chat.retry}
              </button>
            </div>
          ) : (
            <p className="loading" role="status">
              {t.chat.loading}
            </p>
          )}
        </div>
      )}
      <StatusLine status={status} />
      {toast === null ? null : (
        <p className="chat-toast" role="status">
          {toast}
        </p>
      )}
      <ChatInput />
      <p className="sr-only" role="status" aria-live="polite">
        {controller.announcement}
      </p>
      <p className="sr-only" role="status" aria-live="polite">
        {quotes.length === 0
          ? ""
          : quotes.length === 1
            ? t.chat.quote.replying(authorOf((quotes[0] as Quote).role))
            : t.chat.quote.replyingMany(quotes.length)}
      </p>
      {searchOpen ? (
        <SearchDialog
          onClose={() => setSearchOpen(false)}
          onOpenResult={(messageId) => {
            setSearchOpen(false);
            void goTo(messageId);
          }}
        />
      ) : null}
      {flagFilterOpen ? (
        <FlagFilterDialog
          flag={flagFilter}
          onChange={setFlagFilter}
          onClose={() => setFlagFilterOpen(false)}
          onOpenResult={(messageId) => {
            setFlagFilterOpen(false);
            void goTo(messageId);
          }}
        />
      ) : null}
      {summaryOpen ? (
        <SummaryDialog
          summaryAt={state.summary?.at ?? null}
          contextPercent={state.contextPercent}
          onClose={() => setSummaryOpen(false)}
        />
      ) : null}
      {filesOpen ? (
        <FilesDialog onClose={() => setFilesOpen(false)} onGoTo={(messageId) => void goTo(messageId)} />
      ) : null}
      {confirmingNew ? (
        <Dialog title={t.chat.newConfirmTitle} onClose={() => setConfirmingNew(false)}>
          <p className="dialog-lead">{t.chat.newConfirmBody}</p>
          <div className="dialog-actions">
            <button type="button" className="btn" onClick={() => setConfirmingNew(false)}>
              {t.chat.newCancel}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              data-autofocus=""
              onClick={() => void startOver()}
            >
              {t.chat.newConfirm}
            </button>
          </div>
        </Dialog>
      ) : null}
      {draftConflict === null ? null : (
        <Dialog title={t.chat.draftReplaceTitle} onClose={() => answerConflict(false)}>
          <p className="dialog-lead">{t.chat.draftReplaceBody}</p>
          <div className="dialog-actions">
            <button type="button" className="btn" onClick={() => answerConflict(false)}>
              {t.chat.draftKeep}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              data-autofocus=""
              onClick={() => answerConflict(true)}
            >
              {t.chat.draftReplace}
            </button>
          </div>
        </Dialog>
      )}
    </section>
  );
}
