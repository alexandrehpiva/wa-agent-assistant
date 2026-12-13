/**
 * State of the Settings screen: what the owner typed, the save, and the authenticator card for what loosens a limit.
 * It lives above the section list and the section content, so a held change stays on screen while the owner moves
 * between sections. The code typed in the card is handed to `confirm` and kept nowhere here.
 */
import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from "react";
import { ApiRequestError } from "../../api/errors.js";
import type { PendingConfirmation, SettingsResponse } from "../../api/types.js";
import { useApi, useCache } from "../../data/context.js";
import { queryKeys } from "../../data/keys.js";
import { useQuery } from "../../data/use-query.js";
import { t } from "../../i18n/pt-BR.js";
import { type Draft, type Drafts, hasProblem, requestsFor } from "./model.js";

export type Tone = "ok" | "error";
export interface Notice {
  tone: Tone;
  text: string;
}

/** What the card says about the last attempt. */
export type CardState =
  | { kind: "idle" }
  | { kind: "wrong"; attemptsLeft: number }
  | { kind: "paused"; retryAfterSec: number }
  | { kind: "expired" }
  | { kind: "assistant-down" }
  | { kind: "failed" };

export interface SettingsController {
  settings: SettingsResponse | undefined;
  loading: boolean;
  error: Error | undefined;
  reload(): void;
  drafts: Drafts;
  setDraft(key: string, draft: Draft | null): void;
  discard(): void;
  /** How many settings the save would send, and whether some draft cannot be saved as written. */
  changeCount: number;
  blocked: boolean;
  saving: boolean;
  save(): Promise<void>;
  notice: Notice | null;
  /** The change held for the code, if any. */
  pending: PendingConfirmation | null;
  card: CardState;
  confirming: boolean;
  confirm(code: string): Promise<void>;
  giveUp(): Promise<void>;
  closeCard(): void;
}

const Context = createContext<SettingsController | null>(null);

export function useSettings(): SettingsController {
  const controller = useContext(Context);
  if (!controller) throw new Error("SettingsProvider is missing");
  return controller;
}

const IDLE_CARD: CardState = { kind: "idle" };

function saveFailure(cause: unknown): Notice {
  if (cause instanceof ApiRequestError) {
    if (cause.code === "version_conflict") return { tone: "error", text: t.settings.saveErrors.stale };
    if (cause.code === "daemon_unavailable")
      return { tone: "error", text: t.settings.saveErrors.assistantDown };
    if (cause.code === "invalid_input") return { tone: "error", text: t.settings.saveErrors.refused };
  }
  return { tone: "error", text: t.settings.saveErrors.generic };
}

function cardFailure(cause: unknown): CardState {
  if (cause instanceof ApiRequestError) {
    if (cause.code === "gate_denied") {
      const left = cause.details.attemptsLeft;
      return { kind: "wrong", attemptsLeft: typeof left === "number" ? left : 0 };
    }
    if (cause.code === "rate_limited") {
      const retry = cause.details.retryAfterSec;
      return { kind: "paused", retryAfterSec: typeof retry === "number" ? retry : 0 };
    }
    if (cause.code === "confirmation_expired") return { kind: "expired" };
    if (cause.code === "daemon_unavailable") return { kind: "assistant-down" };
  }
  return { kind: "failed" };
}

export function SettingsProvider({ children }: { children: ReactNode }) {
  const api = useApi();
  const cache = useCache();
  const fetcher = useCallback(() => api.getSettings(), [api]);
  const { data: settings, error, loading } = useQuery(queryKeys.settings, fetcher);
  const [drafts, setDrafts] = useState<Drafts>({});
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [pending, setPending] = useState<PendingConfirmation | null>(null);
  const [card, setCard] = useState<CardState>(IDLE_CARD);
  const [confirming, setConfirming] = useState(false);

  const refresh = useCallback(() => {
    cache.refetch(queryKeys.settings);
    // What the screen applies at once (the notice time) follows the save, not the next visit.
    cache.refetch(queryKeys.panelSettings);
    cache.invalidate((id) => id === queryKeys.settingsHistory);
  }, [cache]);

  const setDraft = useCallback((key: string, draft: Draft | null) => {
    setDrafts((current) => {
      const next = { ...current };
      if (draft === null) delete next[key];
      else next[key] = draft;
      return next;
    });
    setNotice(null);
  }, []);

  const discard = useCallback(() => {
    setDrafts({});
    setNotice(null);
  }, []);

  const requests = useMemo(() => (settings ? requestsFor(settings, drafts) : null), [settings, drafts]);
  const blocked = settings ? hasProblem(settings, drafts) : false;

  const save = useCallback(async () => {
    if (!settings || !requests || requests.count === 0 || saving) return;
    setSaving(true);
    setNotice(null);
    try {
      if (requests.panel) await api.savePanelSettings(requests.panel);
      let held: PendingConfirmation | null = null;
      if (requests.assistant) held = (await api.saveAssistantSettings(requests.assistant)).pending;
      setDrafts({});
      setCard(IDLE_CARD);
      setPending(held);
      setNotice({ tone: "ok", text: held ? t.settings.savedHeld : t.settings.saved });
    } catch (cause) {
      setNotice(saveFailure(cause));
    } finally {
      setSaving(false);
      refresh();
    }
  }, [api, refresh, requests, saving, settings]);

  const confirm = useCallback(
    async (code: string) => {
      if (!pending || confirming) return;
      setConfirming(true);
      try {
        await api.confirmAssistantSettings({ confirmationId: pending.confirmationId, code });
        setPending(null);
        setCard(IDLE_CARD);
        setNotice({ tone: "ok", text: t.settings.card.applied });
      } catch (cause) {
        const next = cardFailure(cause);
        setCard(next);
        // An expired or exhausted request cannot be answered again: the card then only offers to close.
        if (next.kind === "expired") setNotice(null);
      } finally {
        setConfirming(false);
        refresh();
      }
    },
    [api, confirming, pending, refresh],
  );

  const giveUp = useCallback(async () => {
    const held = pending;
    setPending(null);
    setCard(IDLE_CARD);
    if (held) await api.cancelAssistantSettings(held.confirmationId).catch(() => undefined);
    refresh();
  }, [api, pending, refresh]);

  const closeCard = useCallback(() => {
    setPending(null);
    setCard(IDLE_CARD);
  }, []);

  const value: SettingsController = {
    settings,
    loading,
    error,
    reload: () => cache.refetch(queryKeys.settings),
    drafts,
    setDraft,
    discard,
    changeCount: requests?.count ?? 0,
    blocked,
    saving,
    save,
    notice,
    pending,
    card,
    confirming,
    confirm,
    giveUp,
    closeCard,
  };
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
