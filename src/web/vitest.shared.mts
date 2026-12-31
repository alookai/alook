import path from "node:path"
import { defineConfig, mergeConfig, type ViteUserConfig } from "vitest/config"
import shared from "../../vitest.shared.mts"
import { createParaglideVirtualPlugin } from "./scripts/paraglide-virtual-plugin.mjs"

export function webTestConfig(config: ViteUserConfig) {
  return mergeConfig(mergeConfig(shared, defineConfig({
    root: import.meta.dirname,
    plugins: [createParaglideVirtualPlugin(import.meta.dirname)],
    resolve: {
      alias: {
        "@": path.resolve(import.meta.dirname, "src"),
        "@blog": path.resolve(import.meta.dirname, "blog/src"),
      },
    },
    test: { testTimeout: 30_000, hookTimeout: 30_000 },
  })), config)
}
