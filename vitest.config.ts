import { defineConfig } from "vitest/config";

// Osobno od vite.config.ts — testy nie potrzebuja pluginow React/Tailwind ani serwera Tauri
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
    setupFiles: ["src/test/setup.ts"],
  },
});
