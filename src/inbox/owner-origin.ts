/**
 * Proof of owner origin. ONLY the daemon builds it, and only for a message that meets all of these at once:
 * it arrived in the owner's own chat (`chatIsOwnerSelfChat`), sent by their account (`fromOwnerAccount`), and the
 * assistant run did not read web or third-party content (`runTainted === false`).
 *
 * What the daemon KNOWS: the chat JID, whether the message came from the owner's account (`fromMe` in the own chat),
 * the message identifier and the run's taint flag (reads of external content).
 * What the daemon does NOT KNOW: whether a person typed that text. Pasted or forwarded text, or text sent from another
 * linked device or by automation on the owner's account, is indistinguishable. That is why the text delivered to the
 * model is always labeled as WhatsApp data and gains no authority for high-tier actions.
 *
 * In TypeScript the proof is a brand object registered in a private `WeakSet`: a literal built from outside does not
 * pass `isOwnerOriginProof`. It is a process defense (against carelessness), not against malicious code in the daemon.
 */
export interface OwnerOriginFacts {
  chatIsOwnerSelfChat: boolean;
  fromOwnerAccount: boolean;
  runTainted: boolean;
  /** Id of the owner message that originated the send (audit correlation). */
  sourceMessageId: string;
  /**
   * `true` when the body is the owner's text without rewriting; `false` when the assistant summarized it
   * (origin `assistant_run`).
   */
  bodyIsOwnerVerbatim: boolean;
}

export interface OwnerOriginProof {
  /**
   * `owner_terminal`: the owner in the terminal, after the human gate (authenticator code). `owner_watch`: the work
   * session the owner chose on a Teams watch.
   */
  readonly kind: "owner_self_chat" | "owner_terminal" | "owner_watch";
  readonly sourceMessageId: string;
  readonly bodyIsOwnerVerbatim: boolean;
}

const issued = new WeakSet<object>();

export function buildOwnerOriginProof(facts: OwnerOriginFacts): OwnerOriginProof | null {
  if (!facts.chatIsOwnerSelfChat || !facts.fromOwnerAccount || facts.runTainted) return null;
  if (facts.sourceMessageId.length === 0) return null;
  const proof: OwnerOriginProof = Object.freeze({
    kind: "owner_self_chat",
    sourceMessageId: facts.sourceMessageId,
    bodyIsOwnerVerbatim: facts.bodyIsOwnerVerbatim,
  });
  issued.add(proof);
  return proof;
}

/**
 * Owner proof for the resend through the terminal (`wa inbox resend`). Only after the human gate approved (the
 * authenticator app code); `sourceRef` is the id of the resent note, for the audit. `bodyIsOwnerVerbatim` repeats what
 * the ORIGINAL note was (the body goes back as it was, signed again).
 */
export function buildOwnerTerminalProof(facts: {
  gateApproved: boolean;
  sourceRef: string;
  bodyIsOwnerVerbatim: boolean;
}): OwnerOriginProof | null {
  if (!facts.gateApproved || facts.sourceRef.length === 0) return null;
  const proof: OwnerOriginProof = Object.freeze({
    kind: "owner_terminal",
    sourceMessageId: facts.sourceRef,
    bodyIsOwnerVerbatim: facts.bodyIsOwnerVerbatim,
  });
  issued.add(proof);
  return proof;
}

/**
 * Proof for the note that a Teams watch leaves in the work session's inbox. The authority is the configuration the
 * OWNER made through the terminal (`wa watch add|edit --work-session`, actor `cli`); at delivery time the daemon checks
 * that the watch is still active and that the destination is exactly the session configured on it. The body is never
 * the owner's literal words (fixed daemon text with the watch instructions): the note's origin is `watch_forward`, and
 * third-party text only goes in the context blocks, marked. `sourceMessageId` is the watch id, for the audit.
 */
export function buildWatchForwardProof(facts: {
  jobId: string;
  watchActive: boolean;
  destinationIsWorkSession: boolean;
}): OwnerOriginProof | null {
  if (!facts.watchActive || !facts.destinationIsWorkSession || facts.jobId.length === 0) return null;
  const proof: OwnerOriginProof = Object.freeze({
    kind: "owner_watch",
    sourceMessageId: facts.jobId,
    bodyIsOwnerVerbatim: false,
  });
  issued.add(proof);
  return proof;
}

export function isOwnerOriginProof(value: unknown): value is OwnerOriginProof {
  return typeof value === "object" && value !== null && issued.has(value);
}

const EDGE_QUOTES = /^["'\u201c\u201d\u2018\u2019\u00ab\u00bb]+|["'\u201c\u201d\u2018\u2019\u00ab\u00bb]+$/g;

function normalizeForVerbatim(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim().replace(EDGE_QUOTES, "").trim();
}

/**
 * The body is literal only if, with whitespace and edge quotes normalized, it is EQUAL to the owner's whole message.
 * A loose excerpt of it (or the message with something extra) is an assistant summary, not the owner's words.
 */
export function isOwnerVerbatim(sourceText: string | null | undefined, body: string): boolean {
  if (typeof sourceText !== "string") return false;
  const wanted = normalizeForVerbatim(body);
  return wanted.length > 0 && wanted === normalizeForVerbatim(sourceText);
}
