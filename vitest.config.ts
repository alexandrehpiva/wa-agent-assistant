import { defineConfig } from "vitest/config";

export default defineConfig({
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
      // Floors measured on the current suite (lines 89.48, statements 86.91, functions 85.78, branches 77.62), rounded down.
      // They only ratchet upward: raise them when tests are added, never lower them to make a build pass.
      thresholds: { lines: 89, statements: 86, functions: 85, branches: 77 },
    },
  },
});
