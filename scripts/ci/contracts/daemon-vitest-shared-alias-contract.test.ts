import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import daemonVitestConfig, { buildSharedAliases } from "../../../tests/integration/daemon/vitest.config.mts"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const SHARED_ROOT = resolve(REPO_ROOT, "src/shared")
type AliasEntry = { find: string | RegExp; replacement: string }

function resolveAlias(aliases: readonly AliasEntry[], specifier: string): string | null {
  const hit = aliases.find(({ find }) => (
    find instanceof RegExp ? find.test(specifier) : specifier === find || specifier.startsWith(`${find}/`)
  ))
  if (!hit) return null
  return hit.find instanceof RegExp
    ? specifier.replace(hit.find, hit.replacement)
    : `${hit.replacement}${specifier.slice(hit.find.length)}`
}

function checkSharedAliases(aliases: readonly AliasEntry[], exportsMap: Record<string, string>, sharedRoot: string): string[] {
  const errors = Object.entries(exportsMap).flatMap(([subpath, rel]) => {
    const spec = subpath === "." ? "@alook/shared" : `@alook/shared/${subpath.replace(/^\.\//, "")}`
    const expected = resolve(sharedRoot, rel)
    const actual = resolveAlias(aliases, spec)
    if (actual !== expected) return [`${spec}: expected ${expected}, got ${actual ?? "unmatched"}`]
    return statSync(actual, { throwIfNoEntry: false })?.isFile() ? [] : [`${spec}: missing ${actual}`]
  })
  const swallowed = resolveAlias(aliases, "@alook/shared/__unexported_probe__")
  return swallowed === null ? errors : [...errors, `unexported subpath swallowed into ${swallowed}`]
}

describe("daemon integration vitest @alook/shared/* alias contract", () => {
  it("resolves every @alook/shared/* export to an existing file without prefix swallowing", () => {
    const { exports } = JSON.parse(readFileSync(resolve(SHARED_ROOT, "package.json"), "utf8")) as { exports: Record<string, string> }
    const aliases = daemonVitestConfig.resolve?.alias as AliasEntry[]
    expect(Array.isArray(aliases)).toBe(true)
    expect(Object.keys(exports).length).toBeGreaterThan(50)
    expect(checkSharedAliases(aliases, exports, SHARED_ROOT)).toEqual([])
    expect(resolveAlias(aliases, "@alook/test-utils")).toBe(resolve(REPO_ROOT, "tests/utils/src/index.ts"))
  })

  it("derives aliases dynamically for new exports and catches misordered or missing aliases", () => {
    const misordered: AliasEntry[] = [
      { find: "@alook/shared", replacement: resolve(SHARED_ROOT, "src/index.ts") },
      { find: "@alook/shared/page-zip", replacement: resolve(SHARED_ROOT, "src/community/page-zip.ts") },
    ]
    const probe = { ".": "./src/index.ts", "./page-zip": "./src/community/page-zip.ts", "./new-sub": "./src/lib/new.ts" }
    expect(checkSharedAliases(misordered, probe, SHARED_ROOT)).toEqual([
      expect.stringContaining("@alook/shared/page-zip"),
      expect.stringContaining("@alook/shared/new-sub"),
      expect.stringContaining("unexported subpath swallowed"),
    ])
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "alook-shared-alias-"))
    try {
      mkdirSync(resolve(tmpRoot, "src/shared/src/lib"), { recursive: true })
      const exportsMap = { ".": "./src/index.ts", "./probe": "./src/lib/probe.ts" }
      writeFileSync(resolve(tmpRoot, "src/shared/src/index.ts"), "")
      writeFileSync(resolve(tmpRoot, "src/shared/src/lib/probe.ts"), "")
      writeFileSync(resolve(tmpRoot, "src/shared/package.json"), JSON.stringify({ exports: exportsMap }))
      expect(checkSharedAliases(buildSharedAliases(tmpRoot), exportsMap, resolve(tmpRoot, "src/shared"))).toEqual([])
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})
