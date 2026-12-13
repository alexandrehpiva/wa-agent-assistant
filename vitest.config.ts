import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // `@wa-agent/contracts` resolves to its source, so tests do not need the package built (same mapping as `paths` in tsconfig.json).
  resolve: {
    alias: {
      "@wa-agent/contracts": fileURLToPath(new URL("./packages/contracts/src/index.ts", import.meta.url)),
    },
  },
  // maxWorkers is capped: several tests spawn child processes and rely on real clocks, which are sensitive to a saturated machine.
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    testTimeout: 15000,
    maxWorkers: 4,
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "lcov", "json-summary"],
      reportsDirectory: "coverage",
      include: ["src/**/*.ts"],
      exclude: [
        // Entrypoints: only wire argv/env into code that is tested through its own modules.
        "src/**/main.ts",
        // Barrels: re-exports only, no logic of their own.
        "src/**/index.ts",
        // Pure type contracts: no executable code, so there is nothing to cover.
        "src/core/driver.ts",
        "src/core/sql.ts",
        "src/core/store.ts",
      ],
      // Floors measured on the current suite, rounded down. On macOS: lines 89.48, statements 86.91,
      // functions 85.78, branches 77.62. On Linux the macOS-only tests are skipped, so their code paths
      // are not exercised and the measured numbers are lower: lines 88.41, statements 85.9, functions 84.74,
      // branches 76.96. Each platform has its own floor. They only ratchet upward: raise them when tests
      // are added, never lower them to make a build pass.
      thresholds:
        process.platform === "darwin"
          ? { lines: 89, statements: 86, functions: 85, branches: 77 }
          : { lines: 88, statements: 85, functions: 84, branches: 76 },
    },
  },
});
