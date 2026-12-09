/**
 * DDL of the TOTP code state table, shared by the assistant migration and by the `wa totp` CLI
 * (which opens it directly, without the daemon). Counters only: never a code or a seed.
 */
export const TOTP_STATE_SQL = `
CREATE TABLE IF NOT EXISTS agent_totp_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_counter INTEGER NOT NULL DEFAULT 0, failed_count INTEGER NOT NULL DEFAULT 0, locked_until INTEGER,
  lockouts_24h INTEGER NOT NULL DEFAULT 0, lockout_window_start INTEGER,
  enrolled_at INTEGER, last_ok_at INTEGER
);
INSERT OR IGNORE INTO agent_totp_state (id) VALUES (1);
`;
