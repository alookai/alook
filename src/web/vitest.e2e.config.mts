import path from "path"
import { defineConfig, mergeConfig } from "vitest/config"
import shared from "../../vitest.shared.mts"

export default mergeConfig(shared, defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
    },
  },
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    include: ["src/test/e2e/**/*.test.ts"],
    setupFiles: ["src/test/e2e-setup.ts"],
    fileParallelism: false,
  },
}))
