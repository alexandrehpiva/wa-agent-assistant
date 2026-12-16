import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import type { OwnerRequestDecision, OwnerRequestDetail } from "../../../api/types.js";
import { useApi } from "../../../data/context.js";
import { t } from "../../../i18n/pt-BR.js";
import { type DecisionFailure, decisionFailure } from "./decision-errors.js";

const CODE_LENGTH = 6;

export interface DecisionPanelProps {
  detail: OwnerRequestDetail;
  /** The daemon took the decision. */
  onDecided(decision: OwnerRequestDecision): void;
  /** The request is not open any more (answered elsewhere, expired, cancelled): the page reads it again and says why. */
  onClosed(failure: DecisionFailure): void;
}

type Phase =
  | { step: "choose" }
  | { step: "confirm"; decision: OwnerRequestDecision }
  | { step: "sending"; decision: OwnerRequestDecision };

/**
 * Approve or deny, in two steps: the buttons, then a confirmation that says what will happen and, when the request
 * needs it, asks for the authenticator code. The code lives only in this field: it is sent once, the field is emptied at
 * once, and it is never put in a shared state, the address, the storage or a message of the page.
 */
export function DecisionPanel({ detail, onDecided, onClosed }: DecisionPanelProps) {
  const api = useApi();
  const text = t.notifications.detail.actions;
  const [phase, setPhase] = useState<Phase>({ step: "choose" });
  const [failure, setFailure] = useState<DecisionFailure | null>(null);
  const [code, setCode] = useState("");
  const codeId = useId();
  const hintId = useId();
  const confirmRef = useRef<HTMLFormElement>(null);
  const chooseRef = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);

  const { approve, deny, code: needsCode } = detail.actions;
  const step = phase.step;
  const decision = phase.step === "choose" ? null : phase.decision;
  const askCode = decision === "approve" && needsCode;

  // The keyboard goes where the next thing to do is: the code box, or the confirming button.
  useEffect(() => {
    if (step !== "confirm") return;
    if (askCode) field.current?.focus();
    else confirmRef.current?.querySelector<HTMLElement>("[data-confirm]")?.focus();
  }, [step, askCode]);

  const choose = (next: OwnerRequestDecision) => {
    setFailure(null);
    setCode("");
    setPhase({ step: "confirm", decision: next });
  };

  const back = () => {
    setFailure(null);
    setCode("");
    setPhase({ step: "choose" });
    // After the buttons are back.
    setTimeout(() => chooseRef.current?.focus(), 0);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (phase.step !== "confirm") return;
    const chosen = phase.decision;
    const typed = askCode ? code : undefined;
    // The code is out of the field before the call goes: whatever the answer is, nothing of it stays here.
    setCode("");
    setFailure(null);
    setPhase({ step: "sending", decision: chosen });
    try {
      await api.ownerRequestDecide(detail.key, chosen, typed);
      onDecided(chosen);
    } catch (error) {
      const next = decisionFailure(error);
      setFailure(next);
      if (next.closed !== null) {
        setPhase({ step: "choose" });
        onClosed(next);
      } else setPhase({ step: "confirm", decision: chosen });
    }
  };

  const sending = phase.step === "sending";
  const ready = !askCode || code.length === CODE_LENGTH;

  return (
    <section className="request-actions" aria-label={text.regionLabel}>
      {phase.step === "choose" ? (
        <div className="request-buttons">
          {approve ? (
            <button
              ref={chooseRef}
              type="button"
              className="btn btn-primary request-button"
              onClick={() => choose("approve")}
            >
              {text.approve}
            </button>
          ) : null}
          {deny ? (
            <button type="button" className="btn request-button request-deny" onClick={() => choose("deny")}>
              {text.deny}
            </button>
          ) : null}
        </div>
      ) : (
        <form ref={confirmRef} className="request-confirm" onSubmit={submit} autoComplete="off">
          <h3>{decision === "approve" ? text.confirmApproveTitle : text.confirmDenyTitle}</h3>
          <p className="request-consequence">{decision === "approve" ? detail.ifApprove : detail.ifDeny}</p>
          {askCode ? (
            <div className="request-code">
              <label htmlFor={codeId}>{text.codeLabel}</label>
              <input
                ref={field}
                id={codeId}
                className="input request-code-input"
                type="password"
                inputMode="numeric"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                maxLength={CODE_LENGTH}
                pattern={`[0-9]{${CODE_LENGTH}}`}
                enterKeyHint="done"
                value={code}
                disabled={sending}
                aria-describedby={hintId}
                onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, CODE_LENGTH))}
              />
              <p id={hintId} className="request-hint">
                {text.codeHint}
              </p>
            </div>
          ) : null}
          <div className="request-buttons">
            <button
              type="submit"
              data-confirm=""
              className={
                decision === "approve" ? "btn btn-primary request-button" : "btn request-button request-deny"
              }
              disabled={sending || !ready}
            >
              {sending ? text.sending : decision === "approve" ? text.confirmApprove : text.confirmDeny}
            </button>
            <button type="button" className="btn btn-quiet request-button" disabled={sending} onClick={back}>
              {text.back}
            </button>
          </div>
        </form>
      )}
      <p className="request-error" role="alert">
        {failure?.message ?? ""}
      </p>
    </section>
  );
}
