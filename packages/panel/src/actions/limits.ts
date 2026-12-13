import { settingEntry } from "@wa-agent/contracts";
import type { OrganizeLimits } from "../contracts/organize.js";

const STEPS_PER_HOUR_KEY = "panel.organizeStepsPerHour";
const FALLBACK_STEPS_PER_HOUR = 60;

/**
 * The hourly step limit of the assistant and sessions (S-09) when nothing else supplies it: the default of the
 * settings registry (60). The Settings slice plugs the stored value in through `ActionDeps.limits`.
 */
export const registryLimits: OrganizeLimits = {
  organizeStepsPerHour: () => {
    const fallback = settingEntry(STEPS_PER_HOUR_KEY)?.default;
    return typeof fallback === "number" ? fallback : FALLBACK_STEPS_PER_HOUR;
  },
};
