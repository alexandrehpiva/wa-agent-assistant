import type { ApprovalCard as ApprovalCardData, GateCard as GateCardData } from "@wa-agent/contracts";
import { type FormEvent, useId, useRef, useState } from "react";
import type { PendingApproval, PendingGate } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import { formatClock } from "../../i18n/time.js";
import type { ApprovalOutcome, GateOutcome } from "./use-chat-controller.js";

const CODE_LENGTH = 6;

/** The warnings a card can carry, in the order they are shown (the one about third parties first). */
const WARNING_KEYS = ["thirdPartyContext", "delegatedSession", "strictRoute"] as const;
type WarningKey = (typeof WARNING_KEYS)[number];

/**
 * Which warnings an approval asks for, from every source that carries them (the tray item and the card of the same
 * request in the conversation). An absent flag is no warning, and one source saying so is enough.
 */
export function warningsOf(
  ...sources: (Pick<ApprovalCardData, WarningKey> | null | undefined)[]
): WarningKey[] {
  return WARNING_KEYS.filter((key) => sources.some((source) => source?.[key] === true));
}

/** The short notices the owner reads before deciding, in the panel's own words. */
function Warnings({ keys }: { keys: readonly WarningKey[] }) {
  if (keys.length === 0) return null;
  return (
    <ul className="chat-card-warnings" aria-label={t.chat.approval.warningsLabel}>
      {keys.map((key) => (
        <li key={key} data-warning={key}>
          {t.chat.approval.warnings[key]}
        </li>
      ))}
    </ul>
  );
}

/** The approval the owner can still decide: what is asked, where it goes, until when, and the two buttons. */
export function ApprovalCard({
  approval,
  card,
  onDecide,
}: {
  approval: PendingApproval;
  /** The card of the same request in the conversation, which carries its warnings; `null` when it is not loaded. */
  card?: ApprovalCardData | null;
  onDecide: (approvalId: string, decision: "approve" | "reject") => Promise<ApprovalOutcome>;
}) {
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const headingId = useId();

  async function decide(decision: "approve" | "reject") {
    setBusy(decision);
    setNote(null);
    const outcome = await onDecide(approval.approvalId, decision);
    setBusy(null);
    if (outcome === "already_resolved") setNote(t.chat.approval.alreadyResolved);
    else if (outcome === "failed") setNote(t.chat.approval.failed);
  }

  return (
    <section className="chat-card chat-card-approval" aria-labelledby={headingId}>
      <h3 id={headingId} className="chat-card-title">
        {t.chat.approval.title}
      </h3>
      <p className="chat-card-summary">{approval.summary}</p>
      {approval.destination === null ? null : (
        <p className="chat-card-meta">{t.chat.approval.destination(approval.destination)}</p>
      )}
      <p className="chat-card-meta">{t.chat.approval.expires(formatClock(approval.expiresAt))}</p>
      <Warnings keys={warningsOf(approval, card)} />
      <div className="chat-card-actions">
        <button
          type="button"
          className="btn btn-primary chat-card-button"
          disabled={busy !== null}
          onClick={() => void decide("approve")}
        >
          {t.chat.approval.approve}
        </button>
        <button
          type="button"
          className="btn chat-card-button"
          disabled={busy !== null}
          onClick={() => void decide("reject")}
        >
          {t.chat.approval.reject}
        </button>
      </div>
      <p className="chat-card-note" role="status">
        {busy === null ? note : t.chat.approval.working}
      </p>
    </section>
  );
}

/**
 * The request for the authenticator code. The field sits here, outside the message box: numeric keyboard, one-time-code
 * autofill. The digits live only in this field's state while they are typed and are emptied as soon as they are sent;
 * they are never stored, logged or put in the conversation.
 */
export function GateCard({
  gate,
  onSubmit,
}: {
  gate: PendingGate;
  onSubmit: (gateId: string, code: string) => Promise<GateOutcome>;
}) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const headingId = useId();
  const fieldId = useId();

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (code.length !== CODE_LENGTH || busy) return;
    const sent = code;
    setCode("");
    setBusy(true);
    setNote(null);
    const outcome = await onSubmit(gate.gateId, sent);
    setBusy(false);
    if (outcome.kind === "rejected") setNote(t.chat.gate.rejected);
    else if (outcome.kind === "locked") {
      setNote(t.chat.gate.locked(outcome.retryAt === null ? null : formatClock(outcome.retryAt)));
    } else if (outcome.kind === "failed") setNote(t.chat.gate.failed);
    field.current?.focus();
  }

  return (
    <form
      className="chat-card chat-card-gate"
      aria-labelledby={headingId}
      onSubmit={(event) => void submit(event)}
    >
      <h3 id={headingId} className="chat-card-title">
        {t.chat.gate.title}
      </h3>
      <p className="chat-card-meta">{t.chat.gate.lead}</p>
      <label className="chat-card-label" htmlFor={fieldId}>
        {t.chat.gate.label}
      </label>
      <div className="chat-card-actions">
        <input
          id={fieldId}
          ref={field}
          className="input chat-code"
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9]*"
          maxLength={CODE_LENGTH}
          value={code}
          disabled={busy}
          // Only digits are kept: the field checks the shape of the code, nothing more.
          onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, CODE_LENGTH))}
        />
        <button
          type="submit"
          className="btn btn-primary chat-card-button"
          disabled={busy || code.length !== CODE_LENGTH}
        >
          {busy ? t.chat.gate.submitting : t.chat.gate.submit}
        </button>
      </div>
      <p className="chat-card-meta">{t.chat.gate.attempts(gate.attemptsLeft)}</p>
      <p className="chat-card-note" role="status">
        {note}
      </p>
    </form>
  );
}

/** An approval card inside the conversation: read only, with how it ended. The buttons live in the tray at the top. */
export function ApprovalRecord({ card }: { card: ApprovalCardData }) {
  const via = card.via === null ? "" : ` ${t.chat.approval.via(card.via)}`;
  return (
    <div className="chat-card chat-card-record" data-state={card.state}>
      <p className="chat-card-summary">{card.summary}</p>
      {card.destination === null ? null : (
        <p className="chat-card-meta">{t.chat.approval.destination(card.destination)}</p>
      )}
      <Warnings keys={warningsOf(card)} />
      <p className="chat-card-meta">
        {card.state === "pending"
          ? t.chat.approval.waiting
          : `${t.chat.approval[card.state]}${card.state === "expired" ? "" : via}`}
      </p>
    </div>
  );
}

/** A code request inside the conversation: read only, with how it ended. */
export function GateRecord({ card }: { card: GateCardData }) {
  return (
    <div className="chat-card chat-card-record" data-state={card.state}>
      <p className="chat-card-meta">
        {card.state === "pending" ? t.chat.gate.waiting : t.chat.gate.closed(card.state)}
      </p>
    </div>
  );
}
