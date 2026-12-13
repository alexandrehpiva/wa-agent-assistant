import { useNow } from "../data/context.js";
import { formatDateTime, formatRelative } from "../i18n/time.js";

/** Relative time as text, with the exact date and time as a tooltip. */
export function TimeStamp({ at, prefix }: { at: number; prefix?: (relative: string) => string }) {
  const now = useNow();
  const relative = formatRelative(at, now);
  return (
    <time dateTime={new Date(at).toISOString()} title={formatDateTime(at)}>
      {prefix ? prefix(relative) : relative}
    </time>
  );
}
