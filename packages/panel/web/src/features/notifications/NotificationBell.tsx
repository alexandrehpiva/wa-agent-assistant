import { type CSSProperties, useEffect, useId, useRef, useState } from "react";
import { t } from "../../i18n/pt-BR.js";
import { formatClock } from "../../i18n/time.js";
import { TimeStamp } from "../../ui/TimeStamp.js";
import { useChatSheet } from "../chat/ChatProvider.js";
import { type AppNotification, isWaiting } from "./notification-model.js";
import {
  useNotificationList,
  useNotificationServices,
  useNotificationSettings,
} from "./notifications-context.js";
import { openNotification } from "./open-notification.js";
import type { PushState } from "./push-controller.js";

function BellIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M6 16V11a6 6 0 1 1 12 0v5l1.6 2H4.4L6 16Zm4 4a2 2 0 0 0 4 0"
      />
    </svg>
  );
}

const PUSH_NOTES: Record<PushState | "checking", string> = {
  checking: t.notifications.pushStates.checking,
  off: t.notifications.pushStates.off,
  on: t.notifications.pushStates.on,
  denied: t.notifications.pushStates.denied,
  unsupported: t.notifications.pushStates.unsupported,
  insecure: t.notifications.pushStates.insecure,
  "install-ios": t.notifications.pushStates.installIos,
  "push-service": t.notifications.pushStates.pushService,
  error: t.notifications.pushStates.error,
};

/** The switch for notifications with the panel closed: off until the owner turns it on, from his own click. */
function PushSwitch() {
  const { push } = useNotificationServices();
  const id = useId();
  const [state, setState] = useState<PushState | "checking">("checking");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let current = true;
    void push.state().then((next) => {
      if (current) setState(next);
    });
    return () => {
      current = false;
    };
  }, [push]);

  const toggle = async (on: boolean) => {
    setBusy(true);
    // The permission question must start in this click, so the call is made before anything else is awaited.
    const next = await (on ? push.enable() : push.disable());
    setState(next);
    setBusy(false);
  };

  const unavailable = state === "unsupported" || state === "insecure" || state === "install-ios";
  return (
    <>
      <label className="bell-check" htmlFor={id}>
        <input
          id={id}
          type="checkbox"
          checked={state === "on"}
          disabled={busy || state === "checking" || unavailable || state === "denied"}
          aria-describedby={`${id}-note`}
          onChange={(event) => void toggle(event.target.checked)}
        />
        {t.notifications.push}
      </label>
      <p className="bell-note" id={`${id}-note`} role="status" data-state={state}>
        {PUSH_NOTES[state]}
      </p>
    </>
  );
}

function SettingsGroup() {
  const { settings, alerter } = useNotificationServices();
  const choices = useNotificationSettings();
  const [denied, setDenied] = useState(false);
  const ids = { sound: useId(), vibration: useId(), browser: useId() };

  const toggleBrowser = async (on: boolean) => {
    setDenied(false);
    if (!on) {
      settings.set({ ...settings.get(), browser: false });
      return;
    }
    // The permission is asked only here, from the owner's own click.
    const granted = await alerter.requestBrowserPermission();
    setDenied(!granted);
    settings.set({ ...settings.get(), browser: granted });
  };

  return (
    <fieldset className="bell-settings">
      <legend>{t.notifications.settingsHeading}</legend>
      <label className="bell-check" htmlFor={ids.sound}>
        <input
          id={ids.sound}
          type="checkbox"
          checked={choices.sound}
          onChange={(event) => settings.set({ ...settings.get(), sound: event.target.checked })}
        />
        {t.notifications.sound}
      </label>
      <label className="bell-check" htmlFor={ids.vibration}>
        <input
          id={ids.vibration}
          type="checkbox"
          checked={choices.vibration}
          onChange={(event) => settings.set({ ...settings.get(), vibration: event.target.checked })}
        />
        {t.notifications.vibration}
      </label>
      {alerter.browserSupported() ? (
        <label className="bell-check" htmlFor={ids.browser}>
          <input
            id={ids.browser}
            type="checkbox"
            checked={choices.browser}
            onChange={(event) => void toggleBrowser(event.target.checked)}
          />
          {t.notifications.browser}
        </label>
      ) : null}
      {denied ? (
        <p className="bell-note" role="status">
          {t.notifications.browserDenied}
        </p>
      ) : null}
      <PushSwitch />
    </fieldset>
  );
}

