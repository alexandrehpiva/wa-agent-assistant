import { useId, useState } from "react";
import { t } from "../../i18n/pt-BR.js";
import type { ToolStep } from "./chat-state.js";

/** More steps than this are folded into "N etapas" (the running one stays visible). */
export const TOOL_COLLAPSE_AFTER = 3;

const PHASE_TEXT = { running: t.chat.stepRunning, ok: t.chat.stepDone, failed: t.chat.stepFailed } as const;

/**
 * What the assistant is doing while it works, as short labels (never arguments or results). Many steps fold into a
 * button "N etapas" that opens the list; a step that is still running always shows.
 */
export function ToolSteps({ steps }: { steps: readonly ToolStep[] }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  if (steps.length === 0) return null;
  const folded = steps.length > TOOL_COLLAPSE_AFTER;
  const shown = folded && !open ? steps.filter((step) => step.phase === "running") : steps;
  return (
    <div className="chat-steps">
      {folded ? (
        <button
          type="button"
          className="chat-steps-toggle"
          aria-expanded={open}
          aria-controls={listId}
          onClick={() => setOpen(!open)}
        >
          {open ? t.chat.stepsToggle(steps.length, true) : t.chat.steps(steps.length)}
        </button>
      ) : null}
      <ul id={listId} className="chat-steps-list" aria-label={t.chat.stepsRegion}>
        {shown.map((step) => (
          <li key={step.id} className="chat-step" data-phase={step.phase}>
            <span className="chat-step-mark" aria-hidden="true" />
            <span className="chat-step-label">{step.label}</span>
            <span className="sr-only">{`, ${PHASE_TEXT[step.phase]}`}</span>
            {step.durationMs !== null ? (
              <span className="chat-step-time">{t.chat.stepDuration(step.durationMs)}</span>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
