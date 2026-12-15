import path from "node:path"
import { defineConfig, mergeConfig } from "vitest/config"
import shared from "../../vitest.shared.mts"

export default mergeConfig(shared, defineConfig({
  test: {
    name: "api-node",
    pool: "threads",
    isolate: false,
    setupFiles: [path.resolve(import.meta.dirname, "../../scripts/ci/vitest-isolate-cleanup.mjs")],
    server: { deps: { inline: ["better-auth"] } },
    include: ["src/**/*.test.ts"],
    sequence: { groupOrder: 1 },
  },
}))
