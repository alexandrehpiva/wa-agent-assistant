/**
 * Types shared between the owner-channel screen (`secrets`) and the broker (`owner-channel`), which cannot import
 * each other: what the screen understands from an owner reply and what it asks of the broker.
 */

/** Owner reply that became an action. */
export enum ReplyType {
  Submit = "submit",
  Deny = "deny",
}

/** Claimed message that became neither a submission nor a denial; the broker answers with fixed text. */
export enum NoteKind {
  Ambiguous = "ambiguous",
  Closed = "closed",
  Checking = "checking",
}

export type OwnerChannelNote =
  | { kind: NoteKind.Ambiguous; codes: readonly string[] }
  | { kind: NoteKind.Closed; shortCode: string }
  | { kind: NoteKind.Checking; shortCode: string };
