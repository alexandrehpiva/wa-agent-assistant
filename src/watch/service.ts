/**
 * Watch service: the facade used by the routes (CLI and assistant tools) and the chat commands. It creates (CLI
 * with resolved targets, or a card confirmed by the owner), lists, pauses, resumes and deletes; and it owns the
 * proposal opened through the conversation.
 *
 * The open card is answered by two paths that reach the SAME code: the numeric answer, read by the daemon
 * (`answerProposal`), and the answer in words, which the card interpreter (a model without tools) translates into
 * {id, picks} and the daemon validates by structure (`answerCard`).
 */
import { WaError } from "../core/types.js";
import { computeEdit, type EditInput } from "./edit.js";
import {
  buildProposal,
  type Candidate,
  checkPicks,
  GIVE_UP,
  LETTERS,
  PROPOSAL_TTL_MS,
  type ProposalAnswer,
  type ProposalPorts,
  type ProposalSpec,
  type ProposeInput,
  parseProposalAnswer,
  proposalCard,
  resolveCandidates,
  specFromAnswer,
} from "./proposal.js";
import type { SqliteWatchStore } from "./store.js";
import { teamsTargetLabel } from "./teams/mask.js";
import { jobLine, safe } from "./text.js";
import type { FireOutcome, GroupMode, WatchCreator, WatchJob, WatchSpec, WatchTarget } from "./types.js";
import { validateSpec } from "./validate.js";

export interface WatchView {
  job: WatchJob;
  targets: { label: string; kind: WatchTarget["kind"]; groupMode: GroupMode; masked: string }[];
  openBursts: number;
  lastFire: { at: number; outcome: FireOutcome } | null;
}

/** Edit requested through the conversation: the model describes it, with names as the owner said them. */
export interface EditProposeInput
  extends Omit<EditInput, "contextSessions" | "contextPaths" | "workSession"> {
  name: string;
  addTargets?: { query: string; label?: string; groupMode?: GroupMode; kind?: WatchTarget["kind"] }[];
  /** Names or parts of the names of the sessions (the daemon resolves them), replacing the current ones. */
  contextSessions?: string[];
  contextPaths?: string[];
}

/** What is kept between the edit card and the owner's answer. */
interface EditProposal {
  kind: "edit";
  jobId: string;
  jobName: string;
  input: EditInput;
  targets: { label: string; query: string; candidates: Candidate[]; groupMode?: GroupMode }[];
}

/** Open watch card, with no third-party text: only id, kind, options per target and deadline. */
export interface WatchCardBrief {
  id: string;
  kind: "watch_create" | "watch_edit";
  /** Number of candidates of each target, in card order (an edit without a new target: `[]`). */
  optionsPerTarget: number[];
  expiresAt: number;
}

/** Answer to the card already interpreted by the daemon's card interpreter. */
export type WatchCardAnswer = { kind: "confirm"; picks: number[] } | { kind: "cancel" };

/** The pending card read from the store. */
type OpenCard =
  | { id: string; expiresAt: number; kind: "create"; proposal: ProposalSpec }
  | { id: string; expiresAt: number; kind: "edit"; edit: EditProposal };

export const CARD_CLOSED_TEXT = "That watch card is no longer open.";

export interface WatchServiceDeps {
  store: SqliteWatchStore;
  now(): number;
  proposalPorts: ProposalPorts;
  /** Sends the card to the owner's own chat (the daemon writes it; never the model). */
  sendCard(text: string): Promise<void>;
  /** Asks the engine to re-evaluate (after creating or resuming). */
  poke?(): void;
}

function masked(jid: string): string {
  const teams = teamsTargetLabel(jid);
  if (teams !== null) return teams;
  if (jid.endsWith("@g.us")) return "group";
  const digits = jid.split("@")[0] ?? "";
  return digits.length >= 4 ? `****${digits.slice(-4)}` : "****";
}

export class WatchService {
  constructor(private readonly deps: WatchServiceDeps) {}

  get store(): SqliteWatchStore {
    return this.deps.store;
  }

  create(spec: WatchSpec, by: WatchCreator): WatchView {
    const job = this.deps.store.createJob(validateSpec(spec), by, this.deps.now());
    this.deps.poke?.();
    return this.view(job);
  }

