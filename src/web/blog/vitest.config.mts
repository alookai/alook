import { defineConfig, mergeConfig } from "vitest/config"
import { blogTestConfig } from "./vitest.shared.mts"

export default defineConfig(async () => mergeConfig(await blogTestConfig(), defineConfig({
  test: {
    name: "blog-node",
    include: ["**/*.test.ts"],
    exclude: ["**/*.dom.test.{ts,tsx}", "test-runtime/**", "node_modules/**", ".next/**", "out/**"],
  },
})))
