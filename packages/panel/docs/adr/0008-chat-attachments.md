# 0008. Chat attachments are stored by the assistant, on local disk, by content hash

Date: 2026-12-13. Status: Accepted. Builds on [0007](0007-panel-chat-as-assistant-channel.md).

## Context

The chat sends and receives photos, documents and audio, and the assistant sends files to the owner. The database of the panel already runs in a container with a persistent volume; the question is whether files need a container too, for example an S3-compatible store.

What exists today: the assistant already stores WhatsApp media on its own local disk, under the state folder, with safe names (letters, digits, `_`, `-`), mode 0600 files in 0700 folders, a download cap of 64 MB, and a single outbox folder from which sending accepts files. Nothing cleans those folders. Only the assistant touches those bytes.

## Options considered

1. Local disk of the assistant, content-addressed, behind a replaceable interface.
2. GridFS inside the panel's MongoDB. It puts the assistant's files into an optional component; without the panel the assistant could not reach its own files, and WhatsApp media would stay in two places.
3. An S3-compatible server in a container (MinIO, Garage, SeaweedFS, Ceph RGW): one more service, more keys, one more point of failure, and a second place for the same bytes. The community edition of MinIO is in maintenance mode and its repository is archived.
4. A cloud-emulator image with persistence. It is a test emulator, not storage, and persistence is not in its free image.

## Decision

Option 1.

- Files live in the assistant's state folder as `files/sha256/<2 hex>/<hash>.<ext>`, folder 0700, file 0600, atomic writes (temporary file then rename). The index is the `channel_files` table of the encrypted database: id, hash, cleaned original name, type detected from content, size, origin (owner, assistant, WhatsApp), conversation, date, last use.
- The panel stores no bytes. It uploads to the assistant and downloads through the assistant in streams, and keeps only the reference (`FileRef`: id, hash, name, type, size) that the contract package carries.
- No duplication: WhatsApp media cited in the chat is referenced by its message id and served from the media folder; a file the assistant generated in the outbox and sends to the chat is registered by hash and moved or hard-linked into the files folder, not copied.
- The `FileStore` port (write as stream, open by byte range, look up, delete, usage) lives in the assistant `core`, because only the assistant touches bytes. An S3 adapter can be added later, without changes to the panel or the screen, if files must be served by another machine or the folder grows past tens of gigabytes.
- Security: only the authenticated panel downloads, always through the assistant; a signed download link valid for 5 minutes for one file and one conversation serves the audio player and the download button; the file name is never used as a path; the type is checked from the content against an allowlist, not from the extension; size caps per type and never above the 64 MB of the assistant; responses use `Content-Disposition: attachment` and `nosniff`; nothing is executed. An antivirus hook exists and is off by default. A document the owner sends counts as third-party text, as on WhatsApp.
- Space: a configurable quota (default 5 GB) with a warning at 80%; new uploads are refused when it is full; cleanup of the oldest unused files happens only when the owner asks, from the health screen. Nothing is deleted by itself.
- Backup and restore: the files folder and the assistant database form one set. The existing backup of the database gains the list of hashes, and a restore checks each hash and marks missing files unavailable without breaking the conversation.

## Consequences

- No new container or credentials; the same file is stored once; the folder is covered by the same backup as the state folder.
- Bytes are in the clear on disk, protected by permissions like WhatsApp media today, not by the database encryption. Moving to another machine means copying the folder.
- The panel's own MongoDB has no backup routine in the panel code; that is recorded as a separate pending item.
- Quota and cleanup are visible and owner-driven, which avoids silent loss but needs the owner to act when the quota is reached.
