import { existsSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const repoRoot = resolve(import.meta.dirname, "../../../../../..")
const webRoot = join(repoRoot, "src/web")
const srcRoot = join(webRoot, "src")
const blogSrcRoot = join(webRoot, "blog/src")
const sharedRoot = join(repoRoot, "src/shared")

const GUIDE_ENTRY_FILES = [
  "blog/src/app/layout.tsx",
  "blog/src/app/tutorials/page.tsx",
  "blog/src/app/tutorials/[slug]/page.tsx",
  "blog/src/app/usecases/page.tsx",
  "blog/src/app/usecases/[slug]/page.tsx",
  "blog/src/components/guides/alook-diagram.tsx",
  "blog/src/components/guides/deferred-demo.tsx",
  "blog/src/components/guides/message-demo.tsx",
  "blog/src/components/guides/mock-scenes.tsx",
  "blog/src/components/guides/server-demo.tsx",
  "blog/src/components/guides/story-demo.tsx",
  "blog/src/components/guides/trigger-flow-demo.tsx",
  "blog/src/components/guides/trigger-setup-demo.tsx",
  "blog/src/components/guides/trigger-external-surface.tsx",
]

const FORBIDDEN_EXTERNAL_PREFIXES = [
  "@tiptap",
  "prosemirror",
  "streamdown",
  "mermaid",
  "shiki",
  "@shikijs",
  "katex",
  "zod",
  "lowlight",
  "drizzle-orm",
  "motion",
]

const ALLOWED_COMMUNITY_IMPORTS = new Set([
  "src/web/src/components/community/bots/webhook-provider-icon.tsx",
  "src/web/src/lib/community/bots/runtime-label.ts",
  "src/web/src/lib/community/navigation/application-route.ts",
  "src/web/src/lib/community/navigation/community-route.ts",
])

const sharedExports = (
  JSON.parse(readFileSync(join(sharedRoot, "package.json"), "utf8")) as { exports: Record<string, string> }
).exports

function resolveFileCandidate(base: string): string | null {
  for (const ext of ["", ".ts", ".tsx", ".js", ".jsx", "/index.ts", "/index.tsx"]) {
    const candidate = base + ext
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return null
}

function resolveImportTarget(fromFile: string, spec: string): string | null {
  if (spec.startsWith("@alook/shared/")) {
    const subpath = `./${spec.slice("@alook/shared/".length)}`
    const targetRel = sharedExports[subpath]
    return targetRel ? resolveFileCandidate(resolve(sharedRoot, targetRel)) : null
  }
  if (spec.startsWith("@/")) return resolveFileCandidate(join(srcRoot, spec.slice(2)))
  if (spec.startsWith("@blog/")) return resolveFileCandidate(join(blogSrcRoot, spec.slice(6)))
  if (spec.startsWith(".")) return resolveFileCandidate(resolve(dirname(fromFile), spec))
  return null
}

function collectRuntimeSpecsAst(filePath: string, includeDynamic: boolean): string[] {
  const source = readFileSync(filePath, "utf8")
  const kind = filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, kind)
  const specs: string[] = []

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause
      const isTypeOnly =
        clause?.phaseModifier === ts.SyntaxKind.TypeKeyword ||
        (clause?.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          !clause.name &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((el) => el.isTypeOnly))
      if (!isTypeOnly) specs.push(node.moduleSpecifier.text)
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const isTypeOnly =
        node.isTypeOnly ||
        (node.exportClause &&
          ts.isNamedExports(node.exportClause) &&
          node.exportClause.elements.length > 0 &&
          node.exportClause.elements.every((el) => el.isTypeOnly))
      if (!isTypeOnly) specs.push(node.moduleSpecifier.text)
    } else if (
      includeDynamic &&
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0]!)
    ) {
      specs.push(node.arguments[0]!.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return specs
}

describe("blog guides & SEO bundle isolation contract", () => {
  it("never pulls /c community UI, heavy rich-text/diagram deps, Zod, motion, or animated lucide barrel", () => {
    const visited = new Set<string>()
    const queue = GUIDE_ENTRY_FILES.map((rel) => ({
      file: join(webRoot, rel),
      chain: [`src/web/${rel}`],
    }))
    const violations: string[] = []

    while (queue.length > 0) {
      const { file, chain } = queue.shift()!
      if (visited.has(file)) continue
      visited.add(file)
      if (!/\.(ts|tsx|js|jsx)$/.test(file)) continue

      const includeDynamic = file.startsWith(join(blogSrcRoot, "components/guides"))
      for (const spec of collectRuntimeSpecsAst(file, includeDynamic)) {
        if (spec === "@alook/shared") {
          violations.push(`root @alook/shared barrel: ${chain.join(" -> ")}`)
          continue
        }
        if (spec === "@/components/icons/lucide") {
          violations.push(`motion-heavy lucide barrel: ${chain.join(" -> ")}`)
          continue
        }
        if (FORBIDDEN_EXTERNAL_PREFIXES.some((p) => spec === p || spec.startsWith(`${p}/`))) {
          violations.push(`forbidden external "${spec}": ${chain.join(" -> ")}`)
          continue
        }

        const target = resolveImportTarget(file, spec)
        if (!target) continue
        const relTarget = relative(repoRoot, target)

        if (
          relTarget.includes("technostalgia-community") ||
          relTarget.startsWith("src/web/src/components/remote-image/") ||
          relTarget.startsWith("src/web/src/components/home/landing-shell-motion") ||
          relTarget.startsWith("src/web/src/components/home/faq-connect-machine-replay") ||
          relTarget.startsWith("src/web/src/lib/community/messages/") ||
          (relTarget.startsWith("src/web/src/components/community/") && !ALLOWED_COMMUNITY_IMPORTS.has(relTarget))
        ) {
          violations.push(`forbidden /c module "${relTarget}": ${chain.join(" -> ")} -> ${relTarget}`)
          continue
        }

        if (!visited.has(target)) {
          queue.push({ file: target, chain: [...chain, relTarget] })
        }
      }
    }

    expect(violations).toEqual([])
  })
})
