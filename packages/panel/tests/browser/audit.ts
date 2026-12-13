/** Page sweeps for the phone checks: touch target size, horizontal overflow, windows that must fit, motion. */
import type { Page } from "playwright-core";

export const MIN_TARGET_PX = 44;

export interface SmallTarget {
  selector: string;
  width: number;
  height: number;
}

export interface Overflow {
  documentWidth: number;
  viewportWidth: number;
  /** Elements that stick out of the viewport and are not inside a horizontal scroller. */
  offenders: string[];
}

export interface FitProblem {
  what: string;
  detail: string;
}

export interface MotionFinding {
  selector: string;
  animationName: string;
  animationDuration: string;
  transitionDuration: string;
}

/**
 * Every visible interactive element smaller than 44 x 44 CSS pixels. A checkbox or radio that sits inside a label (or
 * has one with `for`) counts with the area of its label, because a tap on the label toggles it.
 */
export function smallTargets(page: Page): Promise<{ small: SmallTarget[]; measured: number }> {
  return page.evaluate((min) => {
    const INTERACTIVE = [
      "a[href]",
      "button",
      "input:not([type=hidden])",
      "select",
      "textarea",
      "summary",
      "[role=button]",
      "[role=menuitem]",
      "[role=option]",
      "[role=tab]",
      "[role=checkbox]",
      "[role=switch]",
      "[role=link]",
      '[tabindex]:not([tabindex="-1"])',
    ].join(",");

    function describe(element: Element): string {
      const parts = [element.tagName.toLowerCase()];
      if (element.id) parts.push(`#${element.id}`);
      for (const name of Array.from(element.classList).slice(0, 3)) parts.push(`.${name}`);
      const label =
        element.getAttribute("aria-label") ?? (element.textContent ?? "").trim().replace(/\s+/g, " ");
      return `${parts.join("")}${label ? ` "${label.slice(0, 40)}"` : ""}`;
    }

    function hidden(element: Element): boolean {
      for (let node: Element | null = element; node; node = node.parentElement) {
        if (node.getAttribute("aria-hidden") === "true") return true;
        const style = getComputedStyle(node);
        if (style.display === "none" || style.visibility === "hidden") return true;
      }
      return false;
    }

    function area(element: Element): DOMRect {
      const own = element.getBoundingClientRect();
      if (
        !(element instanceof HTMLInputElement) ||
        (element.type !== "checkbox" && element.type !== "radio")
      ) {
        return own;
      }
      const label =
        element.closest("label") ??
        (element.id ? document.querySelector(`label[for="${element.id}"]`) : null);
      if (!label) return own;
      const box = label.getBoundingClientRect();
      return box.width * box.height > own.width * own.height ? box : own;
    }

    // WCAG 2.5.8 leaves out a link that sits inside a sentence: its size is the size of the words around it.
    function inSentence(element: Element): boolean {
      if (element.tagName !== "A" || element.parentElement === null) return false;
      const around = (element.parentElement.textContent ?? "").trim().length;
      return around > (element.textContent ?? "").trim().length;
    }

    const found: { selector: string; width: number; height: number }[] = [];
    let measured = 0;
    for (const element of Array.from(document.querySelectorAll(INTERACTIVE))) {
      if (hidden(element)) continue;
      if ((element as HTMLButtonElement).disabled === true) continue;
      if (inSentence(element)) continue;
      const box = area(element);
      if (box.width === 0 || box.height === 0) continue;
      measured += 1;
      if (box.width < min - 0.01 || box.height < min - 0.01) {
        found.push({
          selector: describe(element),
          width: Math.round(box.width * 10) / 10,
          height: Math.round(box.height * 10) / 10,
        });
      }
    }
    return { small: found, measured };
  }, MIN_TARGET_PX);
}