  view(job: WatchJob): WatchView {
    const { store } = this.deps;
    const last = store.lastFire(job.id);
    return {
      job,
      targets: store
        .targets(job.id)
        .map((t) => ({ label: t.label, kind: t.kind, groupMode: t.groupMode, masked: masked(t.chatJid) })),
      openBursts: store.openBursts(job.id).length,
      lastFire: last ? { at: last.decidedAt, outcome: last.outcome } : null,
    };
  }

  list(includeDeleted = false): WatchView[] {
    return this.deps.store.listJobs(includeDeleted).map((j) => this.view(j));
  }

  private require(ref: string): WatchJob {
    const job = this.deps.store.resolveJob(ref);
    if (!job || job.state === "deleted")
      throw new WaError("NOT_FOUND", `no watch named "${ref}"`, { reason: "not_found" });
    return job;
  }

  pause(ref: string, reason = "owner"): WatchView {
    const job = this.require(ref);
    this.deps.store.setState(job.id, "paused", reason, this.deps.now());
    this.deps.poke?.();
    return this.view(this.require(job.id));
  }

  resume(ref: string): WatchView {
    const job = this.require(ref);
    this.deps.store.setState(job.id, "active", null, this.deps.now());
    this.deps.poke?.();
    return this.view(this.require(job.id));
  }

  /** Edit by the owner in the terminal: applies directly (`added` = new targets already resolved). */
  edit(ref: string, input: EditInput, added: WatchSpec["targets"] = []): WatchView & { changes: string[] } {
    const job = this.require(ref);
    const result = computeEdit(job, this.deps.store.targets(job.id), input, added);
    const updated = this.deps.store.updateJob(job.id, result.patch, result.targets, this.deps.now());
    this.deps.poke?.();
    return { ...this.view(updated), changes: result.changes };
  }

  /** Edit through the conversation: resolves sessions, paths and new targets and sends the card with the before and after. */
  async proposeEdit(
    input: EditProposeInput,
    runId: string | null,
    deliver: boolean,
  ): Promise<{ card: string; ready: boolean }> {
    const job = this.require(input.name);
    const ports = this.deps.proposalPorts;
    const { name: _name, addTargets, contextSessions, contextPaths, ...rest } = input;
    const edit: EditInput = { ...rest };
    if (contextSessions) {
      const ids: string[] = [];
      for (const q of contextSessions) {
        const found = await ports.resolveSession(q);
        if (!found)
          throw new WaError("NOT_FOUND", `no single Claude Code session matches "${q}"`, {
            reason: "session_not_found",
          });
        ids.push(found.id.toLowerCase());
      }
      edit.contextSessions = ids;
    }
    if (contextPaths) {
      for (const p of contextPaths) {
        if (!(await ports.pathAllowed(p)))
          throw new WaError(
            "POLICY_DENIED",
            `the path "${p}" is not inside assistant.sessions.roots or does not exist`,
            {
              reason: "path_not_allowed",
            },
          );
      }
      edit.contextPaths = contextPaths;
    }
    const targets: EditProposal["targets"] = [];
    for (const t of addTargets ?? []) {
      targets.push({
        label: (t.label ?? t.query).trim(),
        query: t.query,
        candidates: await resolveCandidates(t.query, ports, t.kind),
        ...(t.groupMode ? { groupMode: t.groupMode } : {}),
      });
    }
    // Validate now with the first candidate of each new target (the final choice comes in the answer).
    const provisional = computeEdit(
      job,
      this.deps.store.targets(job.id),
      edit,
      targets.map((t, i) => ({
        chatJid: t.candidates[0]?.chatJid ?? `${100000 + i}@s.whatsapp.net`,
        label: t.label,
        kind: t.candidates[0]?.kind ?? "person",
        ...(t.groupMode ? { groupMode: t.groupMode } : {}),
      })),
    );
    const lines = [`[Watch "${safe(job.name)}"] Change it like this (check before I apply it):`];
    for (const c of provisional.changes) if (!c.startsWith("add ")) lines.push(`- ${c}`);
    targets.forEach((t, i) => {
      const options =
        t.candidates.length === 0
          ? `I found nobody for "${safe(t.query)}"`
          : t.candidates.map((c, j) => `${j + 1}) ${c.display}`).join("  ");
      lines.push(`- add ${LETTERS[i]}) ${safe(t.label)}: ${options}`);
    });
    const ready = targets.every((t) => t.candidates.length > 0);
    if (!ready)
      lines.push("I cannot apply it like this: tell me again who to add, with another name or the number.");
    else if (targets.every((t) => t.candidates.length === 1)) lines.push(`Reply 1 to apply. ${GIVE_UP}`);
    else
      lines.push(
        `Reply with the number of each one, in order (e.g. "${targets.map(() => "1").join(", ")}"). ${GIVE_UP}`,
      );
    const card = lines.join("\n");
    if (ready) {
      const proposal: EditProposal = { kind: "edit", jobId: job.id, jobName: job.name, input: edit, targets };
      this.deps.store.createProposal({
        runId,
        specJson: JSON.stringify(proposal),
        now: this.deps.now(),
        ttlMs: PROPOSAL_TTL_MS,
      });
    }
    if (deliver) await this.deps.sendCard(card);
    return { card, ready };
  }

