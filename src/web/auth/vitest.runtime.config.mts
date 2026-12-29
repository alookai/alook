import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineProject } from "vitest/config";

export default defineProject({
  root: import.meta.dirname,
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
    }),
  ],
  test: {
    name: "auth-runtime",
    // Align with vitest.shared.mts: first workerd request under Istanbul coverage can exceed Vitest's 5s default.
    testTimeout: 30_000,
    // workerd rejects oversized WebSocket RPC frames when @cloudflare/vitest-plugin inlines fsModuleCache warm modules.
    fsModuleCache: false,
    include: ["test-runtime/**/*.runtime.test.ts"],
    sequence: { groupOrder: 15 },
  },
});
