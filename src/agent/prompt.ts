/**
 * Turn prompt assembly. The static persona goes in `--append-system-prompt` (written once per session);
 * everything that changes (date, memory, forwarded context, the request) goes in the user turn. Third-party text
 * (a forwarded message) goes in a block labelled as untrusted data with its tags neutralized; the owner's request
 * also has its tags neutralized so it cannot forge another block.
 *
 * The persona and the fixed texts of the turn come from the `personas` catalog and are read at call time, so the
 * language is the one in effect when the prompt is built.
 */
import type { RequestOrigin } from "../core/agent-ports.js";
import { neutralize } from "../core/prompt-tags.js";
import { isoLocal } from "../core/text.js";
import { getLocale, type Locale, SUPPORTED_LOCALES, t } from "../i18n/index.js";

/** Bumped when the persona changes: the Claude session is rotated so the new persona takes effect. */
export const PERSONA_VERSION = 44;

/**
 * The persona version in a language. The Claude session is rotated when it changes, so a language change takes effect
 * in the next turn as a persona change does. en-US (the default) keeps `PERSONA_VERSION`.
 */
export function personaVersionFor(locale: Locale = getLocale()): number {
  return PERSONA_VERSION + SUPPORTED_LOCALES.indexOf(locale) * 100000;
}

/**
 * The panel duty (ADR 0007, layer 1): what the subjects panel is, when to update and reorganize it, the method and the
 * error branches. Part of the fixed instructions of every channel; it does not depend on the panel being up. Changing
 * any of these texts changes what the session was started with, so `PERSONA_VERSION` must be bumped with it.
 */
export const PANEL_DUTY_PERSONA_KEYS = [
  "panel.duty.persona.what",
  "panel.duty.persona.whenToUpdate",
  "panel.duty.persona.whenToReorganize",
  "panel.duty.persona.method",
  "panel.duty.persona.unsure",
  "panel.duty.persona.errors",
  "panel.duty.persona.attention",
  "panel.duty.persona.notify",
] as const;

function panelDutyPersona(): string[] {
  return PANEL_DUTY_PERSONA_KEYS.map((key) => t(key));
}

/** The assistant's persona, the static system prompt of the owner's session, in the current language. */
export function assistantPersona(options: { ccaAccounts?: boolean } = {}): string {
  return [
    t("personas.agentPrompt.persona.identity"),
    t("personas.agentPrompt.persona.brief"),
    t("personas.agentPrompt.persona.dataOnly"),
    t("personas.agentPrompt.persona.daemonState"),
    t("personas.agentPrompt.persona.conversationState"),
    t("personas.agentPrompt.persona.intermediary"),
    t("personas.agentPrompt.persona.noCodes"),
    t("personas.agentPrompt.persona.thirdPartyDraft"),
    t("personas.agentPrompt.persona.passContext"),
    t("personas.agentPrompt.persona.skillsAndCommands"),
    t("personas.agentPrompt.persona.verifyFirst"),
    t("personas.agentPrompt.persona.lookBeforeAsking"),
    t("personas.agentPrompt.persona.truncatedText"),
    t("personas.agentPrompt.persona.replyLength"),
    t("personas.agentPrompt.persona.writingRule"),
    t("personas.agentPrompt.persona.noSecuritySettings"),
    t("personas.agentPrompt.persona.settingsChanges"),
    t("personas.agentPrompt.persona.sessionRouting"),
    t("personas.agentPrompt.persona.groups"),
    t("personas.agentPrompt.persona.unlock"),
    t("personas.agentPrompt.persona.noTyping"),
    t("personas.agentPrompt.persona.jobs"),
    t("personas.agentPrompt.persona.routines"),
    t("personas.agentPrompt.persona.remember"),
    t("personas.agentPrompt.persona.longTermMemory"),
    t("personas.agentPrompt.persona.workingMemory"),
    t("personas.agentPrompt.persona.sessionsStatus"),
    t("personas.agentPrompt.persona.diary"),
    t("personas.agentPrompt.persona.totp"),
    t("personas.agentPrompt.persona.watches"),
    t("personas.agentPrompt.persona.toolCalls"),
    t("personas.agentPrompt.persona.earlierMessages"),
    t("personas.agentPrompt.persona.deliveryFollowUp"),
    t("personas.agentPrompt.persona.complaints"),
    t("personas.agentPrompt.persona.selfContained"),
    t("personas.agentPrompt.persona.imagesAndQuotes"),
    t("personas.agentPrompt.persona.readHistory"),
    t("personas.agentPrompt.persona.findOwnMessage"),
    t("personas.agentPrompt.persona.voiceReplies"),
    t("personas.agentPrompt.persona.cannotDo"),
    t("personas.agentPrompt.persona.harnessSplit"),
    t("personas.agentPrompt.persona.cursorSessions"),
    t("personas.agentPrompt.persona.continueSession"),
    ...panelDutyPersona(),
    ...(options.ccaAccounts === true ? [t("personas.agentPrompt.persona.ccaAccounts")] : []),
  ].join("\n");
}

