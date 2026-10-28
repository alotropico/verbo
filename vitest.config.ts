import { resolve } from "path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  esbuild: { jsx: "automatic" },
  test: {
    environment: "node",
    setupFiles: ["src/main/test-support/alo-fixture.ts"],
    include: ["src/**/*.test.ts", "scripts/**/*.test.mjs"],
    // Many suites spawn real Alo and service child processes. Unbounded workers starve them (their startup
    // alone costs ~0.6 s) and produce timeouts that pass in isolation. Six workers still overrun the
    // cold folder-import fixture's 20 s limit under background inference; bound contention, not timeouts.
    maxWorkers: 4,
  },
  resolve: {
    alias: {
      "@": resolve("src/renderer/src"),
      "@shared": resolve("src/shared"),
    },
  },
});
