export const HOOK_MARKER: string;
export const ENV_HOME: string;
export const REPEAT_WINDOW_MS: number;
export const MAX_INJECTION_CHARS: number;
export const MAX_LEARNED_CHARS: number;
export const MAX_LEARNED_RULES: number;

export interface StyleEntry {
  id: string;
  date: string;
  status: "active" | "retired";
  literal: string;
  rule: string;
  triggers: string[];
}

export type AddResult =
  | { ok: true; status: "added"; entry: StyleEntry }
  | { ok: false; status: "invalid" | "base_not_ignored" | "duplicate"; detail?: string; id?: string };

export function learnedDir(env?: Record<string, string | undefined>): string;
export function ignoreCheck(dir: string): { ok: boolean; repo: string | null };
export function sanitize(text: unknown, max: number): string;
export function tokens(text: unknown): Set<string>;
export function initBase(dir: string): void;
export function readEntries(dir: string): StyleEntry[];
export function addEntry(
  dir: string,
  input: { literal?: unknown; rule?: unknown; triggers?: unknown },
  now?: Date,
): AddResult;
export function retireEntry(dir: string, id: string): { ok: boolean; status: string; id?: string };
export function pickRules(entries: StyleEntry[], messageText: string): string[];
export function buildReminder(options: { dir: string; text?: string; scriptPath: string }): string;
export function isSendCall(toolName: unknown, toolInput: unknown): boolean;
export function runHook(
  input: unknown,
  options?: { dir?: string; now?: number; scriptPath?: string },
): { hookSpecificOutput: { hookEventName: "PreToolUse"; additionalContext: string } } | null;
export function main(argv: string[], env?: Record<string, string | undefined>): number;
