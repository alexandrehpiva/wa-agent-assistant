import type { AssistantModuleDescriptor } from "../../core/agent-ports.js";
import { MacNineRouterKeychain } from "../../secrets/ninerouter-keychain.js";
import { createNineRouterRegistrar } from "./ninerouter.js";

export const nineRouterModule: AssistantModuleDescriptor = {
  name: "nineRouter",
  rpcRoutes: {},
  mcpTools: [],
  cliCommands: [
    createNineRouterRegistrar({
      keychain: new MacNineRouterKeychain(),
    }),
  ],
};
