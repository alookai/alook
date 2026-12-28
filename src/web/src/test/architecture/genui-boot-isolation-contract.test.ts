import ts from "typescript"
import { describe, expect, it } from "vitest"
import { parseTs, parseTsFixture, resolveRelativeModule } from "./ts-scan-utils"

const ENTRY_FILES = [
  "components/community/messages/genui/genui-collapsed-card.tsx",
  "components/community/messages/genui/genui-attachment-preview.tsx",
] as const

const FORBIDDEN_STATIC_SPECIFIERS = [
  "@alook/shared/genui-parser",
  "acorn",
  "acorn-jsx",
]

const FORBIDDEN_STATIC_LOCAL_FILES = new Set([
  "lib/community/genui/evaluator.ts",
  "components/community/messages/genui/genui-surface-renderer.tsx",
])

function collectStaticImportSpecifiers(sf: ts.SourceFile): string[] {
  const out: string[] = []
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      if (stmt.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword) continue
      out.push(stmt.moduleSpecifier.text)
    } else if (
      ts.isExportDeclaration(stmt)
      && stmt.moduleSpecifier
      && ts.isStringLiteral(stmt.moduleSpecifier)
      && !stmt.isTypeOnly
    ) {
      out.push(stmt.moduleSpecifier.text)
    }
  }
  return out
}

function findStaticGenUiBootViolations(
  entryRel: string,
  overrideFixture?: { file: string; source: string },
): string[] {
  const violations: string[] = []
  const visited = new Set<string>()

  const walk = (rel: string): void => {
    if (visited.has(rel)) return
    visited.add(rel)
    const sf = overrideFixture && overrideFixture.file === rel
      ? parseTsFixture(overrideFixture.source, rel)
      : parseTs(rel)
    for (const spec of collectStaticImportSpecifiers(sf)) {
      if (FORBIDDEN_STATIC_SPECIFIERS.some((bad) => spec === bad || spec.startsWith(`${bad}/`))) {
        violations.push(`${rel} statically imports "${spec}"`)
        continue
      }
      const target = resolveRelativeModule(rel, spec)
      if (!target) continue
      if (FORBIDDEN_STATIC_LOCAL_FILES.has(target)) {
        violations.push(`${rel} statically imports "${target}"`)
        continue
      }
      walk(target)
    }
  }

  walk(entryRel)
  return violations
}

describe("GenUI cold-boot / collapsed-reload isolation contract", () => {
  it("never statically imports acorn-jsx, genui-parser, evaluator, or surface-renderer from cold entry files", () => {
    for (const entry of ENTRY_FILES) {
      expect(findStaticGenUiBootViolations(entry)).toEqual([])
    }
  })

  it("detects forbidden static parser and evaluator imports on a negative fixture", () => {
    const violations = findStaticGenUiBootViolations("virtual/bad-entry.tsx", {
      file: "virtual/bad-entry.tsx",
      source: [
        'import { validateGenUiSource } from "@alook/shared/genui-parser"',
        'import { evaluateGenUiProgram } from "@/lib/community/genui/evaluator"',
        'import type { GenUiElementNode } from "@/lib/community/genui/evaluator"',
        "export const x = [validateGenUiSource, evaluateGenUiProgram]",
      ].join("\n"),
    })
    expect(violations).toEqual([
      'virtual/bad-entry.tsx statically imports "@alook/shared/genui-parser"',
      'virtual/bad-entry.tsx statically imports "lib/community/genui/evaluator.ts"',
    ])
  })
})