/** The page body must not scroll sideways, and nothing visible may stick out of the viewport on its own. */
export function horizontalOverflow(page: Page): Promise<Overflow> {
  return page.evaluate(() => {
    const viewport = window.innerWidth;
    const offenders: string[] = [];
    function scrollsSideways(element: Element): boolean {
      for (let node = element.parentElement; node; node = node.parentElement) {
        const x = getComputedStyle(node).overflowX;
        if (x === "auto" || x === "scroll" || x === "hidden" || x === "clip") return true;
      }
      return false;
    }
    for (const element of Array.from(document.body.querySelectorAll("*"))) {
      const style = getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden" || style.position === "fixed") continue;
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) continue;
      if (box.right > viewport + 1 && !scrollsSideways(element)) {
        const label =
          element.className && typeof element.className === "string"
            ? `.${element.className.split(" ")[0]}`
            : "";
        offenders.push(`${element.tagName.toLowerCase()}${label} right=${Math.round(box.right)}`);
      }
    }
    return {
      documentWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
      viewportWidth: viewport,
      offenders: offenders.slice(0, 8),
    };
  });
}

/**
 * Open windows and menus: inside the visible area, and when the content is taller than the window, the window scrolls
 * (its last control can be brought into view and is reachable).
 */
export function windowsFit(page: Page): Promise<FitProblem[]> {
  return page.evaluate(() => {
    const problems: { what: string; detail: string }[] = [];
    const width = window.visualViewport?.width ?? window.innerWidth;
    const height = window.visualViewport?.height ?? window.innerHeight;
    for (const element of Array.from(
      document.querySelectorAll(".dialog, .menu, .auth-card, .toast, .pending-pop"),
    )) {
      const style = getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden") continue;
      const box = element.getBoundingClientRect();
      const name = `${element.className.toString().split(" ")[0]} "${(element.getAttribute("aria-label") ?? element.querySelector("h2,h3")?.textContent ?? "").slice(0, 40)}"`;
      if (box.left < -0.5 || box.right > width + 0.5) {
        problems.push({
          what: name,
          detail: `outside horizontally: ${Math.round(box.left)}..${Math.round(box.right)} of ${Math.round(width)}`,
        });
      }
      const scrolls = ["auto", "scroll"].includes(style.overflowY);
      if (box.top < -0.5 || box.bottom > height + 0.5) {
        problems.push({
          what: name,
          detail: `outside vertically: ${Math.round(box.top)}..${Math.round(box.bottom)} of ${Math.round(height)}`,
        });
      }
      if (
        element.scrollHeight > element.clientHeight + 1 &&
        !scrolls &&
        !element.classList.contains("toast")
      ) {
        problems.push({
          what: name,
          detail: `content ${element.scrollHeight}px in ${element.clientHeight}px and the window does not scroll`,
        });
      }
    }
    return problems;
  });
}

/** Elements with a running or declared animation or transition longer than a millisecond. */
export function motionFindings(page: Page): Promise<MotionFinding[]> {
  return page.evaluate(() => {
    const seconds = (list: string) =>
      Math.max(
        ...list.split(",").map((part) => Number.parseFloat(part) * (part.trim().endsWith("ms") ? 0.001 : 1)),
      );
    const found: {
      selector: string;
      animationName: string;
      animationDuration: string;
      transitionDuration: string;
    }[] = [];
    for (const element of Array.from(document.querySelectorAll("*"))) {
      const style = getComputedStyle(element);
      const animates = style.animationName !== "none" && seconds(style.animationDuration) > 0.001;
      const transitions = seconds(style.transitionDuration) > 0.001;
      if (animates || transitions) {
        const label =
          typeof element.className === "string" && element.className
            ? `.${element.className.split(" ")[0]}`
            : "";
        found.push({
          selector: `${element.tagName.toLowerCase()}${label}`,
          animationName: style.animationName,
          animationDuration: style.animationDuration,
          transitionDuration: style.transitionDuration,
        });
      }
    }
    return found;
  });
}

/** Number of animations the browser reports as running right now (CSS animations and transitions). */
export function runningAnimations(page: Page): Promise<number> {
  return page.evaluate(
    () => document.getAnimations().filter((animation) => animation.playState === "running").length,
  );
}

