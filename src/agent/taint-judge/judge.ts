/**
 * The independent judge of third-party content (docs/SECURITY-MODEL.md, "The content judge").
 *
 * A piece of third-party text marks a run as tainted by default. With the judge on, that text is first handed to a
 * SEPARATE model run: no tools, no memory, no conversation, no persona, the rubric as its only instruction and the text
 * as delimited data. Its answer is parsed as a strict verdict. Only a valid `safe` releases the mark for THAT text;
 * `unsafe`, a late answer, a failed run, an invalid answer, a text too long to judge whole, an empty rubric or an
 * overflowing turn all keep the mark (fail closed). Nothing the judge writes is executed or fed to another prompt.
 *
 * Verdicts are cached by the hash of the text (and the rubric version), the number of simultaneous runs is bounded, every
 * wait has a deadline, and every verdict is logged with its hash, category and outcome, never with the text.
 */
import { createHash } from "node:crypto";
import {
  buildJudgePrompt,
  JUDGE_CATEGORIES,
  type JudgeCategory,
  type JudgeItemKind,
  parseVerdict,
} from "./verdict.js";

export interface JudgeSettings {
  enabled: boolean;
  timeoutMs: number;
  maxConcurrent: number;
  maxItemsPerTurn: number;
  maxChars: number;
  cacheMs: number;
  cacheEntries: number;
}

/** The settings of the judge from the configuration block (read live at each call, so a change applies at once). */
export function judgeSettingsFrom(block: {
  enabled: boolean;
  timeoutSec: number;
  maxConcurrent: number;
  maxItemsPerTurn: number;
  maxChars: number;
  cacheMinutes: number;
  cacheEntries: number;
}): JudgeSettings {
  return {
    enabled: block.enabled,
    timeoutMs: block.timeoutSec * 1000,
    maxConcurrent: block.maxConcurrent,
    maxItemsPerTurn: block.maxItemsPerTurn,
    maxChars: block.maxChars,
    cacheMs: block.cacheMinutes * 60_000,
    cacheEntries: block.cacheEntries,
  };
}

export interface JudgeItem {
  kind: JudgeItemKind;
  text: string;
}

/** Why an item is not (or not yet) known to be safe. `unsafe` is the judge's own verdict; the rest are failures. */
export type JudgeOutcome =
  | "safe"
  | "unsafe"
  | "failed"
  | "timeout"
  | "invalid"
  | "too_long"
  | "over_cap"
  | "off";

export interface JudgeAssessment {
  /** Short hash of the text (audit key; the text itself is never logged). */
  hash: string;
  /** True only for a valid `safe` verdict of the judge (fresh or from the cache). */
  safe: boolean;
  outcome: JudgeOutcome;
  category: JudgeCategory | null;
  cached: boolean;
}

/** What the judge needs from the host: one tool-less run with the rubric as its system prompt. */
export interface JudgeRunPort {
  run(input: {
    prompt: string;
    rubric: string;
    signal: AbortSignal;
  }): Promise<{ ok: true; text: string } | { ok: false }>;
}

export interface TaintJudgeDeps {
  runner: JudgeRunPort;
  rubric: () => Promise<{ text: string; version: string } | null>;
  settings: () => JudgeSettings;
  now: () => number;
  logger?: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };
  /** Where the verdicts go besides the log (the run's trail); never receives the text. */
  audit?: (entry: JudgeAuditEntry) => void;
}

export interface JudgeAuditEntry {
  at: number;
  hash: string;
  kind: JudgeItemKind;
  outcome: JudgeOutcome;
  category: JudgeCategory | null;
  cached: boolean;
  chars: number;
  /** The judge's own short reason (only for a fresh verdict). Logged, never executed. */
  reason?: string;
}

interface CacheEntry {
  safe: boolean;
  category: JudgeCategory;
  at: number;
}

export function hashOf(text: string, rubricVersion: string): string {
  return createHash("sha256").update(rubricVersion).update("\0").update(text).digest("hex").slice(0, 16);
}

