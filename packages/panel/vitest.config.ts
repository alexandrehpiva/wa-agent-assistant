import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// `@wa-agent/contracts` resolves to its source, so tests do not need the package built (same mapping as `paths` in
// tsconfig.json). Each project needs the alias: projects do not inherit it from the root config.
const alias = { "@wa-agent/contracts": fileURLToPath(new URL("../contracts/src/index.ts", import.meta.url)) };

export default defineConfig({
  test: {
    testTimeout: 15000,
    maxWorkers: 4,
    projects: [
      {
        resolve: { alias },
        test: { name: "node", include: ["tests/**/*.test.ts"], environment: "node" },
      },
      {
        plugins: [react()],
        resolve: { alias },
        test: {
          name: "web",
          include: ["web/src/**/*.test.{ts,tsx}"],
          environment: "jsdom",
          setupFiles: ["web/src/test-setup.ts"],
        },
      },
    ],
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "lcov", "json-summary"],
      reportsDirectory: "coverage",
      include: ["src/**/*.ts", "web/src/**/*.{ts,tsx}"],
      exclude: ["src/**/main.ts", "src/**/index.ts", "web/src/main.tsx", "web/src/test-setup.ts"],
    },
  },
});
