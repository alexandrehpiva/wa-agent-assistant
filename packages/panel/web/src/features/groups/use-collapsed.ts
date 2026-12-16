import { useCallback, useEffect, useState } from "react";

const STORAGE_KEY = "panel.collapsedFolders";

function read(): ReadonlySet<string> {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    const parsed: unknown = raw === null ? [] : JSON.parse(raw);
    return new Set(
      Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [],
    );
  } catch {
    return new Set();
  }
}

function write(keys: ReadonlySet<string>): void {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify([...keys]));
  } catch {
    // Storage may be blocked; the folders then stay as they are until the page reloads.
  }
}

/** Which folders are collapsed. It lives in the tab (session storage), so reloading keeps it and a new tab starts open. */
export function useCollapsedFolders() {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(read);
  useEffect(() => write(collapsed), [collapsed]);
  const toggle = useCallback((key: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);
  return { isCollapsed: (key: string) => collapsed.has(key), toggle };
}
