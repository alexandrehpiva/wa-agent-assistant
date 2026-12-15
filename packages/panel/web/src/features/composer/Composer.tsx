import {
  type ChangeEvent,
  type FormEvent,
  type KeyboardEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ApiRequestError } from "../../api/errors.js";
import { useApi, useCache } from "../../data/context.js";
import { isEventQuery, isSubjectDetail, isSubjectList } from "../../data/keys.js";
import { t } from "../../i18n/pt-BR.js";
import { useChatSheet } from "../chat/ChatProvider.js";
import { readComposerDraft, writeComposerDraft } from "../chat/draft-storage.js";
import { SendIcon } from "../chat/icons.js";
import { VoiceRecorder } from "../chat/VoiceRecorder.js";
import { findHashTrigger, type HashTrigger, removeHashTrigger } from "./hash-trigger.js";
import { PendingChips } from "./PendingChips.js";
import { PendingList, pendingOptionId } from "./PendingList.js";
import { PendingPicker } from "./PendingPicker.js";
import {
  filterChoices,
  groupBySubject,
  PENDING_CHOICE_LIMIT,
  type PendingChoice,
  usePendingChoices,
} from "./pending-choices.js";
import { useActiveOption } from "./use-active-option.js";
import { MAX_PENDING_REFS, usePendingRefs } from "./use-pending-refs.js";

interface Props {
  /** The subject being viewed, if any. */
  subject: { id: string; title: string } | null;
}

type Outcome =
  | { kind: "idle" }
  | { kind: "accepted" }
  | { kind: "refused"; reason: string | null }
  | { kind: "failed"; reason: string | null }
  | { kind: "stale" }
  | { kind: "unreachable" };

const IDLE: Outcome = { kind: "idle" };

/** A message already handed to the server and not yet answered: shown at once, the box is free for the next one. */
interface Inflight {
  id: number;
  text: string;
}

/** How much of a sending message the discreet line shows. */
const INFLIGHT_PREVIEW = 80;

function outcomeText(outcome: Outcome): string | null {
  switch (outcome.kind) {
    case "accepted":
      return t.composer.accepted;
    case "refused":
      return outcome.reason ? t.composer.refused(outcome.reason) : t.composer.refusedNoReason;
    case "failed":
      return outcome.reason ? t.composer.failed(outcome.reason) : t.composer.failedNoReason;
    case "stale":
      return t.composer.pendingStale;
    case "unreachable":
      return t.composer.unreachable;
    default:
      return null;
  }
}

function clipPreview(text: string): string {
  const flat = text.replace(/\s+/g, " ");
  return flat.length > INFLIGHT_PREVIEW ? `${flat.slice(0, INFLIGHT_PREVIEW)}...` : flat;
}

