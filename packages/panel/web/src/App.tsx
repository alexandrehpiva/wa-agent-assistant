import { type ReactNode, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { createApiClient } from "./api/client.js";
import { createChangeFeed } from "./data/change-feed.js";
import { createChatBus } from "./data/chat-bus.js";
import { ServicesProvider } from "./data/context.js";
import { type EventSourceFactory, useLiveUpdates } from "./data/live.js";
import { createQueryCache } from "./data/query-cache.js";
import { createToastStore } from "./data/toasts.js";
import { ChatProvider, useChatSheet } from "./features/chat/ChatProvider.js";
import { OrganizeToasts } from "./features/groups/OrganizeToasts.js";
import { NotificationWatcher } from "./features/notifications/NotificationWatcher.js";
import { NotificationsProvider } from "./features/notifications/notifications-context.js";
import { PushLinks } from "./features/notifications/PushLinks.js";
import { UrgentRequests } from "./features/notifications/UrgentRequests.js";
import { ProposalNotices } from "./features/proposals/ProposalNotices.js";
import { SettingsArea } from "./features/settings/SettingsArea.js";
import { StatusBar } from "./features/status/StatusBar.js";
import { SubjectList } from "./features/subjects/SubjectList.js";
import { Workspace } from "./features/Workspace.js";
import { t } from "./i18n/pt-BR.js";
import { type Route, useRoute } from "./routes.js";
import { ResizeHandle, restoreWidths } from "./ui/ResizeHandle.js";

export interface AppProps {
  fetchFn?: typeof fetch;
  createEventSource?: EventSourceFactory;
  /** Opens the request of an upload; a test hands in a fake so no byte leaves the page. */
  createXhr?: () => XMLHttpRequest;
  /** Mounted beside the shell, inside every provider: lets a test reach the hooks a screen would use. */
  beside?: ReactNode;
}

const CLOCK_TICK_MS = 30_000;

const browserFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);
const browserEventSource: EventSourceFactory = (url) => new EventSource(url);

function SessionExpired() {
  return (
    <main className="expired">
      <h1>{t.sessionExpired.title}</h1>
      <p>{t.sessionExpired.body}</p>
      <code>{t.sessionExpired.command}</code>
    </main>
  );
}

function shellView(route: Route): "list" | "detail" {
  if (route.kind === "settings") return route.section === null ? "list" : "detail";
  return route.kind === "home" ? "list" : "detail";
}

function Shell() {
  useLayoutEffect(restoreWidths, []);
  const route = useRoute();
  const chat = useChatSheet();
  return (
    // A phone's open sheet covers the screen, so what is behind it is out of reach; a wide screen makes room for it.
    <div
      className="shell"
      data-view={shellView(route)}
      data-chat={chat.docked ? "docked" : undefined}
      inert={chat.modal}
    >
      <div className="top-stack">
        <StatusBar />
        <UrgentRequests />
      </div>
      {route.kind === "settings" ? (
        <SettingsArea route={route} />
      ) : (
        <>
          <aside className="sidebar">
            <SubjectList route={route} />
          </aside>
          <ResizeHandle edge="sidebar" />
          <main className="workspace">
            <Workspace route={route} />
          </main>
        </>
      )}
      <OrganizeToasts />
      <ProposalNotices />
    </div>
  );
}

export function App({
  fetchFn = browserFetch,
  createEventSource = browserEventSource,
  createXhr,
  beside,
}: AppProps) {
  const [expired, setExpired] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const api = useMemo(
    () => createApiClient(fetchFn, () => setExpired(true), createXhr),
    [fetchFn, createXhr],
  );
  const cache = useMemo(() => createQueryCache(), []);
  const feed = useMemo(() => createChangeFeed(), []);
  const toasts = useMemo(() => createToastStore(), []);
  const chatBus = useMemo(() => createChatBus(), []);
  const live = useLiveUpdates(cache, createEventSource, feed.publish, chatBus);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, []);

  if (expired) return <SessionExpired />;
  return (
    <ServicesProvider value={{ api, cache, live, now, feed, toasts, chatBus }}>
      <NotificationsProvider>
        <ChatProvider>
          <Shell />
          <NotificationWatcher />
          <PushLinks />
          {beside}
        </ChatProvider>
      </NotificationsProvider>
    </ServicesProvider>
  );
}
