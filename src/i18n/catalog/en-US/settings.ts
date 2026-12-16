/**
 * Namespace `settings`: the informational alerts of the Settings area (plan usage and replies of the day) and the
 * texts of `wa install` about the daily dollar limit. Keys are camelCase paths; values are the exact English texts.
 */
export default {
  alerts: {
    planUsage5h:
      "Account {account} has used {percent}% of its 5-hour plan window (your alert is at {threshold}%). Nothing is blocked.",
    planUsageWeek:
      "Account {account} has used {percent}% of its weekly plan window (your alert is at {threshold}%). Nothing is blocked.",
    dailyTurns: "{count} replies so far today, at or above your alert of {threshold}. Nothing is blocked.",
  },
  install: {
    loginQuestion:
      "Could not tell how Claude Code is billed. Do you log in with a subscription plan (Pro, Max or Team), instead of paying per use with an API key?",
    dailyLimitOff:
      "daily dollar limit left off (subscription login: the dollar figure is only an estimate; turn it on in Settings if you want it)",
    dailyLimitSet: "daily dollar limit set to {amount} (API-key login: the figure is what you pay)",
  },
} as const;
