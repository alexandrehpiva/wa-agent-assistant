import { PUSH_LIMITS, PUSH_ROUTES } from "@wa-agent/contracts";

/**
 * Tells the panel server whether this window is in front of the owner (visible and focused), so no push is sent to a
 * screen he is looking at. It reports at once when that changes and again every `presenceRefreshMs` while it holds; the
 * server forgets a window that stops reporting after `presenceTtlMs`. Failures are ignored: a push that comes anyway
 * is the safe side. Returns what stops it.
 */
export function startPresenceReporter(
  fetchFn: typeof fetch = (input, init) => window.fetch(input, init),
): () => void {
  const clientId = `w${Math.random().toString(36).slice(2, 12)}${Date.now().toString(36)}`;
  const looking = (): boolean => document.visibilityState === "visible" && document.hasFocus();
  let last: boolean | null = null;
  let lastAt = 0;

  const report = (visible: boolean): void => {
    last = visible;
    lastAt = Date.now();
    try {
      fetchFn(PUSH_ROUTES.presence.path, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ clientId, visible }),
        // A window that is closing still gets to say it left.
        keepalive: true,
      }).catch(() => undefined);
    } catch {
      // No fetch here: nothing to tell.
    }
  };

  const onChange = (): void => {
    const now = looking();
    if (now !== last) report(now);
  };
  const timer = setInterval(() => {
    const now = looking();
    if (now && Date.now() - lastAt >= PUSH_LIMITS.presenceRefreshMs - 1000) report(true);
    else if (now !== last) report(now);
  }, PUSH_LIMITS.presenceRefreshMs / 5);

  const events = ["focus", "blur", "pagehide"] as const;
  for (const name of events) window.addEventListener(name, onChange);
  document.addEventListener("visibilitychange", onChange);
  onChange();

  return () => {
    clearInterval(timer);
    for (const name of events) window.removeEventListener(name, onChange);
    document.removeEventListener("visibilitychange", onChange);
    if (last === true) report(false);
  };
}
