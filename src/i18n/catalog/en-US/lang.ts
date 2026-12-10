/** Namespace `lang`: language settings (`wa lang`, chat `/lang`, doctor check, `wa install --language`). */
export default {
  cli: {
    description: "Show or change the language of replies and command output",
    setDescription: "Set the language (en-US or pt-BR; en and pt also work)",
    current: "Language: {label}",
    sourceEnv: "Source: the WA_AGENT_LANG environment variable",
    sourceConfig: 'Source: "language" in {path}',
    sourceDefault: "Source: default (nothing is set)",
    supported: "Supported: {list}",
    howToChange: "Change it with `wa lang set <locale>`.",
    ignored: "Ignored unsupported value: {value}",
    setDone: "Language set to {label}.",
    envWins:
      "WA_AGENT_LANG is set in the environment and wins over the file. Unset it for the saved language to take effect.",
    appliedRunning: "Applied to the running daemon.",
    appliesOnStart: "The daemon is not running: the language applies when it starts.",
    reloadFailed: "Saved, but the running daemon did not reload the configuration: {reason}",
    unknown: 'Unsupported language "{value}". Supported: {list}.',
    installOption: "language of replies and output, written to config.json (en-US or pt-BR)",
  },
  chat: {
    current: "I reply in {label}. Change it with /lang pt-BR or /lang en-US.",
    currentEnv:
      "I reply in {label}. The WA_AGENT_LANG environment variable on the Mac sets it. Change it with /lang pt-BR or /lang en-US; it is saved, but the variable wins until it is removed.",
    switched: "From now on I reply in English.",
    envWins:
      "Saved, but the WA_AGENT_LANG environment variable on the Mac wins, so I keep replying in {label}. Remove the variable to use the saved language.",
    unknown: 'I do not know the language "{value}". Use one of: {list}.',
  },
  doctor: {
    name: "Language",
    ok: "{label} (source: {source})",
    sourceEnv: "WA_AGENT_LANG environment variable",
    sourceConfig: '"language" key in config.json',
    sourceDefault: "default",
    ignored: "Ignored unsupported value(s): {values}. Using {label} (source: {source}).",
    fix: "Use one of: {list}. Change it with `wa lang set <locale>`.",
  },
  install: {
    createdWithLanguage: "created {path} (0600, assistant {state}, language {language})",
    setLanguage: "set language={language} in config.json",
  },
} as const;
