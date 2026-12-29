import { resolve } from "node:path"
import { defineProject } from "vitest/config"

const REPO_ROOT = resolve(import.meta.dirname, "../..")

export default defineProject({
  resolve: {
    alias: {
      "@alook/computer-driver": resolve(REPO_ROOT, "src/daemon/computer-driver/src/index.ts"),
      "@alook/agent-driver/host": resolve(REPO_ROOT, "src/daemon/agent-driver/src/host.ts"),
    },
  },
  test: {
    name: "ci-scripts",
    environment: "node",
    include: ["**/*.test.ts"],
    testTimeout: 30_000,
  },
})
