import { defineConfig, mergeConfig } from "vitest/config"
import shared from "../../vitest.shared.mts"

export default mergeConfig(shared, defineConfig({
  test: {
    name: "queue-worker-node",
    include: ["src/**/*.test.ts"],
    sequence: { groupOrder: 1 },
  },
}))
