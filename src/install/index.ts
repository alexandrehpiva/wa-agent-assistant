export { bootstrapConfig } from "./bootstrap.js";
export {
  DEFAULT_MIN_CLAUDE_VERSION,
  type InstallDoctorEnv,
  runInstallDoctorChecks,
} from "./doctor-checks.js";
export {
  defaultInstallOptions,
  type InstallOptions,
  installStatus,
  planInstall,
  runInstall,
  runUninstall,
} from "./installer.js";
export { desiredMcpRegistration, registerMcp, unregisterMcp } from "./mcp-register.js";
export { createInstallModule, installModule } from "./module.js";
export { buildPlist, plistHash } from "./plist.js";
export * from "./ports.js";
export { createRealInstallEnv } from "./real.js";
