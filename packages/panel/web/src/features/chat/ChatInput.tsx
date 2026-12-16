import type { ChatCommand } from "@wa-agent/contracts";
import {
  type ChangeEvent,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useApi } from "../../data/context.js";
import { t } from "../../i18n/pt-BR.js";
import { findHashTrigger, type HashTrigger, removeHashTrigger } from "../composer/hash-trigger.js";
import { PendingChips } from "../composer/PendingChips.js";
import { PendingList, pendingOptionId } from "../composer/PendingList.js";
import { PendingPicker } from "../composer/PendingPicker.js";
import {
  filterChoices,
  groupBySubject,
  PENDING_CHOICE_LIMIT,
  type PendingChoice,
  usePendingChoices,
} from "../composer/pending-choices.js";
import { useActiveOption } from "../composer/use-active-option.js";
import { MAX_PENDING_REFS } from "../composer/use-pending-refs.js";
import { AttachmentChips } from "./AttachmentChips.js";
import { CommandList, commandOptionId } from "./CommandList.js";
import { useChatInternals } from "./chat-internals.js";
import { isTurnRunning } from "./chat-state.js";
import { CameraIcon, PaperclipIcon, SendIcon, StopIcon } from "./icons.js";
import { QuoteBar } from "./QuoteBar.js";
import { applyCommand, filterCommands, findSlashTrigger } from "./slash-trigger.js";
import { useCoarsePointer } from "./use-media.js";
import { VoiceRecorder } from "./VoiceRecorder.js";

/** What the attach button offers to pick: pictures and the document types the assistant reads. */
const ATTACH_ACCEPT = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  ".pdf",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".txt",
  ".csv",
  ".zip",
].join(",");

type CommandsState = { status: "idle" | "loading" | "error" } | { status: "ready"; items: ChatCommand[] };

/**
 * The message box of the chat. It grows to six lines, keeps what is written while the sheet is closed, offers the
 * assistant's commands after a `/`, offers the open pending items after a `#` or from the button, and adds a Stop button beside Send while a turn runs (a message sent meanwhile waits in the queue).
 */
