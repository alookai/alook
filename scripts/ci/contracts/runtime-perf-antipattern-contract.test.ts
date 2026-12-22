import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  findRuntimePerfAntipatternsInSource,
  validateRuntimePerfAntipatterns,
} from "./runtime-perf-antipattern-contract"

const root = resolve(import.meta.dirname, "../../..")

describe("runtime perf antipattern contract (byte-by-byte stream reads & nested superRefine safeParse)", () => {
  it("has zero highWaterMark: 1 stream reads and zero nested .safeParse() inside .superRefine() across production src/", () => {
    const report = validateRuntimePerfAntipatterns(root)
    expect(report.scannedFileCount).toBeGreaterThan(200)
    expect(report.violations).toEqual([])
  })

  it("catches createReadStream highWaterMark: 1 and inline or referenced .superRefine() nested .safeParse()", () => {
    const source = [
      'import { createReadStream } from "node:fs"',
      'const s1 = createReadStream(path, { highWaterMark: 1 })',
      'const s2 = fs.createReadStream(path, { "highWaterMark": 1 })',
      'function checkGraph(val: unknown, ctx: unknown) {',
      '  return OtherSchema.safeParse(val)',
      '}',
      'const S1 = z.object({}).superRefine((v, ctx) => {',
      '  InnerSchema.safeParse(v)',
      '})',
      'const S2 = z.object({}).superRefine(checkGraph)',
    ].join("\n")

    const violations = findRuntimePerfAntipatternsInSource("src/sample.ts", source)
    expect(violations.map((v) => ({ line: v.line, rule: v.rule }))).toEqual([
      { line: 2, rule: "no-byte-by-byte-stream" },
      { line: 3, rule: "no-byte-by-byte-stream" },
      { line: 8, rule: "no-nested-safeparse-in-superrefine" },
      { line: 5, rule: "no-nested-safeparse-in-superrefine" },
    ])
  })

  it("allows buffered streams, top-level safeParse, and comments/strings mentioning highWaterMark or superRefine", () => {
    const source = [
      '// createReadStream(p, { highWaterMark: 1 })',
      'const note = ".superRefine(() => S.safeParse(x))"',
      'const okStream = createReadStream(path, { highWaterMark: 8192 })',
      'const parsed = MySchema.safeParse(input)',
      'const Clean = z.object({ a: z.string() }).superRefine((v, ctx) => { if (!v.a) ctx.addIssue({ code: "custom", message: "bad" }) })',
    ].join("\n")

    const report = validateRuntimePerfAntipatterns(root, [{ file: "src/clean.ts", source }])
    expect(report.scannedFileCount).toBe(1)
    expect(report.violations).toEqual([])
  })

  it("catches runtime Zod schema derivations inside functions/loops while allowing module-level declarations", () => {
    const badSource = [
      'const TopLevelOk = UserSchema.strip()',
      'const TopLevelChainOk = UserSchema.pick({ id: true }).extend({ extra: z.string() })',
      'function parseRow(row: unknown) {',
      '  const a = UserSchema.strip().safeParse(row)',
      '  const b = channelLocalSchema.partial().strip().parse(row)',
      '  return [a, b]',
      '}',
      'const loopParse = (rows: unknown[]) => rows.map((r) => ItemSchema.omit({ secret: true }).parse(r))',
    ].join("\n")

    const violations = findRuntimePerfAntipatternsInSource("src/example.ts", badSource)
    expect(violations.map((v) => ({ line: v.line, rule: v.rule }))).toEqual([
      { line: 4, rule: "no-runtime-zod-schema-derivation" },
      { line: 5, rule: "no-runtime-zod-schema-derivation" },
      { line: 8, rule: "no-runtime-zod-schema-derivation" },
    ])

    const nonZodOk = [
      'function setupEditor() {',
      '  return Mention.extend({ name: "channelRef" })',
      '}',
    ].join("\n")
    expect(findRuntimePerfAntipatternsInSource("src/editor.ts", nonZodOk)).toEqual([])
  })

  it("skips transient UUIDv4 deprecation probes on disk while still scanning near-misses", () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "runtime-perf-contract-"))
    const badSource = 'import { createReadStream } from "node:fs"\nexport const s = createReadStream("x", { highWaterMark: 1 })\n'
    const validUuid = "123e4567-e89b-42d3-a456-426614174000"
    const write = (relPath: string, content: string) => {
      const abs = join(tmpRoot, relPath)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, content)
    }
    const ignoredProbes = [
      `src/web/auth/eslint-deprecation-${validUuid}-5-bad.ts`,
      `src/videos/logo/src/eslint-deprecation-${validUuid}-1-ok.tsx`,
      `src/daemon/eslint-deprecation-${validUuid}-0-bad.config.ts`,
      `src/web/src/eslint-deprecation-${validUuid}-12-bad.mjs`,
      `src/web/auth/eslint-deprecation-${validUuid}-6-bad.test.ts`,
      `src/web/src/eslint-deprecation-${validUuid}-2-ok.test.tsx`,
    ]
    const nearMisses = [
      "src/web/auth/eslint-deprecation-dead-5-bad.ts",
      "src/web/auth/eslint-deprecation-123e4567-e89b-12d3-a456-426614174000-5-bad.ts",
      "src/web/auth/eslint-deprecation-123e4567-e89b-42d3-c456-426614174000-5-bad.ts",
      "src/web/auth/eslint-deprecation-ABCDEF01-E89B-42D3-A456-426614174000-5-bad.ts",
      `src/web/auth/eslint-deprecation-${validUuid}-5-bad.ts.extra.ts`,
      `src/web/auth/eslint-deprecation-${validUuid}-5-bad.extra.ts`,
      `src/web/auth/eslint-deprecation-${validUuid}-5-other.ts`,
    ]
    try {
      write("src/web/auth/index.ts", "export const ok = true\n")
      for (const relPath of ignoredProbes) write(relPath, badSource)
      for (const relPath of nearMisses) write(relPath, badSource)

      const report = validateRuntimePerfAntipatterns(tmpRoot)
      expect(report.scannedFileCount).toBe(1 + nearMisses.length)
      expect(report.violations.map((v) => v.file).sort()).toEqual([...nearMisses].sort())
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it("rejects Workers outbound concurrency constants > 6 while allowing <= 6 and non-Workers code", () => {
    const badWorkers = [
      "const SLIDES_R2_WRITE_CONCURRENCY = 8",
      "const opts = { maxConcurrency: 10 }",
      "class Pool { static WORKER_CONCURRENCY = 7 }",
      "function run(concurrency = 9) { return concurrency }",
      "const OK_CONCURRENCY = 6",
    ].join("\n")

    for (const workerFile of [
      "src/shared/src/community/example.ts",
      "src/page-host/src/static-host.mjs",
      "src/queue-worker/src/consumer.ts",
      "src/email-worker/src/worker.ts",
    ]) {
      const violations = findRuntimePerfAntipatternsInSource(workerFile, badWorkers)
      expect(violations.map((v) => ({ line: v.line, rule: v.rule })), workerFile).toEqual([
        { line: 1, rule: "no-workers-concurrency-over-6" },
        { line: 2, rule: "no-workers-concurrency-over-6" },
        { line: 3, rule: "no-workers-concurrency-over-6" },
        { line: 4, rule: "no-workers-concurrency-over-6" },
      ])
    }

    expect(findRuntimePerfAntipatternsInSource("src/daemon/src/example.ts", badWorkers)).toEqual([])
    expect(findRuntimePerfAntipatternsInSource("src/web/src/example.ts", badWorkers)).toEqual([])
  })
})
