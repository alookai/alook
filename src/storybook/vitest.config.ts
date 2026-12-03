import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"
import { storybookTest } from "@storybook/addon-vitest/vitest-plugin"
import { playwright } from "@vitest/browser-playwright"
import { StorybookAuditReporter } from "./audit/vitest-audit-reporter.ts"

const here = dirname(fileURLToPath(import.meta.url))
const theme = process.env.STORYBOOK_THEME === "dark" ? "dark" : "light"

export default defineConfig({
  test: {
    reporters: [
      "default",
      new StorybookAuditReporter(resolve(here, ".audit-report")),
    ],
    projects: [
      {
        plugins: [
          {
            name: "alook-storybook-browser-node-fs-shim",
            enforce: "pre",
            resolveId(id) {
              if (id === "node:fs" || id === "fs") return "\0alook-browser-fs-shim"
              return null
            },
            load(id) {
              if (id === "\0alook-browser-fs-shim") {
                return [
                  "export const existsSync = () => false;",
                  "export const readFileSync = () => '';",
                  "export const readdirSync = () => [];",
                  "export default { existsSync, readFileSync, readdirSync };",
                ].join("\n")
              }
              return null
            },
          },
          storybookTest({
            configDir: resolve(here, ".storybook"),
            disableAddonDocs: false,
            initialGlobals: { theme },
          }),
        ],
        test: {
          name: theme === "dark" ? "storybook-dark" : "storybook",
          testTimeout: 30_000,
          hookTimeout: 30_000,
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [{ browser: "chromium", viewport: { width: 1200, height: 800 } }],
          },
          setupFiles: [resolve(here, ".storybook/vitest.setup.ts")],
        },
      },
      {
        test: {
          name: "storybook-audit-probe",
          include: ["audit/**/*.test.ts"],
          testTimeout: 15_000,
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [{ browser: "chromium", viewport: { width: 1200, height: 800 } }],
          },
        },
      },
    ],
  },
})