export interface TurnRequest {
  text: string;
  origin: RequestOrigin;
  /** Epoch ms da mensagem. */
  at: number;
  /**
   * Image of this message. `label` = attached to the turn ("image 1"), the model sees it; `note` = not attached
   * (the reason, in English). The local path never enters the prompt: the model does not read daemon files.
   */
  image?: { label: string } | { note: string } | null;
  /**
   * Voice note whose transcript the daemon corrected (names and terms, by a tool-less run using only the owner's
   * own data): what Whisper returned before the correction. Absent when nothing changed.
   */
  rawTranscript?: string | null;
  /**
   * The message arrived late (the daemon was down or disconnected) and had not been processed yet. The recovery
   * turn marks it with the local time and the fact, and the model decides what still applies.
   */
  late?: boolean;
}

export interface ForwardedContext {
  text: string;
  at: number;
}

export interface TurnPromptInput {
  requests: readonly TurnRequest[];
  /** The recovery turn only lists and asks (the "choose" option of the card). */
  lateChoose?: boolean;
  forwarded?: readonly ForwardedContext[];
  /** Block from the `MemoryInjector` (empty if the memory has not changed since the last send). */
  memoryBlock?: string;
  /** `<open_session_questions>` block built by the daemon (already neutralized and untrusted). */
  openQuestionsBlock?: string;
  /** `<daemon_state>` block: the daemon's truth about unlocks, the code request and modes. */
  daemonStateBlock?: string;
  /** `<recent_history>` block: only when the conversation restarted; trusted daemon content. */
  historyBlock?: string;
  /** `<earlier_history>` block: older literal messages next to the summary, for a conversation that keeps its 24-hour window (WhatsApp). */
  earlierHistoryBlock?: string;
  /** `<conversation_summary>` block: the continuity summary, only when the conversation starts a new session. */
  summaryBlock?: string;
  /** `<other_channel_requests>` block: the owner's last requests on the other channel, built by the daemon. */
  otherChannelRequestsBlock?: string;
  /** `<conversation_state>` block: the thread of the conversation, built by the daemon every turn. */
  conversationStateBlock?: string;
  /** `<conversation_topics>` block: the assistant's own working memory by subject, built by the daemon. */
  conversationTopicsBlock?: string;
  /** `<subjects_panel>` block: the owner's subjects panel (open subjects and pending items), built by the daemon. */
  subjectsPanelBlock?: string;
  /** `<owner_messages>` block: the owner's recent messages with their ids, built by the daemon. */
  ownerMessagesBlock?: string;
  /**
   * Quote block: `<quoted_chain>` (the whole chain of quotes) or the older `<quoted_message>`.
   */
  quotedBlock?: string;
  /** `<pending_question>` block: the question the last answer ended with. */
  pendingQuestionBlock?: string;
  /** `<screen_subject>` and `<referenced_pending>`: what the owner had on the screen when he typed in the panel chat. */
  webContextBlock?: string;
  now: number;
}

// The tag list and `neutralize` live in `core/prompt-tags.ts` so the memory can use the same neutralization
// without depending on the agent layer.
export { neutralize };

/** Local time with offset: the owner reads times in their own zone, never in UTC. */
function iso(epochMs: number): string {
  return isoLocal(epochMs);
}

/**
 * Instruction of the recovery turn. Requests marked `arrived_late` are the owner's own words, sent while the daemon
 * was down; the daemon had not processed them yet. The model acts as if they were new, with common sense about what
 * the elapsed time made useless, and tells the owner what it did and did not do with each one.
 */
export function lateRecoveryNote(): string {
  return [
    t("personas.agentPrompt.lateRecovery.recovery"),
    t("personas.agentPrompt.lateRecovery.handle"),
    t("personas.agentPrompt.lateRecovery.answer"),
  ].join(" ");
}

