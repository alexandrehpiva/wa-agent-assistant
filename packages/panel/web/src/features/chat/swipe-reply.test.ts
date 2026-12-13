import { describe, expect, it } from "vitest";
import { createSwipeRecognizer, offsetFor, progressFor, SWIPE } from "./swipe-reply.js";

const START_X = 100;
const START_Y = 300;

function begin() {
  const recognizer = createSwipeRecognizer();
  recognizer.start(START_X, START_Y);
  return recognizer;
}

describe("the drag-to-reply recognizer (AC-C-44, AC-C-45)", () => {
  it("Given a drag of 60 px to the right, Then it replies and vibrates exactly once", () => {
    const recognizer = begin();
    const vibrations: boolean[] = [];
    for (const dx of [4, 12, 30, 50, 60, 58, 62, 60]) {
      vibrations.push(recognizer.move(START_X + dx, START_Y + 1).vibrate);
    }
    expect(vibrations.filter(Boolean)).toHaveLength(1);
    expect(recognizer.end()).toEqual({ replied: true });
  });

  it("Given the finger crosses the threshold, goes back and crosses again, Then the vibration is still single", () => {
    const recognizer = begin();
    const first = recognizer.move(START_X + 60, START_Y);
    recognizer.move(START_X + 20, START_Y);
    const again = recognizer.move(START_X + 70, START_Y);
    expect(first.vibrate).toBe(true);
    expect(again.vibrate).toBe(false);
  });

  it("Given a drag more vertical than horizontal in the first 10 px, Then the list scrolls and nothing is quoted", () => {
    const recognizer = begin();
    expect(recognizer.move(START_X + 3, START_Y + 11).phase).toBe("rejected");
    // Even if the finger then runs far to the right, this touch is not the gesture's.
    expect(recognizer.move(START_X + 200, START_Y + 11).phase).toBe("rejected");
    expect(recognizer.end()).toEqual({ replied: false });
  });

  it("Given a drag to the left, Then it is rejected", () => {
    const recognizer = begin();
    expect(recognizer.move(START_X - 12, START_Y).phase).toBe("rejected");
  });

  it("Given a touch that starts within 24 px of the left edge, Then the gesture never begins", () => {
    const recognizer = createSwipeRecognizer();
    expect(recognizer.start(SWIPE.EDGE_ZONE_PX, START_Y).phase).toBe("rejected");
    expect(recognizer.move(SWIPE.EDGE_ZONE_PX + 80, START_Y).phase).toBe("rejected");
    expect(recognizer.end()).toEqual({ replied: false });
    const justInside = createSwipeRecognizer();
    expect(justInside.start(SWIPE.EDGE_ZONE_PX + 1, START_Y).phase).toBe("undecided");
  });

  it("Given a drag released before 56 px, Then there is no reply", () => {
    const recognizer = begin();
    recognizer.move(START_X + 30, START_Y);
    recognizer.move(START_X + 55, START_Y);
    expect(recognizer.end()).toEqual({ replied: false });
  });

  it("Given a drag released at exactly 56 px, Then it replies", () => {
    const recognizer = begin();
    recognizer.move(START_X + 56, START_Y);
    expect(recognizer.end()).toEqual({ replied: true });
  });

  it("Given the first 10 px are not yet covered, Then the direction is not decided and the bubble stays", () => {
    const recognizer = begin();
    const early = recognizer.move(START_X + 6, START_Y + 6);
    expect(early.phase).toBe("undecided");
    expect(early.offset).toBe(0);
  });

  it("Given a drag in a straight line, Then the bubble stays until 40 px, follows at half speed after and stops at 72 px", () => {
    expect(offsetFor(0)).toBe(0);
    expect(offsetFor(40)).toBe(0);
    expect(offsetFor(60)).toBe(10);
    expect(offsetFor(100)).toBe(30);
    expect(offsetFor(184)).toBe(72);
    expect(offsetFor(500)).toBe(72);
  });

  it("Given the travel, Then the icon is hidden at the start, gradual in between and full at 56 px", () => {
    expect(progressFor(0)).toBe(0);
    expect(progressFor(10)).toBe(0);
    expect(progressFor(33)).toBeCloseTo(0.5, 5);
    expect(progressFor(56)).toBe(1);
    expect(progressFor(300)).toBe(1);
    const recognizer = begin();
    expect(recognizer.move(START_X + 56, START_Y).progress).toBe(1);
  });

  it("Given a finger that stays down without moving, Then it is still a candidate for the long press", () => {
    const recognizer = begin();
    recognizer.move(START_X + 2, START_Y + 2);
    expect(recognizer.stillForLongPress).toBe(true);
    recognizer.move(START_X + 14, START_Y);
    expect(recognizer.stillForLongPress).toBe(false);
  });

  it("Given a cancelled touch, Then nothing is replied", () => {
    const recognizer = begin();
    recognizer.move(START_X + 80, START_Y);
    recognizer.cancel();
    expect(recognizer.end()).toEqual({ replied: false });
  });
});
