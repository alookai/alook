import { cloudflareTest } from "@cloudflare/vitest-plugin"
import { defineProject } from "vitest/config"

export default defineProject({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
  test: {
    name: "release-host-runtime",
    // Match web runtime timeout: first workerd request under Istanbul coverage can exceed Vitest's 5s default.
    testTimeout: 30_000,
    fsModuleCache: false,
    include: ["test-runtime/**/*.runtime.test.ts"],
    sequence: { groupOrder: 11 },
  },
})
