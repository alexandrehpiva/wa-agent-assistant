/**
 * The drag-to-reply gesture of a message, as a pure recognizer with no DOM: it takes the points of one touch and says
 * what the bubble and the reply icon should do. The numbers are the ones of the specification (section 3.4).
 *
 * - The first `DIRECTION_LOCK_PX` of travel decide the direction. A movement more vertical than horizontal, or toward
 *   the left, ends the gesture there, so the list keeps scrolling; a touch that starts within `EDGE_ZONE_PX` of the
 *   left edge never begins one (the system's back gesture lives there).
 * - From `FOLLOW_START_PX` of finger travel the bubble follows at half the finger's speed, up to `MAX_OFFSET_PX`.
 * - The reply icon fades in with the travel and is full at `COMMIT_PX`; crossing it vibrates once for the whole touch.
 * - Released at or past `COMMIT_PX` the reply is made; released before, the bubble goes back.
 */

export const SWIPE = {
  DIRECTION_LOCK_PX: 10,
  FOLLOW_START_PX: 40,
  FOLLOW_RATIO: 0.5,
  MAX_OFFSET_PX: 72,
  COMMIT_PX: 56,
  EDGE_ZONE_PX: 24,
  /** How long the bubble takes to go back when the drag is let go before the threshold. */
  RETURN_MS: 150,
  /** How long a finger must stay down, nearly still, to open the options. */
  LONG_PRESS_MS: 500,
} as const;

export type SwipePhase =
  /** Down, not moved enough to tell the direction. */
  | "undecided"
  /** Horizontal and to the right: the bubble follows. */
  | "dragging"
  /** Vertical, to the left, or from the edge: not this gesture's. */
  | "rejected"
  | "done";

export interface SwipeView {
  phase: SwipePhase;
  /** How far the finger went to the right (never negative). */
  travel: number;
  /** How far the bubble is drawn from its place. */
  offset: number;
  /** 0 to 1: how visible the reply icon is. */
  progress: number;
  /** True on the one move that crosses the threshold for the first time. */
  vibrate: boolean;
}

export type SwipeEnd = { replied: boolean };

export interface SwipeRecognizer {
  start(x: number, y: number): SwipeView;
  move(x: number, y: number): SwipeView;
  /** Lets go: whether the reply happens. */
  end(): SwipeEnd;
  cancel(): void;
  readonly phase: SwipePhase;
  /** Whether the finger is still, so far, a candidate for a long press. */
  readonly stillForLongPress: boolean;
}

const REJECTED: SwipeView = { phase: "rejected", travel: 0, offset: 0, progress: 0, vibrate: false };

/** The bubble's offset for a finger travel: still until `FOLLOW_START_PX`, then half the finger's speed, capped. */
export function offsetFor(travel: number): number {
  if (travel <= SWIPE.FOLLOW_START_PX) return 0;
  return Math.min(SWIPE.MAX_OFFSET_PX, (travel - SWIPE.FOLLOW_START_PX) * SWIPE.FOLLOW_RATIO);
}

/** How visible the reply icon is: nothing at the start of the drag, full at the threshold. */
export function progressFor(travel: number): number {
  const span = SWIPE.COMMIT_PX - SWIPE.DIRECTION_LOCK_PX;
  return Math.min(1, Math.max(0, (travel - SWIPE.DIRECTION_LOCK_PX) / span));
}

export function createSwipeRecognizer(): SwipeRecognizer {
  let phase: SwipePhase = "done";
  let originX = 0;
  let originY = 0;
  let travel = 0;
  let vibrated = false;
  let moved = false;

  const view = (vibrate: boolean): SwipeView => ({
    phase,
    travel,
    offset: phase === "dragging" ? offsetFor(travel) : 0,
    progress: phase === "dragging" ? progressFor(travel) : 0,
    vibrate,
  });

  return {
    get phase() {
      return phase;
    },
    get stillForLongPress() {
      return phase === "undecided" && !moved;
    },
    start(x, y) {
      originX = x;
      originY = y;
      travel = 0;
      vibrated = false;
      moved = false;
      phase = x <= SWIPE.EDGE_ZONE_PX ? "rejected" : "undecided";
      return phase === "rejected" ? REJECTED : view(false);
    },
    move(x, y) {
      if (phase === "rejected" || phase === "done") return phase === "rejected" ? REJECTED : view(false);
      const dx = x - originX;
      const dy = y - originY;
      if (phase === "undecided") {
        if (Math.hypot(dx, dy) < SWIPE.DIRECTION_LOCK_PX) return view(false);
        moved = true;
        // More vertical than horizontal, or leftward: the list scrolls and the gesture never starts.
        if (Math.abs(dy) > Math.abs(dx) || dx < 0) {
          phase = "rejected";
          return REJECTED;
        }
        phase = "dragging";
      }
      travel = Math.max(0, dx);
      const crossed = !vibrated && travel >= SWIPE.COMMIT_PX;
      if (crossed) vibrated = true;
      return view(crossed);
    },
    end() {
      const replied = phase === "dragging" && travel >= SWIPE.COMMIT_PX;
      phase = "done";
      return { replied };
    },
    cancel() {
      phase = "done";
    },
  };
}
