import { resolve } from "node:path"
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
})
