import { resolve } from "path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  esbuild: { jsx: "automatic" },
  test: {
    environment: "node",
    setupFiles: ["src/main/test-support/alo-fixture.ts"],
    include: ["src/**/*.test.ts", "scripts/**/*.test.mjs"],
    // Suites spawn many real owner/service processes. Four workers reproduce bridge and folder-import
    // timeouts even outside the sandbox. Serialize by default without increasing operation/test timeouts.
    maxWorkers: 1,
  },
  resolve: {
    alias: {
      "@": resolve("src/renderer/src"),
      "@shared": resolve("src/shared"),
    },
  },
});
