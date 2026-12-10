# ADR 0001: Internationalization without a library

Status: accepted.

## Context

Everything the owner reads (WhatsApp replies, CLI output, Mac dialogs, the assistant persona and prompts) was English only after the public release. The owner needs Portuguese (pt-BR) back, with English (en-US) as the default of the public repository, and wants new languages to be cheap to add. Roughly 4,500 strings across 270 files are involved.

## Options considered

1. i18next (or similar). Mature, with plurals and namespaces. Costs a runtime dependency in a security-sensitive daemon, string keys without compile-time checking unless extra tooling is added, and a JSON loading path that `tsc` and the `dist` swap (see DEVELOPMENT.md) would have to copy.
2. FormatJS / ICU MessageFormat. Powerful, but the product needs only `{name}` substitution and two plural forms. ICU parsing is more surface than the problem.
3. In-house, typed, no dependency. About 150 lines. The English catalog is a TypeScript object; its keys and `{placeholders}` become types, so a wrong key or a missing parameter fails `tsc`. Other locales must match the English shape, so a missing translation fails `tsc` too.

## Decision

Option 3.

- Catalog: `src/i18n/catalog/<locale>/<namespace>.ts`, nested objects with string leaves, English is the source of truth.
- API: `t(key, params)`, `tn(key, count, params)` for plurals through `Intl.PluralRules`, `tIn(locale, ...)`, `withLocale` for an async scope.
- Locale source: `WA_AGENT_LANG`, then `language` in `config.json`, then en-US.
- Typed input vocabulary (`vocabulary.ts`): what the owner types (yes/sim, /usage and /uso, mon-fri and seg-sex, always and sempre) is accepted in every supported language at once, whatever language is configured. Only what the product shows follows the configured locale.
- Tests: key parity, `{placeholder}` parity, plural completeness, hidden characters and untranslated-text checks run over every locale.
- Logs, MCP tool schemas (read by models, not by the owner) and thrown `WaError` messages of internal layers stay English.

## Consequences

- New locale: one folder, one entry in `locales.ts` and `vocabulary.ts`; the compiler lists what is missing.
- The catalog ships inside `dist` like any module; no file copying.
- Process-wide locale means one language at a time per daemon; per-chat languages are possible later because `withLocale` already scopes a call.
- No ICU features (gender, select, number or date skeletons). If they are ever needed, revisit this decision.
