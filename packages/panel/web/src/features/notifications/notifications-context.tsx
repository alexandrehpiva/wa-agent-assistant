import { createContext, type ReactNode, useContext, useMemo, useSyncExternalStore } from "react";
import { type Alerter, createAlerter } from "./alerts.js";
import type { NotificationState } from "./notification-model.js";
import {
  createSettingsStore,
  type NotificationSettings,
  type SettingsStore,
} from "./notification-settings.js";
import { createNotificationStore, type NotificationStore } from "./notification-store.js";
import { createPushController, type PushController } from "./push-controller.js";

interface Notifications {
  store: NotificationStore;
  settings: SettingsStore;
  alerter: Alerter;
  push: PushController;
}

const NotificationsContext = createContext<Notifications | null>(null);

/** Holds the list, the choices, the alerter and the Web Push controller of the bell for the whole panel. */
export function NotificationsProvider({ children, push }: { children: ReactNode; push?: PushController }) {
  const value = useMemo<Notifications>(
    () => ({
      store: createNotificationStore(),
      settings: createSettingsStore(),
      alerter: createAlerter(),
      push: push ?? createPushController(),
    }),
    [push],
  );
  return <NotificationsContext.Provider value={value}>{children}</NotificationsContext.Provider>;
}

export function useNotificationServices(): Notifications {
  const value = useContext(NotificationsContext);
  if (!value) throw new Error("NotificationsProvider is missing");
  return value;
}

export function useNotificationList(): NotificationState {
  const { store } = useNotificationServices();
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

export function useNotificationSettings(): NotificationSettings {
  const { settings } = useNotificationServices();
  return useSyncExternalStore(settings.subscribe, settings.get);
}
