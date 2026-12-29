import path from "node:path"
import { cloudflareTest } from "@cloudflare/vitest-plugin"
import { defineProject } from "vitest/config"

export default defineProject({
  root: import.meta.dirname,
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "../src"),
      "@blog": path.resolve(import.meta.dirname, "src"),
      "#blog-build-id": path.resolve(import.meta.dirname, "../src/test-runtime/blog-build-id-stub.ts"),
      "#blog-discovery-manifest": path.resolve(import.meta.dirname, "../src/test-runtime/blog-discovery-manifest-stub.ts"),
      "#blog-og-routes": path.resolve(import.meta.dirname, "../src/test-runtime/blog-og-routes-stub.ts"),
    },
  },
  plugins: [
    cloudflareTest({
      main: "./custom-worker.ts",
      wrangler: { configPath: "./wrangler.toml" },
      miniflare: {
        assets: {
          binding: "ASSETS",
          directory: path.resolve(import.meta.dirname, "test-runtime/assets"),
        },
      },
    }),
  ],
  test: {
    name: "blog-runtime",
    // Align with vitest.shared.mts: first workerd request under Istanbul coverage can exceed Vitest's 5s default.
    testTimeout: 30_000,
    fsModuleCache: false,
    include: ["test-runtime/**/*.runtime.test.ts"],
    sequence: { groupOrder: 17 },
  },
})
