import path from "node:path"
import { cloudflareTest } from "@cloudflare/vitest-plugin"
import { defineProject } from "vitest/config"

export default defineProject({
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
    },
  },
  plugins: [
    cloudflareTest({
      main: "./custom-worker.ts",
      wrangler: { configPath: "./wrangler.toml" },
      miniflare: {
        bindings: {
          MEDIA_SIGNING_SECRET: "test-media-signing-secret-32-bytes-01",
        },
        assets: {
          binding: "ASSETS",
          directory: path.resolve(import.meta.dirname, "test-runtime/assets"),
        },
        workers: [{
          name: "blog-worker-runtime-stub",
          modules: true,
          script: `import { WorkerEntrypoint } from "cloudflare:workers"
export default class BlogWorkerStub extends WorkerEntrypoint {
  async fetch(request) {
    const url = new URL(request.url)
    return new Response("blog-worker:" + url.pathname, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "x-blog-worker": "stub",
      },
    })
  }
  async getDiscoveryManifest() {
    return {
      version: 1,
      posts: [{
        slug: "why-we-built-alook",
        title: "Why We Built Alook",
        date: "2026-05-15",
        author: "Gus",
        excerpt: "The origin story.",
      }],
    }
  }
}`,
        }],
        serviceBindings: {
          BLOG_WORKER: "blog-worker-runtime-stub",
        },
      },
    }),
  ],
  test: {
    name: "web-runtime",
    // Align with vitest.shared.mts: first workerd fetch under Istanbul coverage cold-loads custom-worker.ts (>5s).
    testTimeout: 30_000,
    fsModuleCache: false,
    include: ["test-runtime/worker.runtime.test.ts"],
    sequence: { groupOrder: 13 },
  },
})
