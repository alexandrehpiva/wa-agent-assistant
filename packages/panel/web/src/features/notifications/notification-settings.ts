/** How the panel calls attention to a new notification. Sound and vibration are on until the owner turns them off. */
export interface NotificationSettings {
  sound: boolean;
  vibration: boolean;
  /** The browser's own notification (only after the owner allowed it, from this setting). Off by default. */
  browser: boolean;
}

const KEY = "wa-panel-notification-settings";
export const DEFAULT_SETTINGS: NotificationSettings = { sound: true, vibration: true, browser: false };

export function readSettings(): NotificationSettings {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (raw === null) return DEFAULT_SETTINGS;
    const value = JSON.parse(raw) as Partial<Record<keyof NotificationSettings, unknown>>;
    return {
      sound: typeof value.sound === "boolean" ? value.sound : DEFAULT_SETTINGS.sound,
      vibration: typeof value.vibration === "boolean" ? value.vibration : DEFAULT_SETTINGS.vibration,
      browser: value.browser === true,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export interface SettingsStore {
  get(): NotificationSettings;
  set(next: NotificationSettings): void;
  subscribe(listener: () => void): () => void;
}

/** The choices live in local storage; another tab's change is followed through the `storage` event. */
export function createSettingsStore(): SettingsStore {
  const listeners = new Set<() => void>();
  let current = readSettings();
  const emit = () => {
    for (const listener of listeners) listener();
  };
  window.addEventListener("storage", (event) => {
    if (event.key !== KEY) return;
    current = readSettings();
    emit();
  });
  return {
    get: () => current,
    set(next) {
      current = next;
      try {
        window.localStorage.setItem(KEY, JSON.stringify(next));
      } catch {
        // Blocked storage: the choice holds until the page is closed.
      }
      emit();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
