import { useEffect, useMemo, useState } from "react";
import { createApiClient } from "./api/client.js";
import { createChangeFeed } from "./data/change-feed.js";
import { ServicesProvider } from "./data/context.js";
import { type EventSourceFactory, useLiveUpdates } from "./data/live.js";
import { createQueryCache } from "./data/query-cache.js";
import { createToastStore } from "./data/toasts.js";
import { OrganizeToasts } from "./features/groups/OrganizeToasts.js";
import { ProposalNotices } from "./features/proposals/ProposalNotices.js";
import { SettingsArea } from "./features/settings/SettingsArea.js";
import { StatusBar } from "./features/status/StatusBar.js";
import { SubjectList } from "./features/subjects/SubjectList.js";
import { Workspace } from "./features/Workspace.js";
import { t } from "./i18n/pt-BR.js";
import { type Route, useRoute } from "./routes.js";

export interface AppProps {
  fetchFn?: typeof fetch;
  createEventSource?: EventSourceFactory;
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
  const route = useRoute();
  return (
    <div className="shell" data-view={shellView(route)}>
      <StatusBar />
      {route.kind === "settings" ? (
        <SettingsArea route={route} />
      ) : (
        <>
          <aside className="sidebar">
            <SubjectList route={route} />
          </aside>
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

export function App({ fetchFn = browserFetch, createEventSource = browserEventSource }: AppProps) {
  const [expired, setExpired] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const api = useMemo(() => createApiClient(fetchFn, () => setExpired(true)), [fetchFn]);
  const cache = useMemo(() => createQueryCache(), []);
  const feed = useMemo(() => createChangeFeed(), []);
  const toasts = useMemo(() => createToastStore(), []);
  const live = useLiveUpdates(cache, createEventSource, feed.publish);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, []);

  if (expired) return <SessionExpired />;
  return (
    <ServicesProvider value={{ api, cache, live, now, feed, toasts }}>
      <Shell />
    </ServicesProvider>
  );
}
