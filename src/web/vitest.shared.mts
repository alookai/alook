import path from "node:path"
import { defineConfig, mergeConfig, type ViteUserConfig } from "vitest/config"
import shared from "../../vitest.shared.mts"

export function webTestConfig(config: ViteUserConfig) {
  return mergeConfig(mergeConfig(shared, defineConfig({
    root: import.meta.dirname,
    resolve: {
      alias: {
        "@": path.resolve(import.meta.dirname, "src"),
        "@blog": path.resolve(import.meta.dirname, "blog/src"),
        "#open-next-worker": path.resolve(import.meta.dirname, "src/test-runtime/open-next-node-stub.ts"),
      },
    },
    test: { testTimeout: 30_000, hookTimeout: 30_000 },
  })), config)
}