  remove(ref: string): { removed: string } {
    const job = this.require(ref);
    this.deps.store.setState(job.id, "deleted", null, this.deps.now());
    this.deps.poke?.();
    return { removed: job.name };
  }

  /** Text of `/watches`. */
  listText(): string {
    const views = this.list();
    if (views.length === 0) {
      return 'No watches. To create one, ask me, for example: "monitor Bruno and group X; if I take more than 3 min to answer, suggest a reply".';
    }
    const lines = ["Watches:"];
    views.forEach((v, i) => {
      lines.push(jobLine(v.job, this.deps.store.targets(v.job.id), i + 1));
    });
    lines.push("Commands: /watch pause NAME, /watch resume NAME, /watch delete NAME.");
    return lines.join("\n");
  }

  // ---- proposal through the conversation ------------------------------------------------------------------

  /** Resolves, stores the proposal and sends the daemon's card. Returns the card (for the run and for simulate). */
  async propose(
    input: ProposeInput,
    runId: string | null,
    deliver: boolean,
  ): Promise<{ card: string; ready: boolean }> {
    const proposal = await buildProposal(input, this.deps.proposalPorts);
    // Validate what can be validated now (name, limits, window), with provisional targets only for the check.
    validateSpec({
      ...proposal.base,
      targets: proposal.targets.map((t, i) => ({
        chatJid: t.candidates[0]?.chatJid ?? `${100000 + i}@s.whatsapp.net`,
        label: t.label,
        kind: "person",
      })),
    });
    if (this.deps.store.findByName(proposal.base.name)) {
      throw new WaError("INVALID_INPUT", `a watch named "${proposal.base.name}" already exists`, {
        reason: "name_taken",
      });
    }
    const card = proposalCard(proposal);
    const ready = proposal.targets.every((t) => t.candidates.length > 0);
    if (ready) {
      this.deps.store.createProposal({
        runId,
        specJson: JSON.stringify(proposal),
        now: this.deps.now(),
        ttlMs: PROPOSAL_TTL_MS,
      });
    }
    if (deliver) await this.deps.sendCard(card);
    return { card, ready };
  }

  /** The pending card (not expired). Unreadable content cancels the card. */
  private openCard(): OpenCard | null {
    const pending = this.deps.store.pendingProposal(this.deps.now());
    if (!pending) return null;
    let parsed: ProposalSpec | EditProposal;
    try {
      parsed = JSON.parse(pending.specJson) as ProposalSpec | EditProposal;
    } catch {
      this.deps.store.setProposalState(pending.id, "cancelled");
      return null;
    }
    const at = { id: pending.id, expiresAt: pending.expiresAt };
    if ("kind" in parsed && parsed.kind === "edit") return { ...at, kind: "edit", edit: parsed };
    return { ...at, kind: "create", proposal: parsed as ProposalSpec };
  }

  private static targetsOf(card: OpenCard): ProposalSpec["targets"] {
    return card.kind === "edit" ? card.edit.targets : card.proposal.targets;
  }

