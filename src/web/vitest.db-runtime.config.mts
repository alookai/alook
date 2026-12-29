import path from "node:path"
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin"
import { defineProject } from "vitest/config"

const migrations = await readD1Migrations(path.resolve(import.meta.dirname, "migrations"))

export default defineProject({
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
    },
  },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "../api/wrangler.toml" },
      miniflare: {
        d1Databases: ["MIGRATION_REVIEW_DB"],
        bindings: { TEST_MIGRATIONS: migrations },
        serviceBindings: {
          WS_DO_WORKER: () => new Response("ws-do"),
          EMAIL_WORKER: () => new Response("email"),
          QUEUE_WORKER: () => new Response("queue"),
          ALOOK_PAGE_HOST: () => new Response("page-host"),
        },
      },
    }),
  ],
  test: {
    name: "web-db-runtime",
    // Align with vitest.shared.mts: first workerd request under Istanbul coverage can exceed Vitest's 5s default.
    testTimeout: 30_000,
    // workerd rejects >16 MiB WebSocket RPC frames when @cloudflare/vitest-plugin inlines fsModuleCache warm modules.
    fsModuleCache: false,
    include: ["test-runtime/**/*.runtime.test.ts"],
    exclude: ["test-runtime/worker.runtime.test.ts"],
    setupFiles: ["test-runtime/apply-migrations.ts"],
    sequence: { groupOrder: 16 },
  },
})
