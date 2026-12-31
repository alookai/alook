import { existsSync, readFileSync } from "node:fs"
import { availableParallelism } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"
import { storybookTest } from "@storybook/addon-vitest/vitest-plugin"
import { playwright } from "@vitest/browser-playwright"
import { StorybookAuditReporter } from "./audit/vitest-audit-reporter.ts"
import { isBenignBrowserResizeObserverError } from "./audit/story-audit-collectors.ts"
import {
  storybookResolveAliases,
  stubStorybookZoneUtilitiesPlugin,
} from "./preview/zone-utilities-alias.ts"
import {
  PSEUDO_LOCALE_TAG,
  createStorybookPseudoLocalePlugin,
} from "../web/scripts/pseudo-locale.mjs"
import { createParaglideVirtualPlugin } from "../web/scripts/paraglide-virtual-plugin.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, "../web")

function createStorybookLocaleDictsPlugin(rootDir: string) {
  const virtualId = "virtual:alook-locale-dicts"
  const resolvedId = `\0${virtualId}`
  return {
    name: "alook-storybook-locale-dicts",
    enforce: "pre" as const,
    resolveId(id: string) {
      return id === virtualId ? resolvedId : null
    },
    load(id: string) {
      if (id !== resolvedId) return null
      const dictsDir = join(rootDir, ".cache/paraglide/dicts")
      const manifestPath = join(dictsDir, "manifest.json")
      const dicts: Record<string, unknown> = {}
      if (existsSync(manifestPath)) {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
          locales?: string[]
          baseLocale?: string
        }
        for (const loc of manifest.locales ?? []) {
          if (loc === manifest.baseLocale) continue
          const locPath = join(dictsDir, `${loc}.json`)
          if (existsSync(locPath)) {
            dicts[loc] = JSON.parse(readFileSync(locPath, "utf8"))
          }
        }
      }
      return `export const localeDicts = ${JSON.stringify(dicts)};\n`
    },
  }
}
const theme = process.env.STORYBOOK_THEME === "dark" ? "dark" : "light"
const pseudoLocaleEnabled = process.env.STORYBOOK_LOCALE === PSEUDO_LOCALE_TAG
const requestedWorkers = Number(process.env.STORYBOOK_MAX_WORKERS)
const browserContextWorkers = Number.isInteger(requestedWorkers) && requestedWorkers > 0
  ? requestedWorkers
  : process.env.CI
    ? availableParallelism()
    : Math.min(8, Math.max(4, availableParallelism() - 1))

export default defineConfig({
  test: {
    fileParallelism: true,
    maxWorkers: browserContextWorkers,
    onUnhandledError(error) {
      if (isBenignBrowserResizeObserverError(error)) return false
    },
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
          ...(pseudoLocaleEnabled ? [createStorybookPseudoLocalePlugin(webRoot)] : []),
          createParaglideVirtualPlugin(webRoot),
          storybookTest({
            configDir: resolve(here, ".storybook"),
            disableAddonDocs: false,
            initialGlobals: { theme },
          }),
        ],
        test: {
          name: pseudoLocaleEnabled
            ? "storybook-pseudo-locale"
            : theme === "dark"
              ? "storybook-dark"
              : "storybook",
          isolate: false,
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
      {
        plugins: [
          stubStorybookZoneUtilitiesPlugin(),
          createStorybookLocaleDictsPlugin(webRoot),
          ...(pseudoLocaleEnabled ? [createStorybookPseudoLocalePlugin(webRoot)] : []),
          createParaglideVirtualPlugin(webRoot),
        ],
        resolve: {
          alias: [...storybookResolveAliases],
          dedupe: ["react", "react-dom", "@tanstack/react-query", "@tanstack/react-store", "@tanstack/store"],
        },
        optimizeDeps: {
          include: [
            "react",
            "react-dom",
            "react-dom/client",
            "react/jsx-runtime",
            "react/jsx-dev-runtime",
            "@alook/web > @tanstack/react-store > use-sync-external-store/shim/with-selector.js",
          ],
        },
        css: {
          postcss: here,
        },
        define: {
          "process.env.NEXT_PUBLIC_APP_URL": JSON.stringify(""),
        },
        test: {
          name: "mobile-touch-interactions",
          include: ["audit/**/*.browser.test.tsx"],
          testTimeout: 30_000,
          browser: {
            enabled: true,
            headless: true,
            provider: playwright({
              contextOptions: {
                hasTouch: true,
                isMobile: true,
              },
            }),
            instances: [{ browser: "chromium", viewport: { width: 390, height: 844 } }],
          },
        },
      },
    ],
  },
})
