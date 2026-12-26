import { execFileSync } from "node:child_process"
import path from "node:path"
import { describe, expect, it } from "vitest"

describe("@alook/sdk packed npm consumer smoke", () => {
  it("packs standalone ESM + .d.ts with zero workspace deps and passes isolated Node + tsc checks", () => {
    const script = path.resolve(import.meta.dirname, "../scripts/verify-packed.mjs")
    const out = execFileSync(process.execPath, [script], { encoding: "utf8" })
    expect(out).toContain("Verified @alook/sdk packed tarball")
  }, 60_000)
})
