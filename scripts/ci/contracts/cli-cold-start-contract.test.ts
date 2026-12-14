import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { validateCliColdStartGraph } from "./cli-cold-start-contract"

const root = resolve(import.meta.dirname, "../../..")

describe("CLI cold-start transitive dependency contract", () => {
  it("forbids src/daemon/src/cli/index.ts and its transitive static graph from importing the @alook/shared root barrel", () => {
    const report = validateCliColdStartGraph(root)
    expect(report.visitedFileCount).toBeGreaterThan(15)
    expect(report.violations).toEqual([])
  })

  it("catches direct and transitive static value imports/re-exports of @alook/shared and unresolved relative edges", () => {
    const files = new Map<string, string>([
      ["virtual/cli/index.ts", 'import { run } from "./cmd.js"\nimport { missing } from "./nope.js"\nrun(missing)'],
      ["virtual/cli/cmd.ts", 'export { isLocalRef } from "./contract.js"'],
      ["virtual/cli/contract.ts", 'export { isLocalRef } from "@alook/shared"\nimport { x } from "@alook/shared"'],
    ])
    const report = validateCliColdStartGraph(root, "virtual/cli/index.ts", files)
    expect(report.violations.map((v) => ({ file: v.file, line: v.line, specifier: v.specifier }))).toEqual([
      { file: "virtual/cli/contract.ts", line: 1, specifier: "@alook/shared" },
      { file: "virtual/cli/contract.ts", line: 2, specifier: "@alook/shared" },
      { file: "virtual/cli/index.ts", line: 2, specifier: "./nope.js" },
    ])
  })

  it("allows type-only imports, leaf @alook/shared/* subpaths, and lazy dynamic import('@alook/shared')", () => {
    const files = new Map<string, string>([
      [
        "virtual/clean/index.ts",
        [
          'import type { Database } from "@alook/shared"',
          'import { type HostCommand } from "@alook/shared"',
          'export type { Message } from "@alook/shared"',
          'import { isLocalRef } from "@alook/shared/community-local-clones-ref"',
          'export async function lazy() { return import("@alook/shared") }',
          'export const ok = (x: Database | HostCommand) => isLocalRef(String(x))',
        ].join("\n"),
      ],
    ])
    const report = validateCliColdStartGraph(root, "virtual/clean/index.ts", files)
    expect(report.visitedFileCount).toBe(1)
    expect(report.violations).toEqual([])
  })
})
