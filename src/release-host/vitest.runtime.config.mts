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
    fsModuleCache: false,
    include: ["test-runtime/**/*.runtime.test.ts"],
    sequence: { groupOrder: 11 },
  },
})
