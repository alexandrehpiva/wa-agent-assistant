import type { HumanPresencePort } from "../../src/core/agent-ports.js";

/** Presence that approves every dialog and records the requests (no real dialog). */
export function approvingPresence(): HumanPresencePort & { requests: { title: string; body: string }[] } {
  const requests: { title: string; body: string }[] = [];
  return {
    requests,
    confirm: async (req) => {
      requests.push({ title: req.title, body: req.body });
      return "approved";
    },
  };
}

/** Presence that denies every dialog. */
export function denyingPresence(): HumanPresencePort & { requests: { title: string; body: string }[] } {
  const requests: { title: string; body: string }[] = [];
  return {
    requests,
    confirm: async (req) => {
      requests.push({ title: req.title, body: req.body });
      return "denied";
    },
  };
}