function Row({ item, onOpen }: { item: AppNotification; onOpen: (item: AppNotification) => void }) {
  const now = Date.now();
  const deadline = item.urgent?.expiresAt;
  return (
    <li
      className="bell-row"
      data-unread={item.read ? undefined : "true"}
      data-waiting={isWaiting(item, now) ? "true" : undefined}
    >
      <button
        type="button"
        className="bell-item"
        onClick={() => onOpen(item)}
        aria-label={`${t.notifications.open(item.title)}. ${item.body}`}
      >
        <span className="bell-item-title">
          {item.read ? null : <span className="bell-dot" aria-hidden="true" />}
          {item.title}
        </span>
        <span className="bell-item-body">{item.body}</span>
        {deadline !== undefined && isWaiting(item, now) ? (
          <span className="bell-item-deadline">
            {t.notifications.detail.answerUntil(formatClock(deadline))}
          </span>
        ) : null}
        <span className="bell-item-time">
          <TimeStamp at={item.at} />
        </span>
      </button>
    </li>
  );
}

/**
 * The bell of the top bar: the count of what was not read yet and, on click, the list of notifications (title,
 * description and time; unread ones stand out). A click on one goes to what it is about and marks it read.
 */
export function NotificationBell() {
  const { store } = useNotificationServices();
  const { items, unread } = useNotificationList();
  const chat = useChatSheet();
  const [open, setOpen] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  /** Where the list starts on a phone: just under the bell, whatever height the top bar has taken. */
  const [top, setTop] = useState<number | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const announced = useRef(unread);
  const [announcement, setAnnouncement] = useState("");

  useEffect(() => {
    if (unread > announced.current) {
      const newest = items.find((item) => !item.read);
      if (newest) setAnnouncement(t.notifications.arrived(newest.title));
    }
    announced.current = unread;
  }, [unread, items]);

  const close = (returnFocus: boolean) => {
    setOpen(false);
    setShowSettings(false);
    if (returnFocus) button.current?.focus();
  };
  const closeRef = useRef(close);
  closeRef.current = close;

  useEffect(() => {
    if (!open) return;
    panel.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      closeRef.current(true);
    };
    const onPointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) closeRef.current(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [open]);

  const onOpen = (item: AppNotification) => {
    close(false);
    openNotification(item, store, chat);
  };

  return (
    <div className="bell" ref={root}>
      <button
        type="button"
        ref={button}
        className="bell-button"
        aria-label={unread > 0 ? t.notifications.bellUnread(unread) : t.notifications.bell}
        title={t.notifications.bell}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => {
          if (open) close(false);
          else {
            setTop(Math.round((button.current?.getBoundingClientRect().bottom ?? 48) + 8));
            setOpen(true);
          }
        }}
      >
        <BellIcon />
        {unread > 0 ? (
          <span className="bell-badge" aria-hidden="true">
            {unread > 99 ? "99+" : unread}
          </span>
        ) : null}
      </button>
      <span className="sr-only" role="status">
        {announcement}
      </span>
      {open ? (
        <div
          id={panelId}
          ref={panel}
          className="bell-panel"
          role="dialog"
          aria-label={t.notifications.panelLabel}
          tabIndex={-1}
          style={top === null ? undefined : ({ "--bell-top": `${top}px` } as CSSProperties)}
        >
          <header className="bell-head">
            <h2>{t.notifications.heading}</h2>
            <button
              type="button"
              className="btn btn-quiet"
              disabled={unread === 0}
              onClick={() => store.markAllRead()}
            >
              {t.notifications.markAllRead}
            </button>
            <button
              type="button"
              className="btn btn-quiet bell-close"
              aria-label={t.notifications.close}
              onClick={() => close(true)}
            >
              <span aria-hidden="true">×</span>
            </button>
          </header>
          {items.length === 0 ? (
            <p className="bell-empty">{t.notifications.empty}</p>
          ) : (
            <ul className="bell-list">
              {items.map((item) => (
                <Row key={item.id} item={item} onOpen={onOpen} />
              ))}
            </ul>
          )}
          <footer className="bell-foot">
            <button
              type="button"
              className="btn btn-quiet"
              aria-expanded={showSettings}
              onClick={() => setShowSettings((shown) => !shown)}
            >
              {t.notifications.settingsToggle}
            </button>
            {showSettings ? <SettingsGroup /> : null}
          </footer>
        </div>
      ) : null}
    </div>
  );
}