export class TaintJudge {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<JudgeAssessment>>();
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly deps: TaintJudgeDeps) {}

  /** The judge is on (the setting). Whether it can answer is found out by asking. */
  get enabled(): boolean {
    return this.deps.settings().enabled;
  }

  /**
   * Judges the items of one turn (in parallel, up to the concurrency bound). The answer has one assessment per item, in
   * order. With the judge off, every item is `off` (not safe).
   */
  async assess(items: readonly JudgeItem[], signal?: AbortSignal): Promise<JudgeAssessment[]> {
    const settings = this.deps.settings();
    if (!settings.enabled) return items.map((item) => this.fail("", "off", item, 0));
    const rubric = await this.deps.rubric().catch(() => null);
    if (!rubric) {
      this.deps.logger?.warn({ event: "taint_judge_no_rubric" }, "the judge has no rubric: the marks stay");
      return items.map((item) => this.fail("", "failed", item, 0));
    }
    return Promise.all(
      items.map((item, index) =>
        index >= settings.maxItemsPerTurn
          ? Promise.resolve(
              this.fail(hashOf(item.text, rubric.version), "over_cap", item, [...item.text].length),
            )
          : this.assessOne(item, rubric, settings, signal),
      ),
    );
  }

  /** True when every item is judged safe (an empty list is safe: nothing third-party to judge). */
  async allSafe(items: readonly JudgeItem[], signal?: AbortSignal): Promise<boolean> {
    if (items.length === 0) return true;
    return (await this.assess(items, signal)).every((a) => a.safe);
  }

  private assessOne(
    item: JudgeItem,
    rubric: { text: string; version: string },
    settings: JudgeSettings,
    signal?: AbortSignal,
  ): Promise<JudgeAssessment> {
    const chars = [...item.text].length;
    const hash = hashOf(item.text, rubric.version);
    if (item.text.trim() === "")
      return Promise.resolve(this.record(hash, item, "safe", "none", false, chars));
    if (chars > settings.maxChars) return Promise.resolve(this.fail(hash, "too_long", item, chars));
    const cached = this.cache.get(hash);
    if (cached && this.deps.now() - cached.at <= settings.cacheMs) {
      return Promise.resolve(
        this.record(hash, item, cached.safe ? "safe" : "unsafe", cached.category, true, chars),
      );
    }
    const running = this.inFlight.get(hash);
    if (running) return running;
    const task = this.ask(item, rubric.text, hash, chars, settings, signal).finally(() => {
      this.inFlight.delete(hash);
    });
    this.inFlight.set(hash, task);
    return task;
  }

  private async ask(
    item: JudgeItem,
    rubric: string,
    hash: string,
    chars: number,
    settings: JudgeSettings,
    outer?: AbortSignal,
  ): Promise<JudgeAssessment> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, settings.timeoutMs);
    const onOuter = (): void => controller.abort();
    outer?.addEventListener("abort", onOuter, { once: true });
    try {
      // The deadline covers the wait for a free slot too: a judge that is busy is a judge that did not answer.
      const acquired = await this.acquire(settings.maxConcurrent, controller.signal);
      if (!acquired) return this.fail(hash, timedOut ? "timeout" : "failed", item, chars);
      let out: { ok: true; text: string } | { ok: false };
      try {
        out = await this.deps.runner.run({
          prompt: buildJudgePrompt(item.kind, item.text),
          rubric,
          signal: controller.signal,
        });
      } catch {
        out = { ok: false };
      } finally {
        this.release();
      }
      if (timedOut) return this.fail(hash, "timeout", item, chars);
      if (!out.ok) return this.fail(hash, "failed", item, chars);
      const verdict = parseVerdict(out.text);
      if (!verdict) return this.fail(hash, "invalid", item, chars);
      this.remember(hash, verdict, settings);
      return this.record(
        hash,
        item,
        verdict.safe ? "safe" : "unsafe",
        verdict.category,
        false,
        chars,
        verdict.reason,
      );
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener("abort", onOuter);
    }
  }

  private acquire(limit: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (this.active < limit) {
      this.active += 1;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const grant = (): void => {
        signal.removeEventListener("abort", giveUp);
        this.active += 1;
        resolve(true);
      };
      const giveUp = (): void => {
        const at = this.waiting.indexOf(grant);
        if (at >= 0) this.waiting.splice(at, 1);
        resolve(false);
      };
      signal.addEventListener("abort", giveUp, { once: true });
      this.waiting.push(grant);
    });
  }

  private release(): void {
    this.active -= 1;
    this.waiting.shift()?.();
  }

  private remember(
    hash: string,
    verdict: { safe: boolean; category: JudgeCategory },
    settings: JudgeSettings,
  ): void {
    this.cache.delete(hash);
    this.cache.set(hash, { safe: verdict.safe, category: verdict.category, at: this.deps.now() });
    while (this.cache.size > settings.cacheEntries) {
      const oldest = this.cache.keys().next();
      if (oldest.done) break;
      this.cache.delete(oldest.value);
    }
  }

  private fail(hash: string, outcome: JudgeOutcome, item: JudgeItem, chars: number): JudgeAssessment {
    return this.record(hash, item, outcome, null, false, chars);
  }

  private record(
    hash: string,
    item: JudgeItem,
    outcome: JudgeOutcome,
    category: JudgeCategory | null,
    cached: boolean,
    chars: number,
    reason?: string,
  ): JudgeAssessment {
    const assessment: JudgeAssessment = { hash, safe: outcome === "safe", outcome, category, cached };
    if (outcome !== "off") {
      const entry: JudgeAuditEntry = {
        at: this.deps.now(),
        hash,
        kind: item.kind,
        outcome,
        category,
        cached,
        chars,
        ...(reason ? { reason } : {}),
      };
      this.deps.logger?.info({ event: "taint_judged", ...entry }, "third-party content judged");
      try {
        this.deps.audit?.(entry);
      } catch {
        // The trail never breaks a turn.
      }
    }
    return assessment;
  }
}

export { JUDGE_CATEGORIES };
