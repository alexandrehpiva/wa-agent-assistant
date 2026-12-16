import { useState } from "react";

/**
 * Which option of a list the keyboard is on. Arrow keys, Home and End move it and wrap around; the owner of the list
 * decides what Enter and Escape do. `handle` returns true when it used the key, so the caller can stop the event.
 */
export function useActiveOption(count: number) {
  const [index, setIndex] = useState(0);
  const active = count === 0 ? -1 : Math.min(index, count - 1);

  function handle(key: string): boolean {
    if (count === 0) return false;
    if (key === "ArrowDown") setIndex((active + 1) % count);
    else if (key === "ArrowUp") setIndex((active - 1 + count) % count);
    else if (key === "Home") setIndex(0);
    else if (key === "End") setIndex(count - 1);
    else return false;
    return true;
  }

  return { active, setActive: setIndex, reset: () => setIndex(0), handle };
}
