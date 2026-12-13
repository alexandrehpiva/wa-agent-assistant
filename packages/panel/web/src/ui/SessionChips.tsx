import type { SessionRef } from "../api/types.js";
import { t } from "../i18n/pt-BR.js";

export function SessionChips({ sessions }: { sessions: SessionRef[] }) {
  if (sessions.length === 0) return null;
  return (
    <ul className="chips" aria-label={t.header.sessions}>
      {sessions.map((session) => (
        <li key={session.code} className="chip">
          {session.name ? <span className="chip-name">{session.name}</span> : null}
          <span className="chip-code">{session.code}</span>
        </li>
      ))}
    </ul>
  );
}
