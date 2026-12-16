#!/usr/bin/env node
/** Entry point of the `wa` binary. Loads only what is needed: the daemon and heavy libraries are dynamically imported. */
import { CachedDbKeyProvider } from "../core/db-key.js";
import { applyLanguage, readLanguageSync } from "../daemon/language-config.js";
import { resolveDaemonPaths } from "../daemon/paths.js";
import { ASSISTANT_MODULES } from "../modules.js";
import { createDbKeyStore, lazyStore, secretBackendOptions } from "../secrets/secret-backends.js";
import { setDefaultDbKeyProvider } from "../store/db-driver.js";
import { buildProgram, runProgram } from "./program.js";
import { createRealDeps } from "./runtime.js";
import { extractHome } from "./terminal-input.js";

// Opening an encrypted database asks the Keychain for the key (read once per process, only when needed).
setDefaultDbKeyProvider(
  new CachedDbKeyProvider(
    lazyStore(() =>
      createDbKeyStore(
        secretBackendOptions(resolveDaemonPaths({ homeDir: extractHome(process.argv.slice(2)) }).stateDir),
      ),
    ),
  ),
);

const argv = process.argv.slice(2);
// The language must be set before the program is built: command and option descriptions are produced then.
// A missing or broken config.json never stops the CLI: the default applies.
try {
  applyLanguage(readLanguageSync(resolveDaemonPaths({ homeDir: extractHome(argv) })));
} catch {
  applyLanguage(undefined);
}
const deps = createRealDeps(extractHome(argv));
process.exitCode = await runProgram(buildProgram(deps, ASSISTANT_MODULES), deps, argv);