export interface ContrastFinding {
  selector: string;
  ratio: number;
  required: number;
  color: string;
  background: string;
}

/**
 * Text whose colour against the nearest solid background is below WCAG AA (4.5, or 3 for large text). Elements that are
 * disabled or dimmed on purpose (`disabled`, `aria-disabled`) are skipped, as the criterion allows. Backgrounds that are
 * gradients or images are not resolved and are skipped, not guessed.
 */
export function lowContrast(
  page: Page,
): Promise<{ low: ContrastFinding[]; measured: number; lowest: number }> {
  return page.evaluate(() => {
    type Rgba = [number, number, number, number];
    const parse = (value: string): Rgba | null => {
      const match = value.match(/rgba?\(([^)]+)\)/);
      if (!match?.[1]) return null;
      const parts = match[1]
        .split(/[,\s/]+/)
        .filter(Boolean)
        .map(Number);
      if (parts.length < 3) return null;
      return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 1];
    };
    const over = (top: Rgba, bottom: Rgba): Rgba => {
      const alpha = top[3] + bottom[3] * (1 - top[3]);
      if (alpha === 0) return [0, 0, 0, 0];
      const channel = (i: 0 | 1 | 2) => (top[i] * top[3] + bottom[i] * bottom[3] * (1 - top[3])) / alpha;
      return [channel(0), channel(1), channel(2), alpha];
    };
    const luminance = (rgb: Rgba) => {
      const lin = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
    };
    function background(element: Element): Rgba | null {
      let stack: Rgba = [0, 0, 0, 0];
      const layers: Rgba[] = [];
      for (let node: Element | null = element; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.backgroundImage !== "none") return null;
        const color = parse(style.backgroundColor);
        if (color && color[3] > 0) layers.push(color);
        if (color && color[3] === 1) break;
      }
      stack = [255, 255, 255, 1];
      for (const layer of layers.reverse()) stack = over(layer, stack);
      return stack;
    }
    function describe(element: Element): string {
      const own = Array.from(element.childNodes)
        .filter((n) => n.nodeType === 3)
        .map((n) => n.textContent ?? "")
        .join("")
        .trim();
      const cls =
        typeof element.className === "string" && element.className
          ? `.${element.className.split(" ")[0]}`
          : "";
      return `${element.tagName.toLowerCase()}${cls} "${own.slice(0, 40)}"`;
    }
    const found: { selector: string; ratio: number; required: number; color: string; background: string }[] =
      [];
    let measured = 0;
    let lowest = 21;
    for (const element of Array.from(document.body.querySelectorAll("*"))) {
      const text = Array.from(element.childNodes).some(
        (n) => n.nodeType === 3 && (n.textContent ?? "").trim() !== "",
      );
      if (!text) continue;
      const style = getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden") continue;
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) continue;
      if (element.closest(":disabled, [aria-disabled=true], [aria-hidden=true]")) continue;
      let opacity = 1;
      for (let node: Element | null = element; node; node = node.parentElement)
        opacity *= Number(getComputedStyle(node).opacity);
      const fg = parse(style.color);
      const bg = background(element);
      if (!fg || !bg) continue;
      const solid = over([fg[0], fg[1], fg[2], fg[3] * opacity], bg);
      const l1 = luminance(solid);
      const l2 = luminance(bg);
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      const size = Number.parseFloat(style.fontSize);
      const bold = Number.parseInt(style.fontWeight, 10) >= 700;
      const required = size >= 24 || (size >= 18.66 && bold) ? 3 : 4.5;
      measured += 1;
      lowest = Math.min(lowest, ratio);
      if (ratio < required) {
        found.push({
          selector: describe(element),
          ratio: Math.round(ratio * 100) / 100,
          required,
          color: style.color,
          background: `rgb(${Math.round(bg[0])} ${Math.round(bg[1])} ${Math.round(bg[2])})`,
        });
      }
    }
    return { low: found, measured, lowest: Math.round(lowest * 100) / 100 };
  });
}
