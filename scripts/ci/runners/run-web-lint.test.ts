import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  discoverWebLintFiles,
  parseCliArgs,
  parseShardSpec,
  selectWebLintShard,
  WEB_LINT_ROOTS,
} from "./run-web-lint.mjs"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")

describe("run-web-lint", () => {
  it("keeps WEB_LINT_ROOTS aligned with @alook/web package.json lint targets", () => {
    const webPkg = JSON.parse(readFileSync(join(REPO_ROOT, "src/web/package.json"), "utf8"))
    const lintScript = webPkg.scripts.lint as string
    const targets = lintScript
      .split(/\s+/)
      .filter((token) => token.endsWith("/"))
      .map((token) => token.replace(/\/$/, ""))
    expect(WEB_LINT_ROOTS).toEqual(targets)
  })

  it("validates shard specs fail-closed", () => {
    expect(parseShardSpec("1/4")).toEqual({ shard: 1, total: 4 })
    expect(parseShardSpec("4/4")).toEqual({ shard: 4, total: 4 })
    expect(parseCliArgs(["--shard", "2/4"])).toEqual({ shard: 2, total: 4 })
    expect(parseCliArgs(["--shard=3/4"])).toEqual({ shard: 3, total: 4 })

    expect(() => parseShardSpec(null)).toThrow(/Missing required --shard/)
    expect(() => parseShardSpec("0/4")).toThrow(/Invalid --shard/)
    expect(() => parseShardSpec("5/4")).toThrow(/exceeds total/)
    expect(() => parseShardSpec("abc")).toThrow(/Invalid --shard/)
    expect(() => parseCliArgs(["--shard=1/4", "--unknown"])).toThrow(/Unknown argument/)
  })

  it("discovers lintable files deterministically while skipping build artifacts and forms a complete disjoint partition", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "alook-web-lint-"))
    try {
      mkdirSync(join(tempDir, "src/components"), { recursive: true })
      mkdirSync(join(tempDir, "src/.next"), { recursive: true })
      mkdirSync(join(tempDir, "scripts"), { recursive: true })
      writeFileSync(join(tempDir, "src/components/b.tsx"), "")
      writeFileSync(join(tempDir, "src/components/a.ts"), "")
      writeFileSync(join(tempDir, "src/components/style.css"), "")
      writeFileSync(join(tempDir, "src/.next/generated.js"), "")
      writeFileSync(join(tempDir, "scripts/check.mjs"), "")

      const discovered = discoverWebLintFiles(tempDir, ["src", "scripts"])
      expect(discovered).toEqual([
        "scripts/check.mjs",
        "src/components/a.ts",
        "src/components/b.tsx",
      ])
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }

    const realFiles = discoverWebLintFiles()
    expect(realFiles.length).toBeGreaterThan(1000)

    const seen = new Set<string>()
    for (let shard = 1; shard <= 4; shard++) {
      const part = selectWebLintShard(realFiles, { shard, total: 4 })
      expect(part.length).toBeGreaterThan(0)
      for (const file of part) {
        expect(seen.has(file)).toBe(false)
        seen.add(file)
      }
    }
    expect(seen.size).toBe(realFiles.length)
  })
})
