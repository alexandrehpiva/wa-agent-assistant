/** Order of the policy modes: readonly < interact < draft < send. */
import type { PolicyMode } from "../core/types.js";

export const POLICY_MODES = [
  "readonly",
  "interact",
  "draft",
  "send",
] as const satisfies readonly PolicyMode[];

export function modeRank(mode: PolicyMode): number {
  return POLICY_MODES.indexOf(mode);
}

/** `true` if `mode` is at least as permissive as `minMode`. */
export function modeAtLeast(mode: PolicyMode, minMode: PolicyMode): boolean {
  return modeRank(mode) >= modeRank(minMode);
}
