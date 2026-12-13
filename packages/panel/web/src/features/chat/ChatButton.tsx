import { useEffect, useState } from "react";
import { t } from "../../i18n/pt-BR.js";

interface Props {
  /** Approvals and code requests waiting for the owner: the badge. */
  waiting: number;
  /** A turn is running: the button pulses lightly. */
  running: boolean;
  onOpen: () => void;
}

/** The parts of the screen that sit at the bottom edge: the button rises above them instead of covering them. */
const BOTTOM_BARS = ".composer, .save-bar";

/** The height of the bottom bar on screen now (0 when there is none or it is hidden). */
function bottomBarHeight(): number {
  let tallest = 0;
  for (const bar of document.querySelectorAll<HTMLElement>(BOTTOM_BARS)) {
    if (bar.getClientRects().length === 0) continue;
    tallest = Math.max(tallest, bar.getBoundingClientRect().height);
  }
  return Math.ceil(tallest);
}

/** Follows the bottom bar of whatever screen is showing, so the button never sits on the message box or the save bar. */
function useLift(): number {
  const [lift, setLift] = useState(0);
  useEffect(() => {
    let frame = 0;
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => measure());
    const measure = () => {
      // A bar that appeared after the first measure is watched from now on (observing the same one twice is a no-op).
      for (const bar of document.querySelectorAll(BOTTOM_BARS)) sizes?.observe(bar);
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setLift(bottomBarHeight()));
    };
    measure();
    const root = document.getElementById("root") ?? document.body;
    const mutations = new MutationObserver(measure);
    mutations.observe(root, { childList: true, subtree: true });
    window.addEventListener("resize", measure);
    return () => {
      cancelAnimationFrame(frame);
      mutations.disconnect();
      sizes?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);
  return lift;
}

/** The floating button that opens the chat: bottom right above the gesture area, with a badge and a light pulse. */
export function ChatButton({ waiting, running, onOpen }: Props) {
  const lift = useLift();
  const label = waiting > 0 ? `${t.chat.buttonLabel}. ${t.chat.buttonWaiting(waiting)}` : t.chat.buttonLabel;
  return (
    <button
      type="button"
      className="chat-fab"
      data-chat-fab=""
      data-running={running}
      aria-label={label}
      style={{ "--chat-fab-lift": `${lift}px` } as React.CSSProperties}
      onClick={onOpen}
    >
      <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true" focusable="false">
        <path
          d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-4.2 3.6c-.5.4-1.3.1-1.3-.6V16A2.5 2.5 0 0 1 4 13.5z"
          fill="currentColor"
        />
      </svg>
      {waiting > 0 ? (
        <span className="chat-fab-badge" aria-hidden="true">
          {waiting}
        </span>
      ) : null}
    </button>
  );
}
