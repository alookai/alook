import { readdirSync, readFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const WEB_SRC_ROOT = resolve(import.meta.dirname, "../../../")

const DOC_READ_PATH_FILES = [
  "components/community/messages/media/open-artifact-card.tsx",
  "components/community/messages/media/open-artifact-lazy.tsx",
  "components/community/messages/media/open-artifact-sheet.tsx",
  "components/community/pages/alook-doc-sheet-lazy.tsx",
  "components/community/pages/alook-doc-sheet-body.tsx",
  "components/community/pages/alook-doc-reader.tsx",
  "lib/community/media/open-artifact.ts",
]

const DOC_PRELOADABLE_LAZY_FILES = [
  "components/community/messages/media/open-artifact-lazy.tsx",
  "components/community/messages/media/open-artifact-sheet.tsx",
  "components/community/pages/alook-doc-sheet-lazy.tsx",
  "components/community/pages/alook-doc-sheet-body.tsx",
]

function walkProductionTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === "test" || entry.name === "__tests__") continue
      out.push(...walkProductionTsFiles(full))
      continue
    }
    if (!/\.(?:ts|tsx)$/.test(entry.name)) continue
    if (/\.(?:test|spec|stories)\.(?:ts|tsx)$/.test(entry.name)) continue
    out.push(full)
  }
  return out
}

function parseSource(filePath: string): {
  isClient: boolean
  staticRuntimeSpecifiers: string[]
  dynamicSpecifiers: string[]
} {
  const code = readFileSync(filePath, "utf8")
  const sf = ts.createSourceFile(
    filePath,
    code,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )

  let isClient = false
  for (const stmt of sf.statements) {
    if (ts.isExpressionStatement(stmt) && ts.isStringLiteral(stmt.expression)) {
      if (stmt.expression.text === "use client") {
        isClient = true
        break
      }
      continue
    }
    break
  }

  const staticRuntimeSpecifiers: string[] = []
  const dynamicSpecifiers: string[] = []

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause
      const isTypeOnly = clause?.phaseModifier === ts.SyntaxKind.TypeKeyword
        || (
          clause
          && !clause.name
          && clause.namedBindings
          && ts.isNamedImports(clause.namedBindings)
          && clause.namedBindings.elements.length > 0
          && clause.namedBindings.elements.every((el) => el.isTypeOnly)
        )
      if (!isTypeOnly) {
        staticRuntimeSpecifiers.push(node.moduleSpecifier.text)
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const isTypeOnly = node.isTypeOnly
        || (
          node.exportClause
          && ts.isNamedExports(node.exportClause)
          && node.exportClause.elements.length > 0
          && node.exportClause.elements.every((el) => el.isTypeOnly)
        )
      if (!isTypeOnly) {
        staticRuntimeSpecifiers.push(node.moduleSpecifier.text)
      }
    } else if (
      ts.isCallExpression(node)
      && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments.length >= 1
      && ts.isStringLiteral(node.arguments[0]!)
    ) {
      dynamicSpecifiers.push(node.arguments[0]!.text)
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return { isClient, staticRuntimeSpecifiers, dynamicSpecifiers }
}

function isDocMarkdownParserSpecifier(specifier: string): boolean {
  return (
    specifier === "@/lib/community/doc/doc-markdown"
    || specifier === "@alook/shared/doc-markdown"
    || /(?:^|\/)doc-markdown(?:\.ts)?$/.test(specifier)
  )
}

function isTiptapOrEditorSpecifier(specifier: string): boolean {
  return (
    specifier === "@tiptap/react"
    || specifier.startsWith("@tiptap/")
    || /(?:^|\/)(?:alook-doc-editor|use-alook-doc-editor|doc-tiptap-extensions)(?:\.tsx?)?$/.test(specifier)
  )
}

describe("Alook Docs client import boundary contract", () => {
  it("forbids any 'use client' production module from importing the server Markdown parser (doc-markdown / remark / micromark)", () => {
    const violations: string[] = []
    for (const filePath of walkProductionTsFiles(WEB_SRC_ROOT)) {
      const parsed = parseSource(filePath)
      if (!parsed.isClient) continue
      const allRuntime = [...parsed.staticRuntimeSpecifiers, ...parsed.dynamicSpecifiers]
      for (const spec of allRuntime) {
        if (isDocMarkdownParserSpecifier(spec)) {
          violations.push(`${relative(WEB_SRC_ROOT, filePath)} imports "${spec}"`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it("keeps doc-markdown-ast.ts strictly zero-dependency (no unified/remark/micromark/tiptap imports)", () => {
    const astFile = resolve(WEB_SRC_ROOT, "../../shared/src/community/doc-markdown-ast.ts")
    const parsed = parseSource(astFile)
    expect([...parsed.staticRuntimeSpecifiers, ...parsed.dynamicSpecifiers]).toEqual([])
  })

  it("forbids Docs Read-mode and Sheet shell modules from statically importing Tiptap or AlookDocEditor", () => {
    const violations: string[] = []
    for (const rel of DOC_READ_PATH_FILES) {
      const parsed = parseSource(join(WEB_SRC_ROOT, rel))
      for (const spec of parsed.staticRuntimeSpecifiers) {
        if (isTiptapOrEditorSpecifier(spec)) {
          violations.push(`${rel} statically imports "${spec}"`)
        }
      }
    }
    expect(violations).toEqual([])

    // Verify AlookDocSheetSurface still lazy-loads the editor via dynamic import
    const sheetBody = parseSource(join(WEB_SRC_ROOT, "components/community/pages/alook-doc-sheet-body.tsx"))
    expect(sheetBody.dynamicSpecifiers).toContain("./alook-doc-editor")
  })

  it("keeps Docs open/edit lazy loaders off next/dynamic to prevent React 19 300ms Suspense fallback throttling", () => {
    const violations: string[] = []
    for (const rel of DOC_PRELOADABLE_LAZY_FILES) {
      const parsed = parseSource(join(WEB_SRC_ROOT, rel))
      if (parsed.staticRuntimeSpecifiers.includes("next/dynamic")) {
        violations.push(`${rel} imports "next/dynamic"`)
      }
    }
    expect(violations).toEqual([])
  })
})