export function Composer({ subject }: Props) {
  const api = useApi();
  const cache = useCache();
  const chat = useChatSheet();
  const fieldId = useId();
  const hashListId = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const caretAfter = useRef<number | null>(null);
  const [voiceActive, setVoiceActive] = useState(false);
  // The draft is kept per subject in local storage, so it outlives the app being closed by the system in the background.
  const draftSubject = subject?.id ?? null;
  const [text, setTextState] = useState(() => readComposerDraft(draftSubject));
  const draftOwner = useRef(draftSubject);
  const setText = (next: string) => {
    setTextState(next);
    writeComposerDraft(draftOwner.current, next);
  };
  useEffect(() => {
    if (draftOwner.current === draftSubject) return;
    draftOwner.current = draftSubject;
    setTextState(readComposerDraft(draftSubject));
  }, [draftSubject]);
  // The box grows with the text, up to the style's cap; only then it scrolls.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the text is what changes the height
  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  }, [text]);
  const [caret, setCaret] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [attach, setAttach] = useState(true);
  const [outcome, setOutcome] = useState<Outcome>(IDLE);
  // The box is never locked while a message is on its way: each send is a separate entry here.
  const [inflight, setInflight] = useState<Inflight[]>([]);
  const nextInflightId = useRef(0);
  const textRef = useRef(text);
  textRef.current = text;

  // The subject the message is tied to: with it, the list offers that subject's pending items; without it, all of them.
  const subjectId = subject && attach ? subject.id : null;
  const [pickerOpen, setPickerOpen] = useState(false);
  const hashWanted = findHashTrigger(text, caret) !== null;
  const source = usePendingChoices(subjectId, pickerOpen || hashWanted);
  const pendingRefs = usePendingRefs();
  const chosen = new Set(pendingRefs.refs.map((ref) => ref.eventId));

  const trigger: HashTrigger | null = findHashTrigger(text, caret);
  const hashOpen = trigger !== null && !pendingRefs.full && trigger.start !== dismissedAt;
  const hashMatches = hashOpen ? groupBySubject(filterChoices(source.choices, trigger.term, chosen)) : [];
  const hashShown = hashMatches.slice(0, PENDING_CHOICE_LIMIT);
  const hashNav = useActiveOption(hashShown.length);
  const hashTerm = trigger?.term;
  // A new word after the `#` starts again from the first option.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a change of the typed term resets the choice
  useEffect(() => hashNav.reset(), [hashTerm]);
  // The caret of the message box after the `#word` was taken out, once the new text is in the box.
  useEffect(() => {
    if (caretAfter.current === null) return;
    field.current?.setSelectionRange(caretAfter.current, caretAfter.current);
    caretAfter.current = null;
  });

  /** Gives a message that did not go back to the box (ahead of what was typed meanwhile), draft included. */
  function giveBack(ownerDraft: string | null, sentText: string, sentRefs: readonly PendingChoice[]) {
    if (draftOwner.current === ownerDraft) {
      const current = textRef.current;
      setText(current.trim() === "" ? sentText : `${sentText}\n${current}`);
      pendingRefs.restore(sentRefs);
    } else {
      // The owner moved to another subject: the text waits in that subject's own draft.
      const kept = readComposerDraft(ownerDraft);
      writeComposerDraft(ownerDraft, kept.trim() === "" ? sentText : `${sentText}\n${kept}`);
    }
  }

  async function send() {
    const trimmed = text.trim();
    if (trimmed === "") return;
    const sentRefs = pendingRefs.refs;
    const sentSubjectId = subjectId;
    const ownerDraft = draftOwner.current;
    const entry: Inflight = { id: nextInflightId.current++, text: trimmed };
    // Optimistic: the message shows as sending and the box is free at once, before the server answers.
    setInflight((list) => [...list, entry]);
    setText("");
    setCaret(0);
    pendingRefs.clear();
    setOutcome(IDLE);
    let failed: Outcome | null = null;
    try {
      const { outgoing } = await api.ask({
        text: trimmed,
        subjectId: sentSubjectId,
        ...(sentRefs.length > 0 ? { pendingRefs: sentRefs.map((ref) => ({ eventId: ref.eventId })) } : {}),
      });
      if (outgoing.status === "accepted") {
        setOutcome({ kind: "accepted" });
      } else {
        failed = { kind: outgoing.status === "refused" ? "refused" : "failed", reason: outgoing.reason };
      }
    } catch (cause) {
      if (cause instanceof ApiRequestError && cause.code === "daemon_unavailable") {
        failed = { kind: "failed", reason: cause.message };
      } else if (
        cause instanceof ApiRequestError &&
        (cause.code === "invalid_input" || cause.code === "not_found")
      ) {
        failed = { kind: "stale" };
      } else {
        failed = { kind: "unreachable" };
      }
    } finally {
      setInflight((list) => list.filter((item) => item.id !== entry.id));
      cache.invalidate((id) => isEventQuery(id) || isSubjectList(id) || isSubjectDetail(id));
    }
    if (failed) {
      giveBack(ownerDraft, trimmed, sentRefs);
      setOutcome(failed);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    void send();
  }

  function choose(choice: PendingChoice) {
    if (!pendingRefs.add(choice)) return;
    if (trigger) {
      const next = removeHashTrigger(text, trigger);
      setText(next.text);
      setCaret(next.caret);
      caretAfter.current = next.caret;
    }
    field.current?.focus();
  }

  function onChange(event: ChangeEvent<HTMLTextAreaElement>) {
    setText(event.target.value);
    setCaret(event.target.selectionStart);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void send();
      return;
    }
    if (!hashOpen) return;
    if (event.key === "Escape") {
      event.preventDefault();
      setDismissedAt(trigger.start);
    } else if (event.key === "Enter" && !event.shiftKey) {
      const choice = hashShown[hashNav.active];
      if (!choice) return;
      event.preventDefault();
      choose(choice);
    } else if (hashNav.handle(event.key)) {
      event.preventDefault();
    }
  }

  function onAttachChange(checked: boolean) {
    setAttach(checked);
    if (checked && subject) pendingRefs.keepOnly(subject.id);
  }

  const message =
    inflight.length > 0 && outcome.kind === "idle"
      ? t.composer.sendingCount(inflight.length)
      : outcomeText(outcome);
  const failure =
    outcome.kind === "refused" ||
    outcome.kind === "failed" ||
    outcome.kind === "stale" ||
    outcome.kind === "unreachable";
  const listVisible = hashOpen && hashShown.length > 0;
  return (
    <form className="composer" onSubmit={submit}>
      <label className="composer-label" htmlFor={fieldId}>
        {subject ? t.composer.labelSubject(subject.title) : t.composer.labelGeneral}
      </label>
      <PendingChips refs={pendingRefs.refs} onRemove={pendingRefs.remove} />
      <div className="composer-field">
        {hashOpen ? (
          <div className="pending-pop pending-pop-hash">
            <PendingList
              id={hashListId}
              options={hashShown}
              total={hashMatches.length}
              active={hashNav.active}
              status={source.loading ? "loading" : source.error ? "error" : "ready"}
              filtered={trigger.term !== ""}
              showSubjects={subjectId === null}
              onActivate={hashNav.setActive}
              onPick={choose}
            />
          </div>
        ) : null}
        <div className="composer-row" data-voice={voiceActive ? "true" : undefined}>
          <textarea
            id={fieldId}
            ref={field}
            className="input composer-input"
            rows={1}
            value={text}
            placeholder={t.composer.placeholder}
            onChange={onChange}
            onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
            onKeyDown={onKeyDown}
            hidden={voiceActive}
            aria-autocomplete={hashOpen ? "list" : undefined}
            aria-controls={listVisible ? hashListId : undefined}
            aria-activedescendant={
              listVisible && hashNav.active >= 0 ? pendingOptionId(hashListId, hashNav.active) : undefined
            }
          />
          {chat.available ? (
            <VoiceRecorder
              onActiveChange={setVoiceActive}
              onSend={(file, onProgress) =>
                chat.sendVoiceNote(file, { subject: subjectId === null ? null : subject, onProgress })
              }
              afterSend={
                <>
                  <span>{t.chat.voice.sentToChat}</span>{" "}
                  <button type="button" className="btn btn-quiet" onClick={() => chat.open()}>
                    {t.chat.voice.openChat}
                  </button>
                </>
              }
            />
          ) : null}
          {voiceActive ? null : (
            <button
              type="submit"
              className="btn btn-primary composer-send"
              disabled={text.trim() === ""}
              aria-label={t.composer.send}
              title={t.composer.send}
            >
              <SendIcon />
            </button>
          )}
        </div>
      </div>
      <div className="composer-foot">
        <div className="composer-tools">
          <PendingPicker
            source={source}
            chosen={chosen}
            showSubjects={subjectId === null}
            disabled={pendingRefs.full}
            onPick={choose}
            onOpenChange={setPickerOpen}
          />
          {subject ? (
            <label className="check">
              <input type="checkbox" checked={attach} onChange={(e) => onAttachChange(e.target.checked)} />
              <span>{t.composer.attach}</span>
            </label>
          ) : (
            <span className="muted">{t.composer.hint}</span>
          )}
          {pendingRefs.full ? (
            <span className="muted">{t.composer.pendingLimit(MAX_PENDING_REFS)}</span>
          ) : null}
        </div>
        <p className="composer-outcome" data-failure={failure} role={failure ? "alert" : "status"}>
          {message}
          {failure ? (
            <>
              {" "}
              {t.composer.textKept}{" "}
              <button type="button" className="btn btn-quiet" onClick={() => void send()}>
                {t.composer.retry}
              </button>
            </>
          ) : null}
        </p>
      </div>
      {inflight.length > 0 ? (
        <ul className="composer-sent" aria-label={t.composer.sentListLabel}>
          {inflight.map((item) => (
            <li key={item.id} className="composer-sent-item" title={item.text}>
              {t.composer.sentItem(clipPreview(item.text))}
            </li>
          ))}
        </ul>
      ) : null}
      <p className="sr-only" role="status">
        {pendingRefs.announcement}
      </p>
    </form>
  );
}
