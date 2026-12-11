import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  findRelativeJsSpecifiersInSource,
  isForbiddenRelativeJsSpecifier,
  validateSharedExtensionlessImports,
} from "./shared-extensionless-import-contract"

const root = resolve(import.meta.dirname, "../../..")

describe("src/shared/src extensionless relative import contract", () => {
  it("forbids relative .js/.jsx/.mjs/.cjs imports across all TypeScript files in src/shared/src", () => {
    const report = validateSharedExtensionlessImports(root)
    expect(report.scannedFileCount).toBeGreaterThan(50)
    expect(report.violations).toEqual([])
  })

  it("catches static, type-only, side-effect, re-export, dynamic import, require, and query-suffixed relative JS specifiers", () => {
    const source = [
      'import { a } from "./alpha.js"',
      'import type { B } from "../beta.mjs"',
      'import "./side-effect.cjs"',
      'export { c } from "./gamma.js"',
      'export * from "../delta/index.JSX"',
      'type Lazy = import("./lazy-type.js").Item',
      'const mod = () => import("./dynamic.js")',
      'const tpl = () => import(`./template.mjs`)',
      'const req = require("../legacy.cjs")',
      'const reqRes = require.resolve("./resolved.js")',
      'const metaRes = import.meta.resolve("../meta.mjs")',
      'declare module "./ambient.js" { export const x: number }',
      'import eq = require("./eq.cjs")',
      'import raw from "./query.js?raw"',
    ].join("\n")

    const violations = findRelativeJsSpecifiersInSource("src/shared/src/sample.ts", source)
    expect(violations.map((item) => ({ line: item.line, specifier: item.specifier }))).toEqual([
      { line: 1, specifier: "./alpha.js" },
      { line: 2, specifier: "../beta.mjs" },
      { line: 3, specifier: "./side-effect.cjs" },
      { line: 4, specifier: "./gamma.js" },
      { line: 5, specifier: "../delta/index.JSX" },
      { line: 6, specifier: "./lazy-type.js" },
      { line: 7, specifier: "./dynamic.js" },
      { line: 8, specifier: "./template.mjs" },
      { line: 9, specifier: "../legacy.cjs" },
      { line: 10, specifier: "./resolved.js" },
      { line: 11, specifier: "../meta.mjs" },
      { line: 12, specifier: "./ambient.js" },
      { line: 13, specifier: "./eq.cjs" },
      { line: 14, specifier: "./query.js?raw" },
    ])
  })

  it("ignores extensionless relative imports, bare package specifiers, non-JS assets, comments, and string literals", () => {
    const source = [
      '// import { commented } from "./commented.js"',
      '/* export * from "../block-comment.mjs" */',
      'import { ok } from "./alpha"',
      'import { parent } from "../beta/index"',
      'import { dotted } from "./provider-telemetry.test"',
      'import hljs from "highlight.js"',
      'import sub from "@scope/pkg/sub.mjs"',
      'import data from "./fixture.json"',
      'export const example = "./not-an-import.js"',
      'export const note = `import("./not-a-call.js")`',
    ].join("\n")

    const report = validateSharedExtensionlessImports(root, [
      { file: "src/shared/src/clean.ts", source },
    ])
    expect(report.scannedFileCount).toBe(1)
    expect(report.violations).toEqual([])
    expect(isForbiddenRelativeJsSpecifier("highlight.js")).toBe(false)
    expect(isForbiddenRelativeJsSpecifier("..js")).toBe(false)
    expect(isForbiddenRelativeJsSpecifier("./foo")).toBe(false)
    expect(isForbiddenRelativeJsSpecifier("./foo.js")).toBe(true)
    expect(isForbiddenRelativeJsSpecifier("../foo/bar.cjs#hash")).toBe(true)
  })
})
