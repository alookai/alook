import path from "node:path"
import { defineConfig, mergeConfig } from "vitest/config"
import shared from "../../vitest.shared.mts"

export default mergeConfig(shared, defineConfig({
  test: {
    pool: "threads",
    isolate: false,
    setupFiles: [path.resolve(import.meta.dirname, "../../scripts/ci/vitest-isolate-cleanup.mjs")],
    include: ["test/**/*.test.ts", "src/**/*.test.ts"],
  },
}))
