/**
 * Descriptor of `wa totp` with the real dependencies: macOS Keychain, state in `agent.sqlite` (counters only,
 * opened directly by the CLI: the seed never goes through the daemon) and the terminal line prompt.
 */

import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import type { AssistantModuleDescriptor } from "../../core/agent-ports.js";
import { DbPurpose } from "../../core/db-key.js";
import { TOTP_STATE_SQL } from "../../core/totp-state.js";
import { resolveDaemonPaths } from "../../daemon/paths.js";
import {
  createSeedStore,
  lazyStore,
  secretBackendOptions,
  storageNotice,
} from "../../secrets/secret-backends.js";
import { SqliteTotpStateStore } from "../../secrets/totp-gate.js";
import { openDatabase } from "../../store/db-driver.js";
import { extractHome } from "../terminal-input.js";
import { createTotpRegistrar } from "./totp.js";

async function prompt(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

const secretOptions = () =>
  secretBackendOptions(resolveDaemonPaths({ homeDir: extractHome(process.argv) }).stateDir);

export const totpModule: AssistantModuleDescriptor = {
  name: "totp",
  rpcRoutes: {},
  mcpTools: [],
  cliCommands: [
    createTotpRegistrar({
      keychain: lazyStore(() => createSeedStore(secretOptions())),
      storageNotice: () => storageNotice(secretOptions()),
      stateStore: () => {
        const { stateDir } = resolveDaemonPaths({ homeDir: extractHome(process.argv) });
        const db = openDatabase(join(stateDir, "agent.sqlite"), { purpose: DbPurpose.Agent });
        db.exec("PRAGMA busy_timeout = 5000");
        db.exec(TOTP_STATE_SQL);
        return new SqliteTotpStateStore(db);
      },
      prompt,
    }),
  ],
};
