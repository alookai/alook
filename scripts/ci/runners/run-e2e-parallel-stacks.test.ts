import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  buildStackEnvironment,
  prepareStackStateCopies,
  runParallelStacks,
} from "./run-e2e-parallel-stacks.mjs"

const roots: string[] = []
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("run-e2e-parallel-stacks", () => {
  it("isolates per-stack port offset, auth URL, blob output, results dir, and zones", () => {
    const root = "/tmp/alook-stack-env-fixture"
    const stack0 = buildStackEnvironment({
      root,
      baseEnv: { BETTER_AUTH_URL: "http://localhost:3000" },
      stack: { index: 0, port_offset: 0, specs: ["a.spec.ts"], zones: ["web"] },
    })
    const stack1 = buildStackEnvironment({
      root,
      baseEnv: { BETTER_AUTH_URL: "http://localhost:3000" },
      stack: { index: 1, port_offset: 100, specs: ["b.spec.ts"], zones: ["web", "blog"] },
    })

    expect(stack0.ALOOK_E2E_PORT_OFFSET).toBe("0")
    expect(stack0.BETTER_AUTH_URL).toBe("http://localhost:3000")
    expect(stack0.PLAYWRIGHT_BLOB_OUTPUT_DIR).toBe(resolve(root, "src/web/blob-report/stack-0"))
    expect(stack0.PLAYWRIGHT_BLOB_OUTPUT_NAME).toBe("report-stack-0.zip")
    expect(stack0.ALOOK_E2E_TEST_RESULTS_DIR).toBe(resolve(root, "src/web/test-results/stack-0"))
    expect(stack0.ALOOK_E2E_ZONES).toBe('["web"]')

    expect(stack1.ALOOK_E2E_PORT_OFFSET).toBe("100")
    expect(stack1.BETTER_AUTH_URL).toBe("http://localhost:3100")
    expect(stack1.PLAYWRIGHT_BLOB_OUTPUT_DIR).toBe(resolve(root, "src/web/blob-report/stack-1"))
    expect(stack1.PLAYWRIGHT_BLOB_OUTPUT_NAME).toBe("report-stack-1.zip")
    expect(stack1.ALOOK_E2E_ZONES).toBe('["web","blog"]')

    expect(() => buildStackEnvironment({
      root,
      baseEnv: {},
      stack: { index: 0, port_offset: -1, specs: ["a.spec.ts"] },
    })).toThrow("Invalid stack port_offset")
  })

  it("copies master D1 state for non-zero offsets and rejects missing master state", () => {
    const root = mkdtempSync(join(tmpdir(), "alook-stack-state-"))
    roots.push(root)
    const master = join(root, "src/web/.wrangler/state")
    expect(() => prepareStackStateCopies({ root, stacks: [{ index: 0, port_offset: 0 }, { index: 1, port_offset: 100 }] }))
      .toThrow("does not exist")

    mkdirSync(join(master, "v3/d1"), { recursive: true })
    writeFileSync(join(master, "v3/d1/db.sqlite"), "seed-bytes")
    prepareStackStateCopies({ root, stacks: [{ index: 0, port_offset: 0 }, { index: 1, port_offset: 100 }] })

    expect(existsSync(join(root, "src/web/.wrangler/state-e2e-0"))).toBe(false)
    expect(readFileSync(join(root, "src/web/.wrangler/state-e2e-100/v3/d1/db.sqlite"), "utf8")).toBe("seed-bytes")
  })

  it("runs stacks in parallel, propagates partial failure codes, and always runs per-stack teardown", async () => {
    const root = mkdtempSync(join(tmpdir(), "alook-stack-run-"))
    roots.push(root)
    mkdirSync(join(root, "src/web/.wrangler/state/v3/d1"), { recursive: true })
    writeFileSync(join(root, "src/web/.wrangler/state/v3/d1/db.sqlite"), "seed")

    const calls: Array<{ args: string[]; offset: string }> = []
    const exec = vi.fn(async (_cmd: string, args: string[], opts: { env: Record<string, string> }) => {
      calls.push({ args, offset: opts.env.ALOOK_E2E_PORT_OFFSET! })
      const isTest = args.includes("playwright")
      const code = isTest && opts.env.ALOOK_E2E_PORT_OFFSET === "100" ? 2 : 0
      return { code, signal: null, durationMs: 10 }
    })

    const stacks = [
      { index: 0, port_offset: 0, specs: ["01-a.spec.ts"], zones: ["web"] },
      { index: 1, port_offset: 100, specs: ["02-b.spec.ts"], zones: ["web", "blog"] },
    ]
    const results = await runParallelStacks({
      root,
      stacks,
      baseEnv: { ALOOK_E2E_PREBUILT_DB: "1" },
      exec,
    })

    expect(results.map((r) => [r.stack.port_offset, r.code])).toEqual([[0, 0], [100, 2]])
    expect(calls.filter((c) => c.args.includes("playwright"))).toHaveLength(2)
    expect(calls.filter((c) => c.args.some((a) => a.includes("global-teardown")))).toHaveLength(2)
    expect(existsSync(join(root, "src/web/.wrangler/state-e2e-100/v3/d1/db.sqlite"))).toBe(true)

    calls.length = 0
    const teardownResults = await runParallelStacks({ root, stacks, baseEnv: {}, teardownOnly: true, exec })
    expect(teardownResults).toEqual([])
    expect(calls).toHaveLength(2)
    expect(calls.every((c) => c.args.some((a) => a.includes("global-teardown")))).toBe(true)
  })
})
