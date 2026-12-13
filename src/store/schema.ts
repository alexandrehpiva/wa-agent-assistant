/**
 * SQL schema, version 1, of the local database. Everything is parameterized at run time;
 * only static DDL lives here (no user value is ever interpolated).
 *
 * Decisions:
 * - `messages.seq` is the rowid (AUTOINCREMENT): never reused, stable across updates.
 *   The logical uniqueness of a message is `UNIQUE(chat_jid, id)`.
 * - `*_norm` columns hold the text lowercased and without accents, for substring search.
 * - `reactions` has no FK to `messages`: a reaction can arrive before its message (history).
 * - `message_fts` is an external-content FTS5 table, kept in sync by triggers.
 */
export const SCHEMA_V1 = `
CREATE TABLE chats (
  jid TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT,
  name_norm TEXT,
  unread_count INTEGER NOT NULL DEFAULT 0,
  last_message_at INTEGER,
  last_message_preview TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  muted_until INTEGER
);
CREATE INDEX idx_chats_last_message_at ON chats (last_message_at DESC);

CREATE TABLE contacts (
  jid TEXT PRIMARY KEY,
  phone TEXT,
  name TEXT,
  name_norm TEXT,
  push_name TEXT,
  push_norm TEXT,
  is_business INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_contacts_phone ON contacts (phone);

CREATE TABLE groups (
  jid TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  subject_norm TEXT NOT NULL,
  description TEXT,
  owner_jid TEXT,
  created_at INTEGER,
  announce INTEGER NOT NULL DEFAULT 0,
  is_restricted INTEGER NOT NULL DEFAULT 0,
  participants_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_jid TEXT NOT NULL,
  id TEXT NOT NULL,
  sender_jid TEXT,
  sender_name TEXT,
  from_me INTEGER NOT NULL,
  timestamp INTEGER NOT NULL,
  kind TEXT NOT NULL,
  text TEXT,
  quoted_message_id TEXT,
  media_json TEXT,
  starred INTEGER NOT NULL DEFAULT 0,
  edited INTEGER NOT NULL DEFAULT 0,
  deleted INTEGER NOT NULL DEFAULT 0,
  UNIQUE (chat_jid, id)
);
CREATE INDEX idx_messages_chat_time ON messages (chat_jid, timestamp DESC, seq DESC);

CREATE TABLE reactions (
  chat_jid TEXT NOT NULL,
  message_id TEXT NOT NULL,
  sender_jid TEXT NOT NULL,
  emoji TEXT NOT NULL,
  PRIMARY KEY (chat_jid, message_id, sender_jid)
) WITHOUT ROWID;

CREATE VIRTUAL TABLE message_fts USING fts5(
  text,
  content = 'messages',
  content_rowid = 'seq',
  tokenize = 'unicode61 remove_diacritics 2'
);
CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN
  INSERT INTO message_fts (rowid, text) VALUES (new.seq, new.text);
END;
CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN
  INSERT INTO message_fts (message_fts, rowid, text) VALUES ('delete', old.seq, old.text);
END;
CREATE TRIGGER messages_fts_update AFTER UPDATE OF text ON messages BEGIN
  INSERT INTO message_fts (message_fts, rowid, text) VALUES ('delete', old.seq, old.text);
  INSERT INTO message_fts (rowid, text) VALUES (new.seq, new.text);
END;

CREATE TABLE drafts (
  id TEXT PRIMARY KEY,
  chat_jid TEXT NOT NULL,
  kind TEXT NOT NULL,
  preview TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL
);
CREATE INDEX idx_drafts_status ON drafts (status, created_at DESC);

CREATE TABLE audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  action TEXT NOT NULL,
  chat_jid TEXT,
  actor TEXT NOT NULL,
  outcome TEXT NOT NULL,
  detail TEXT
);
CREATE INDEX idx_audit_outcome_at ON audit (outcome, at);
`;

/**
 * Schema version 2 (additive, no data loss):
 * - `messages.is_history`: 1 for messages inserted by a history batch. Pre-existing rows stay 0
 *   (their origin was not recorded in v1).
 * - `raw_messages`: the engine's original protobuf per (chat, id), with the message `timestamp` for retention.
 *   No FK to `messages`: retention is independent and the original can arrive before the row.
 */