/**
 * `assistant.lateMessages = "ask"` (option 2 of the card): the owner wants to choose. The model executes nothing in
 * this turn: it lists each message with its time and what it would do, and asks which ones to do.
 */
export function lateChooseNote(): string {
  return [t("personas.agentPrompt.lateChoose.turn"), t("personas.agentPrompt.lateChoose.doNotAct")].join(" ");
}

export function buildTurnPrompt(input: TurnPromptInput): string {
  const parts: string[] = [t("personas.agentPrompt.turn.currentTime", { time: iso(input.now) })];
  if (input.daemonStateBlock) parts.push(input.daemonStateBlock);
  if (input.conversationStateBlock) parts.push(input.conversationStateBlock);
  if (input.conversationTopicsBlock) parts.push(input.conversationTopicsBlock);
  if (input.subjectsPanelBlock) parts.push(input.subjectsPanelBlock);
  if (input.ownerMessagesBlock) parts.push(input.ownerMessagesBlock);
  if (input.summaryBlock) parts.push(input.summaryBlock);
  if (input.historyBlock) parts.push(input.historyBlock);
  if (input.earlierHistoryBlock) parts.push(input.earlierHistoryBlock);
  if (input.otherChannelRequestsBlock) parts.push(input.otherChannelRequestsBlock);
  if (input.memoryBlock) parts.push(input.memoryBlock);
  if (input.openQuestionsBlock) parts.push(input.openQuestionsBlock);
  if (input.forwarded && input.forwarded.length > 0) {
    parts.push(
      "<forwarded_context>",
      t("personas.agentPrompt.turn.forwardedHeader"),
      ...input.forwarded.map((f) => `- [${iso(f.at)}] ${neutralize(f.text).replace(/\n/g, "\n  ")}`),
      "</forwarded_context>",
    );
  }
  if (input.quotedBlock) parts.push(input.quotedBlock);
  if (input.pendingQuestionBlock) parts.push(input.pendingQuestionBlock);
  if (input.webContextBlock) parts.push(input.webContextBlock);
  for (const request of input.requests) {
    const attrs = [
      `via="${request.origin}"`,
      `at="${iso(request.at)}"`,
      ...(request.late ? ['arrived_late="true"'] : []),
    ].join(" ");
    const image = request.image;
    const bare = request.origin === "image" && request.text.trim() === "";
    const attachment = !image
      ? ""
      : "label" in image
        ? bare
          ? t("personas.agentPrompt.turn.photoAttachedBare", { label: image.label })
          : t("personas.agentPrompt.turn.photoAttached", { label: image.label })
        : bare
          ? t("personas.agentPrompt.turn.photoNotAttachedBare", { note: image.note })
          : t("personas.agentPrompt.turn.photoNotAttached", { note: image.note });
    const raw = request.rawTranscript
      ? t("personas.agentPrompt.turn.voiceCorrected", {
          raw: neutralize(request.rawTranscript).replace(/\s+/g, " ").trim(),
        })
      : "";
    parts.push(`<owner_request ${attrs}>\n${neutralize(request.text)}${raw}${attachment}\n</owner_request>`);
  }
  if (input.requests.some((r) => r.late)) {
    parts.push(input.lateChoose ? lateChooseNote() : lateRecoveryNote());
  } else if (input.requests.length > 1) {
    parts.push(t("personas.agentPrompt.turn.quickSuccession"));
  }
  return parts.join("\n\n");
}

/**
 * System prompt of the group assistant. Short and general; the rules of the request (who speaks, what is data, the
 * output format) come in the turn prompt built by the daemon. With the browser on, the system text says the
 * `browser_*` tools exist (otherwise the model does not use them in its first answers).
 */
export function groupAssistantPersona(browser: boolean, list = false): string {
  return [
    browser
      ? t("personas.agentPrompt.groupPersona.browserIntro")
      : t("personas.agentPrompt.groupPersona.webOnlyIntro"),
    ...(list ? [t("personas.agentPrompt.groupPersona.listNote")] : []),
    list
      ? t("personas.agentPrompt.groupPersona.noToolsWithList")
      : t("personas.agentPrompt.groupPersona.noTools"),
    groupPersonaTail(),
  ].join(" ");
}

function groupPersonaTail(): string {
  return [
    t("personas.agentPrompt.groupPersona.untrustedTags"),
    t("personas.agentPrompt.groupPersona.replyLanguage"),
  ].join(" ");
}
