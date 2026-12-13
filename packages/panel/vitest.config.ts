import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 15000,
    maxWorkers: 4,
    projects: [
      {
        test: { name: "node", include: ["tests/**/*.test.ts"], environment: "node" },
      },
      {
        plugins: [react()],
        test: {
          name: "web",
          include: ["web/src/**/*.test.tsx"],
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