  /** Open watch card (creation or edit), with no third-party text: only id, kind, options per target and deadline. */
  pendingCard(): WatchCardBrief | null {
    const card = this.openCard();
    if (!card) return null;
    return {
      id: card.id,
      kind: card.kind === "edit" ? "watch_edit" : "watch_create",
      optionsPerTarget: WatchService.targetsOf(card).map((t) => t.candidates.length),
      expiresAt: card.expiresAt,
    };
  }

  /**
   * The owner's numeric answer to the open card, recognized by the daemon. `null` = not a structural answer (goes
   * on to the model).
   */
  answerProposal(text: string): string | null {
    const card = this.openCard();
    if (!card) return null;
    const answer = parseProposalAnswer(text, { targets: WatchService.targetsOf(card) });
    if (answer.kind === "none") return null;
    return this.applyAnswer(card, answer).text;
  }

  /**
   * Applies the interpreted answer. Validates that `id` is the pending card (not expired), and the picks (one per
   * target, 1..n). Returns the daemon's text for the owner.
   */
  answerCard(id: string, answer: WatchCardAnswer): { ok: boolean; text: string } {
    const card = this.openCard();
    if (!card || card.id !== id) return { ok: false, text: CARD_CLOSED_TEXT };
    if (answer.kind === "cancel") return this.applyAnswer(card, answer);
    const picks = Array.isArray(answer.picks) ? answer.picks : [];
    const checked = checkPicks(picks, { targets: WatchService.targetsOf(card) });
    if (checked.kind === "none") return { ok: false, text: CARD_CLOSED_TEXT };
    return this.applyAnswer(card, checked);
  }

  /** Single path for creation, edit and cancellation from an already-read answer. */
  private applyAnswer(
    card: OpenCard,
    answer: Exclude<ProposalAnswer, { kind: "none" }>,
  ): { ok: boolean; text: string } {
    if (answer.kind === "invalid")
      return {
        ok: false,
        text: `I did not understand the choice: ${answer.reason}. Answer again with the numbers.`,
      };
    if (card.kind === "edit") return this.applyEdit(card.id, card.edit, answer);
    const proposal = card.proposal;
    if (answer.kind === "cancel") {
      this.deps.store.setProposalState(card.id, "cancelled");
      return { ok: true, text: `Cancelled the watch "${safe(proposal.base.name)}". Nothing was saved.` };
    }
    try {
      const view = this.create(specFromAnswer(proposal, answer.picks), "owner_chat");
      this.deps.store.setProposalState(card.id, "confirmed");
      const who = view.targets.map((t) => `${safe(t.label)} (${t.masked})`).join(", ");
      return {
        ok: true,
        text: `Watch "${safe(view.job.name)}" is active: ${who}. To view, pause or delete it: /watches.`,
      };
    } catch (error) {
      this.deps.store.setProposalState(card.id, "cancelled");
      return {
        ok: false,
        text: `Could not activate it: ${error instanceof Error ? error.message : "error"}. Nothing was saved.`,
      };
    }
  }

  private applyEdit(
    proposalId: string,
    p: EditProposal,
    answer: { kind: "confirm"; picks: number[] } | { kind: "cancel" },
  ): { ok: boolean; text: string } {
    if (answer.kind === "cancel") {
      this.deps.store.setProposalState(proposalId, "cancelled");
      return { ok: true, text: `Cancelled the change to the watch "${safe(p.jobName)}". Nothing changed.` };
    }
    try {
      const shape = { base: {} as ProposalSpec["base"], targets: p.targets };
      const added = specFromAnswer(shape, answer.picks).targets;
      const view = this.edit(p.jobId, p.input, added);
      this.deps.store.setProposalState(proposalId, "confirmed");
      return {
        ok: true,
        text: `Watch "${safe(view.job.name)}" updated: ${view.changes.map(safe).join("; ")}.`,
      };
    } catch (error) {
      this.deps.store.setProposalState(proposalId, "cancelled");
      return {
        ok: false,
        text: `Could not apply it: ${error instanceof Error ? error.message : "error"}. Nothing changed.`,
      };
    }
  }
}
