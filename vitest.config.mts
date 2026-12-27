import { defineConfig } from "vitest/config"
import turbo from "./turbo.json" with { type: "json" }
import { fsModuleCachePath } from "./vitest.shared.mts"

export default defineConfig({
  test: {
    fsModuleCache: true,
    fsModuleCachePath,
    projects: [
      "src/shared",
      "src/sdk",
      "src/web",
      "src/web/vitest.contracts.config.mts",
      "src/web/vitest.tooling.config.mts",
      "src/web/blog/vitest.config.mts",
      "src/web/blog/vitest.dom.config.mts",
      "src/web/blog/vitest.runtime.config.mts",
      "src/web/auth/vitest.config.mts",
      "src/web/auth/vitest.runtime.config.mts",
      "src/daemon",
      "src/daemon/vitest.packed.config.mts",
      "src/daemon/agent-driver",
      "src/daemon/computer-driver",
      "src/email-worker",
      "src/ws-do",
      "src/page-host",
      "src/queue-worker",
      "src/release-host",
      "src/api",
      "src/app",
      "tests/utils",
      "scripts/ci",
      "src/web/vitest.dom.config.mts",
      "src/ws-do/vitest.runtime.config.mts",
      "src/email-worker/vitest.runtime.config.mts",
      "src/queue-worker/vitest.runtime.config.mts",
      "src/release-host/vitest.runtime.config.mts",
      "src/web/vitest.runtime.config.mts",
      "src/web/vitest.db-runtime.config.mts",
      "src/api/vitest.runtime.config.mts",
    ],
    coverage: {
      provider: "istanbul",
      include: [
        "src/**/*.{ts,tsx,js,jsx}",
        "scripts/ci/**/*.mjs",
        "src/page-host/src/**/*.mjs",
        "src/desktop/scripts/**/*.mjs",
      ],
      exclude: [
        ...turbo.tasks["@alook/web#build"].outputs.filter(pattern => !pattern.startsWith("!")).map(pattern => "src/web/" + pattern),
        "**/*.test.*",
        "**/*.spec.*",
        "**/node_modules/**",
        "src/page-host/.cache/**",
        "**/.next/**",
        "**/out/**",
        "src/web/blog/out/**",
        "**/.wrangler/**",
        "**/dist/**",
        "**/bundled/**",
        "**/__mocks__/**",
        "src/web/src/test/fixtures/**",
        "**/test-harness.ts",
        "**/react-dom-harness.ts",
        "**/react-dom-setup.ts",
        "**/*.d.ts",
        "**/test-runtime/**",
        "src/web/scripts/**",
        "src/web/readme-capture/**",
        "src/web/src/**/*.tsx",
        // React hooks (useEffect/useState/render-time refs) with no jsdom/RTL
        // test path — excluded for the same reason as the .tsx exclude above.
        // Their pure helpers are covered via separate unit tests where extracted
        // (e.g. chat-message-utils.ts, which IS covered). Listed individually
        // (not a blanket hooks glob) so genuinely-testable non-React hooks stay
        // included.
        "src/web/src/hooks/use-agent-chat.ts",
        "src/web/src/hooks/use-chat-sheets.ts",
        "src/web/src/hooks/use-file-attachments.ts",
        "src/web/src/hooks/use-message-flags.ts",
        "src/web/src/hooks/use-text-selection-quote.ts",
        "src/web/src/components/agent-chat/use-rotating-placeholder.ts",
      ],
    },
  },
})