export const SCHEMA_V2 = `
ALTER TABLE messages ADD COLUMN is_history INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_messages_live_seq ON messages (seq) WHERE is_history = 0;

CREATE TABLE raw_messages (
  chat_jid TEXT NOT NULL,
  id TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  raw BLOB NOT NULL,
  PRIMARY KEY (chat_jid, id)
) WITHOUT ROWID;
CREATE INDEX idx_raw_messages_timestamp ON raw_messages (timestamp);
`;

/**
 * Schema version 3 (additive): verified name of business contacts (Baileys `verifiedName`),
 * with a normalized column for accent-insensitive search.
 */
export const SCHEMA_V3 = `
ALTER TABLE contacts ADD COLUMN verified_name TEXT;
ALTER TABLE contacts ADD COLUMN verified_norm TEXT;
`;

/**
 * Schema version 4 (additive): local aliases written by the owner (`aliases`). Entries from the phone's
 * contacts app never reach linked devices, so the owner names chats here.
 * `alias_norm` (lowercase, no accents) is the unique key; `alias` keeps the original spelling.
 */
export const SCHEMA_V4 = `
CREATE TABLE aliases (
  alias_norm TEXT PRIMARY KEY,
  alias TEXT NOT NULL,
  jid TEXT NOT NULL,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX idx_aliases_jid ON aliases (jid);
`;

/**
 * Schema version 5 (additive): author of the original in `raw_messages` (`from_me`, `sender_jid`). The message id
 * is chosen by the sender, so the (chat, id) key alone would let a third party overwrite someone else's
 * original. With the author stored, `putRaw` only overwrites when the author matches. Old rows keep NULL
 * (unknown author: the first write that carries an author adopts them).
 */
export const SCHEMA_V5 = `
ALTER TABLE raw_messages ADD COLUMN from_me INTEGER;
ALTER TABLE raw_messages ADD COLUMN sender_jid TEXT;
`;

/**
 * Schema version 6 (additive): `messages.forwarded` (1 = forwarded, from `contextInfo.isForwarded`).
 * Old rows stay 0 (the origin was not recorded). The assistant never executes a forwarded message.
 */
export const SCHEMA_V6 = `
ALTER TABLE messages ADD COLUMN forwarded INTEGER NOT NULL DEFAULT 0;
`;

/**
 * Schema version 7 (additive): `secret_scrubs`, the ledger of messages the secret filter claimed
 * before any write (e.g. the authenticator code typed in the self chat). It stores ONLY ids and the
 * state of the delete-for-everyone: never text, code or proposal id. `INSERT OR IGNORE` by (chat, id) makes
 * redelivery (reconnect, history) idempotent. `IF NOT EXISTS` because an existing test simulates an
 * older version by touching only `user_version`. `state`: `pending` (revoke in progress or to be retried),
 * `revoked`, `failed` (attempts exhausted).
 */
export const SCHEMA_V7 = `
CREATE TABLE IF NOT EXISTS secret_scrubs (
  chat_jid TEXT NOT NULL,
  message_id TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  PRIMARY KEY (chat_jid, message_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_secret_scrubs_state ON secret_scrubs (state, next_attempt_at);
`;

/**
 * Schema version 8 (additive): `ephemeral_secrets`, the ledger of messages the daemon sent WITHOUT redaction to the
 * owner's own chat (a one-time login link) and must delete for everyone at `expires_at`. It stores ONLY ids,
 * times and state: never text. The inbound path drops any event for these ids before it writes anything, so the
 * text is not kept in `messages` either. `state`: `pending` (to delete or retry), `deleted`, `failed` (attempts
 * exhausted; `owner_notified` says whether the owner was told).
 */
export const SCHEMA_V8 = `
CREATE TABLE IF NOT EXISTS ephemeral_secrets (
  chat_jid TEXT NOT NULL,
  message_id TEXT NOT NULL,
  session_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  owner_notified INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat_jid, message_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_ephemeral_secrets_state ON ephemeral_secrets (state, expires_at);
`;
