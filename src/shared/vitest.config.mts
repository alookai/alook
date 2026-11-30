import { defineConfig, mergeConfig } from "vitest/config"
import shared from "../../vitest.shared.mts"

export default mergeConfig(shared, defineConfig({
  test: {
    include: ["test/**/*.test.ts", "src/**/*.test.ts"],
  },
}))
