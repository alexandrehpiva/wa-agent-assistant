import type { ReactNode } from "react";
import type { PanelEvent } from "../api/types.js";

type Kind = PanelEvent["kind"];

const GLYPHS: Record<Kind, ReactNode> = {
  owner_message: <path d="M3 4.5h10v6H8l-3 2.5v-2.5H3z" />,
  assistant_reply: (
    <>
      <circle cx="8" cy="8" r="5" />
      <path d="M6 8h4M8 6v4" />
    </>
  ),
  session_report: (
    <>
      <path d="M4 3h8v10H4z" />
      <path d="M6 6h4M6 8.5h4M6 11h2" />
    </>
  ),
  session_question: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M6.5 6.5a1.5 1.5 0 1 1 2.2 1.3c-.5.3-.7.6-.7 1.2M8 11.2v.1" />
    </>
  ),
  watch_alert: (
    <>
      <path d="M8 3 14 13H2z" />
      <path d="M8 7v3M8 11.5v.1" />
    </>
  ),
  approval_request: (
    <>
      <path d="M8 2.5 13 4.5v3.5c0 3-2 4.7-5 5.5-3-.8-5-2.5-5-5.5V4.5z" />
      <path d="m6 8 1.5 1.5L10.5 6.5" />
    </>
  ),
  panel_message: <path d="M3 8h8M8 4.5 11.5 8 8 11.5" />,
  note: (
    <>
      <path d="M4 3h6l2.5 2.5V13H4z" />
      <path d="M10 3v3h2.5" />
    </>
  ),
  view_published: (
    <>
      <rect x="2.5" y="3.5" width="11" height="9" rx="1" />
      <path d="M2.5 6.5h11" />
    </>
  ),
  other: (
    <>
      <circle cx="4" cy="8" r="1" />
      <circle cx="8" cy="8" r="1" />
      <circle cx="12" cy="8" r="1" />
    </>
  ),
};

export function KindIcon({ kind }: { kind: Kind }) {
  return (
    <svg
      className="kind-icon"
      data-kind={kind}
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {GLYPHS[kind]}
    </svg>
  );
}
