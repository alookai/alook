import path from "node:path"
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin"
import { defineProject } from "vitest/config"

const migrations = await readD1Migrations(path.resolve(import.meta.dirname, "../web/migrations"))

function okStub(): Response {
  return Response.json({ ok: true })
}

export default defineProject({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
      miniflare: {
        bindings: { TEST_MIGRATIONS: migrations },
        compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public", "enable_request_signal"],
        serviceBindings: {
          WS_DO_WORKER: okStub,
          EMAIL_WORKER: okStub,
          ALOOK_PAGE_HOST: okStub,
          QUEUE_WORKER: okStub,
        },
      },
    }),
  ],
  test: {
    name: "api-runtime",
    include: ["test-runtime/**/*.runtime.test.ts"],
    setupFiles: [path.resolve(import.meta.dirname, "../ws-do/test-runtime/apply-migrations.ts")],
    sequence: { groupOrder: 14 },
  },
})
