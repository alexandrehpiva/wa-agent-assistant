import type { AssistantModuleDescriptor } from "../../core/agent-ports.js";
import { resolveDaemonPaths } from "../../daemon/paths.js";
import {
  createNineRouterKeyStore,
  lazyStore,
  secretBackendOptions,
  storageNotice,
} from "../../secrets/secret-backends.js";
import { extractHome } from "../terminal-input.js";
import { createNineRouterRegistrar } from "./ninerouter.js";

const secretOptions = () =>
  secretBackendOptions(resolveDaemonPaths({ homeDir: extractHome(process.argv) }).stateDir);

export const nineRouterModule: AssistantModuleDescriptor = {
  name: "nineRouter",
  rpcRoutes: {},
  mcpTools: [],
  cliCommands: [
    createNineRouterRegistrar({
      keychain: lazyStore(() => createNineRouterKeyStore(secretOptions())),
      storageNotice: () => storageNotice(secretOptions()),
    }),
  ],
};