export function ChatInput() {
  const api = useApi();
  const {
    controller,
    draft,
    setDraft,
    contextSubject,
    removeContext,
    refs,
    ownerRequest,
    removeOwnerRequest,
    attachments,
    quotes,
    clearQuotes,
    sendVoice,
  } = useChatInternals();
  const coarse = useCoarsePointer();
  const fieldId = useId();
  const hashListId = useId();
  const commandListId = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const caretAfter = useRef<number | null>(null);
  const [caret, setCaret] = useState(draft.length);
  const [dismissedHash, setDismissedHash] = useState<number | null>(null);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [commands, setCommands] = useState<CommandsState>({ status: "idle" });
  const commandsFailed = useRef(false);
  const [voiceActive, setVoiceActive] = useState(false);
  const files = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);

  const running = isTurnRunning(controller.state);
  const subjectId = contextSubject?.id ?? null;

  /* ---- pending items: the `#` trigger and the button ---- */
  const trigger: HashTrigger | null = findHashTrigger(draft, caret);
  const source = usePendingChoices(subjectId, pickerOpen || trigger !== null);
  const chosen = new Set(refs.refs.map((ref) => ref.eventId));
  const hashOpen = trigger !== null && !refs.full && trigger.start !== dismissedHash;
  const hashMatches = hashOpen ? groupBySubject(filterChoices(source.choices, trigger.term, chosen)) : [];
  const hashShown = hashMatches.slice(0, PENDING_CHOICE_LIMIT);
  const hashNav = useActiveOption(hashShown.length);
  const hashTerm = trigger?.term;
  // A new word after the `#` starts again from the first option.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a change of the typed term resets the choice
  useEffect(() => hashNav.reset(), [hashTerm]);

  /* ---- commands: the `/` trigger ---- */
  const slash = findSlashTrigger(draft, caret);
  const slashOpen = slash !== null && !slashDismissed;
  const slashTerm = slash?.term;
  const commandMatches =
    slashOpen && commands.status === "ready" ? filterCommands(commands.items, slash.term) : [];
  const commandNav = useActiveOption(commandMatches.length);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a change of the typed term resets the choice
  useEffect(() => commandNav.reset(), [slashTerm]);
  const slashActive = slash !== null;
  const commandsAsked = useRef(false);
  useEffect(() => {
    if (!slashActive) {
      setSlashDismissed(false);
      // After a failure the next `/` asks again.
      if (commandsAsked.current && commandsFailed.current) {
        commandsAsked.current = false;
        commandsFailed.current = false;
        setCommands({ status: "idle" });
      }
    }
  }, [slashActive]);
  // The commands are read once, the first time a `/` asks for them.
  useEffect(() => {
    if (!slashOpen || commandsAsked.current) return;
    commandsAsked.current = true;
    setCommands({ status: "loading" });
    api
      .chatCommands()
      .then((items) => setCommands({ status: "ready", items }))
      .catch(() => {
        commandsFailed.current = true;
        setCommands({ status: "error" });
      });
  }, [slashOpen, api]);

  /* ---- the box itself ---- */
  // Grows with the text up to the style's six-line cap.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the draft is what changes the height
  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  }, [draft]);
  // The caret after a `#word` or a `/command` was replaced, once the new text is in the box.
  useEffect(() => {
    if (caretAfter.current === null) return;
    field.current?.setSelectionRange(caretAfter.current, caretAfter.current);
    caretAfter.current = null;
  });

  const failedAttachments = attachments.items.some((item) => item.status === "failed");
  const attachmentsBlock = attachments.busy
    ? t.chat.attach.waiting
    : failedAttachments
      ? t.chat.attach.failedBlock
      : null;
  const canSend = (draft.trim() !== "" || attachments.ready.length > 0) && attachmentsBlock === null;

  function submit(event?: FormEvent) {
    event?.preventDefault();
    if (!canSend) return;
    const text = draft.trim();
    controller.send({
      text,
      subject: contextSubject,
      pendingRefs: refs.refs.map(({ eventId, title }) => ({ eventId, title })),
      replyTos: quotes.map(({ id, excerpt }) => ({ id, excerpt })),
      attachments: attachments.ready,
      ...(ownerRequest === null ? {} : { ownerRequest }),
    });
    removeOwnerRequest();
    setDraft("");
    setCaret(0);
    refs.clear();
    attachments.clear();
    clearQuotes();
  }

  function onPickFiles(event: ChangeEvent<HTMLInputElement>) {
    const chosen = [...(event.target.files ?? [])];
    // The same file can be chosen again right after it was removed.
    event.target.value = "";
    if (chosen.length > 0) attachments.add(chosen);
  }

  /** Pasted files (a screenshot, a document copied in the file manager) are attached; pasted text goes in as usual. */
  function onPasteFiles(event: ClipboardEvent<HTMLTextAreaElement>) {
    const pasted = [...event.clipboardData.files];
    if (pasted.length === 0) return;
    event.preventDefault();
    attachments.add(pasted);
  }

  function choosePending(choice: PendingChoice) {
    if (!refs.add(choice)) return;
    if (trigger) {
      const next = removeHashTrigger(draft, trigger);
      setDraft(next.text);
      setCaret(next.caret);
      caretAfter.current = next.caret;
    }
    field.current?.focus();
  }

  function chooseCommand(command: ChatCommand) {
    if (!slash) return;
    const next = applyCommand(draft, slash, command.name);
    setDraft(next.text);
    setCaret(next.caret);
    caretAfter.current = next.caret;
    field.current?.focus();
  }

  function onChange(event: ChangeEvent<HTMLTextAreaElement>) {
    setDraft(event.target.value);
    setCaret(event.target.selectionStart);
    setSlashDismissed(false);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    const lists =
      hashOpen && hashShown.length > 0 ? "hash" : slashOpen && commandMatches.length > 0 ? "command" : null;
    if (event.key === "Escape" && (hashOpen || slashOpen)) {
      event.preventDefault();
      if (hashOpen && trigger) setDismissedHash(trigger.start);
      else setSlashDismissed(true);
      return;
    }
    // With quotes in the bar, Escape drops them first; the chat itself closes on the next one.
    if (event.key === "Escape" && quotes.length > 0) {
      event.preventDefault();
      clearQuotes();
      return;
    }
    if (lists === "hash") {
      if (event.key === "Enter" && !event.shiftKey) {
        const choice = hashShown[hashNav.active];
        if (choice) {
          event.preventDefault();
          choosePending(choice);
          return;
        }
      } else if (hashNav.handle(event.key)) {
        event.preventDefault();
        return;
      }
    }
    if (lists === "command") {
      if ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") {
        const command = commandMatches[commandNav.active];
        if (command) {
          event.preventDefault();
          chooseCommand(command);
          return;
        }
      } else if (commandNav.handle(event.key)) {
        event.preventDefault();
        return;
      }
    }
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey || (!coarse && !event.shiftKey))) {
      event.preventDefault();
      submit();
    }
  }

  const hashVisible = hashOpen && hashShown.length > 0;
  const commandsVisible = slashOpen && commands.status === "ready" && commandMatches.length > 0;
  const activeDescendant = hashVisible
    ? hashNav.active >= 0
      ? pendingOptionId(hashListId, hashNav.active)
      : undefined
    : commandsVisible && commandNav.active >= 0
      ? commandOptionId(commandListId, commandNav.active)
      : undefined;

  return (
    <form className="chat-composer" onSubmit={submit}>
      {contextSubject ? (
        <div className="chat-context">
          <span className="chat-context-label">{t.chat.contextLabel(contextSubject.title)}</span>
          <button
            type="button"
            className="chat-context-remove"
            aria-label={t.chat.contextRemove(contextSubject.title)}
            onClick={removeContext}
          >
            <span aria-hidden="true">×</span>
          </button>
        </div>
      ) : null}
      {ownerRequest === null ? null : (
        <div className="chat-context chat-request-chip" data-owner-request={ownerRequest.key}>
          <span className="chat-context-label">{t.chat.ownerRequest.chip(ownerRequest.title)}</span>
          <button
            type="button"
            className="chat-context-remove"
            aria-label={t.chat.ownerRequest.remove(ownerRequest.title)}
            onClick={removeOwnerRequest}
          >
            <span aria-hidden="true">×</span>
          </button>
        </div>
      )}
      {quotes.length === 0 ? null : <QuoteBar />}
      <PendingChips refs={refs.refs} onRemove={refs.remove} />
      <AttachmentChips attachments={attachments} />
      <div className="composer-field">
        {hashOpen ? (
          <div className="pending-pop pending-pop-hash chat-pop">
            <PendingList
              id={hashListId}
              options={hashShown}
              total={hashMatches.length}
              active={hashNav.active}
              status={source.loading ? "loading" : source.error ? "error" : "ready"}
              filtered={trigger.term !== ""}
              showSubjects={subjectId === null}
              onActivate={hashNav.setActive}
              onPick={choosePending}
            />
          </div>
        ) : null}
        {slashOpen ? (
          <div className="pending-pop pending-pop-hash chat-pop chat-command-pop">
            <CommandList
              id={commandListId}
              options={commandMatches}
              active={commandNav.active}
              term={slash?.term ?? ""}
              status={
                commands.status === "ready" ? "ready" : commands.status === "error" ? "error" : "loading"
              }
              onActivate={commandNav.setActive}
              onPick={chooseCommand}
            />
          </div>
        ) : null}
        <div className="chat-input-row" data-voice={voiceActive ? "true" : undefined}>
          <label className="sr-only" htmlFor={fieldId}>
            {t.chat.inputLabel}
          </label>
          <textarea
            id={fieldId}
            ref={field}
            data-chat-input=""
            className="input chat-input"
            rows={1}
            value={draft}
            placeholder={t.chat.placeholder}
            enterKeyHint={coarse ? "enter" : "send"}
            onChange={onChange}
            onPaste={onPasteFiles}
            onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
            onKeyDown={onKeyDown}
            aria-autocomplete={hashVisible || commandsVisible ? "list" : undefined}
            aria-controls={hashVisible ? hashListId : commandsVisible ? commandListId : undefined}
            aria-activedescendant={activeDescendant}
            hidden={voiceActive}
          />
          <VoiceRecorder
            onActiveChange={setVoiceActive}
            disabled={running}
            onSend={async (file, onProgress) => {
              const result = await sendVoice(file, { onProgress, replyTos: quotes });
              if (result.ok) clearQuotes();
              return result;
            }}
          />
          {voiceActive ? null : (
            <>
              {running ? (
                <button
                  type="button"
                  className="btn chat-stop chat-round"
                  disabled={controller.stopping}
                  aria-label={controller.stopping ? t.chat.stopping : t.chat.stop}
                  title={controller.stopping ? t.chat.stopping : t.chat.stop}
                  onClick={() => void controller.stop()}
                >
                  <StopIcon />
                </button>
              ) : null}
              {/* While a turn runs, Send only appears with something to send: the server queues the message. */}
              {!running || canSend ? (
                <button
                  type="submit"
                  className="btn btn-primary chat-send chat-round"
                  disabled={!canSend}
                  aria-label={t.chat.send}
                  title={t.chat.send}
                >
                  <SendIcon />
                </button>
              ) : null}
            </>
          )}
        </div>
      </div>
      <div className="chat-tools">
        <PendingPicker
          source={source}
          chosen={chosen}
          showSubjects={subjectId === null}
          disabled={refs.full}
          onPick={choosePending}
          onOpenChange={setPickerOpen}
          iconOnly
        />
        <input
          ref={files}
          type="file"
          className="chat-file-input"
          accept={ATTACH_ACCEPT}
          multiple
          tabIndex={-1}
          aria-hidden="true"
          data-chat-file-input=""
          onChange={onPickFiles}
        />
        <button
          type="button"
          className="btn btn-quiet chat-icon-button"
          disabled={attachments.full}
          aria-label={t.chat.attach.button}
          title={t.chat.attach.button}
          onClick={() => files.current?.click()}
        >
          <PaperclipIcon />
        </button>
        {coarse ? (
          <>
            <input
              ref={camera}
              type="file"
              className="chat-file-input"
              accept="image/*"
              capture="environment"
              tabIndex={-1}
              aria-hidden="true"
              data-chat-camera-input=""
              onChange={onPickFiles}
            />
            <button
              type="button"
              className="btn btn-quiet chat-icon-button"
              disabled={attachments.full}
              aria-label={t.chat.attach.camera}
              title={t.chat.attach.camera}
              onClick={() => camera.current?.click()}
            >
              <CameraIcon />
            </button>
          </>
        ) : null}
        <span className="muted chat-hint">
          {attachmentsBlock ?? (refs.full ? t.composer.pendingLimit(MAX_PENDING_REFS) : t.chat.hint)}
        </span>
      </div>
      <p className="sr-only" role="status">
        {refs.announcement}
      </p>
    </form>
  );
}
