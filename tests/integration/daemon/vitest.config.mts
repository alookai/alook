import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { defineConfig, mergeConfig } from "vitest/config"
import shared from "../../../vitest.shared.mts"

const dir = resolve(import.meta.dirname)
const root = resolve(dir, "../../../")

export function buildSharedAliases(repoRoot = root): Array<{ find: RegExp; replacement: string }> {
  const pkg = JSON.parse(readFileSync(resolve(repoRoot, "src/shared/package.json"), "utf8")) as {
    exports?: Record<string, string | { import?: string; default?: string }>
  }
  return Object.entries(pkg.exports ?? {})
    .flatMap(([subpath, target]) => {
      const rel = typeof target === "string" ? target : (target.import ?? target.default)
      if (typeof rel !== "string") return []
      const spec = subpath === "." ? "@alook/shared" : `@alook/shared/${subpath.replace(/^\.\//, "")}`
      return [{ spec, replacement: resolve(repoRoot, "src/shared", rel) }]
    })
    .sort((a, b) => b.spec.length - a.spec.length || a.spec.localeCompare(b.spec))
    .map(({ spec, replacement }) => ({
      find: new RegExp(`^${spec.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
      replacement,
    }))
}

// No `@alook/daemon` alias: daemon internals (`WsControlChannel`,
// `startCredentialProxy`/`CredentialBroker`, `createProxyServerApi`,
// `createDaemon`) have no package-level barrel export for this — test files
// import them via plain relative paths straight into `src/daemon/src/**`,
// same as the package's own unit tests do.
export default mergeConfig(shared, defineConfig({
  resolve: {
    alias: [
      ...buildSharedAliases(),
      { find: /^@alook\/agent-driver\/host$/, replacement: resolve(root, "src/daemon/agent-driver/src/host.ts") },
      { find: /^@alook\/agent-driver$/, replacement: resolve(root, "src/daemon/agent-driver/src/index.ts") },
      { find: /^@alook\/computer-driver$/, replacement: resolve(root, "src/daemon/computer-driver/src/index.ts") },
      { find: /^@alook\/test-utils$/, replacement: resolve(root, "tests/utils/src/index.ts") },
    ],
  },
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    include: [`${dir}/**/*.test.ts`],
    setupFiles: [`${dir}/setup.ts`],
    fileParallelism: false,
  },
}))
