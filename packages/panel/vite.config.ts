import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const CONTRACTS_SOURCE = fileURLToPath(new URL("../contracts/src/index.ts", import.meta.url));
const SERVER = "http://127.0.0.1:4310";

export default defineConfig({
  root: "web",
  // The web UI is bundled with the contract source (same mapping as `paths` in web/tsconfig.json).
  resolve: { alias: { "@wa-agent/contracts": CONTRACTS_SOURCE } },
  plugins: [react()],
  build: { outDir: "../dist/web", emptyOutDir: true },
  server: {
    port: 5310,
    proxy: { "/api": SERVER, "/auth": SERVER, "/views": SERVER },
  },
});
