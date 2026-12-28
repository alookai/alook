import { existsSync, readFileSync, statSync } from "node:fs"
import { dirname, relative, resolve, sep } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const WEB_SRC_ROOT = resolve(import.meta.dirname, "../..")

const LANDING_ENTRY_FILES = [
  resolve(WEB_SRC_ROOT, "app/layout.tsx"),
  resolve(WEB_SRC_ROOT, "app/(home)/page.tsx"),
] as const

// Packages that must never enter the static initial module graph of `/`.
// Dynamic `import()` (e.g. sign-out cleanup, below-fold lazy scenes, entrance animations)
// is intentionally allowed so only static eager regressions fail this gate.
const FORBIDDEN_STATIC_PACKAGES: readonly {
  specifier: string
  exactOnly?: boolean
  reason: string
}[] = [
  {
    specifier: "@alook/shared",
    exactOnly: true,
    reason: "Root barrel pulls zod/remark/micromark into `/`; import lightweight subpaths like @alook/shared/mode or @alook/shared/constants.",
  },
  {
    specifier: "@alook/sdk",
    reason: "Community SDK must stay isolated from `/`.",
  },
  {
    specifier: "@alook/shared/chat-markdown",
    reason: "Chat markdown pipeline must stay isolated from `/`.",
  },
  { specifier: "motion", reason: "Framer/Motion runtime (~238 KiB raw) must not load eagerly on `/`." },
  { specifier: "framer-motion", reason: "Framer Motion runtime must not load eagerly on `/`." },
  { specifier: "gsap", reason: "GSAP (~70 KiB raw) must be dynamically imported only when paper entrance animation runs." },
  { specifier: "@gsap/react", reason: "@gsap/react must not load eagerly on `/`." },
  { specifier: "@tanstack/react-db", reason: "Community sync DB must not leak into `/`." },
  { specifier: "@tanstack/react-query", reason: "Community React Query runtime must not leak into `/`." },
  { specifier: "@tanstack/react-virtual", reason: "Chat virtualizer must not leak into `/`." },
  { specifier: "@tanstack/query-db-collection", reason: "Community DB collections must not leak into `/`." },
  { specifier: "@tanstack/query-async-storage-persister", reason: "Query persister must not leak into `/`." },
  { specifier: "@tanstack/react-query-persist-client", reason: "Query persist client must not leak into `/`." },
  { specifier: "zod", reason: "Schema validation library must not load eagerly on `/`." },
  { specifier: "drizzle-orm", reason: "Server ORM must never enter client landing graph." },
  { specifier: "unified", reason: "Markdown AST pipeline must not leak into `/`." },
  { specifier: "remark-parse", reason: "Markdown parser must not leak into `/`." },
  { specifier: "remark-gfm", reason: "Markdown GFM plugin must not leak into `/`." },
  { specifier: "remark-math", reason: "Markdown math plugin must not leak into `/`." },
  { specifier: "micromark", reason: "Markdown tokenizer must not leak into `/`." },
  { specifier: "shiki", reason: "Syntax highlighter must not leak into `/`." },
  { specifier: "streamdown", reason: "Chat markdown renderer must not leak into `/`." },
  { specifier: "@streamdown", reason: "Chat markdown plugins must not leak into `/`." },
  { specifier: "react-easy-crop", reason: "Avatar cropper must not leak into `/`." },
  { specifier: "mermaid", reason: "Diagram runtime must not leak into `/`." },
  { specifier: "katex", reason: "Math renderer must not leak into `/`." },
  { specifier: "@floating-ui", reason: "Floating UI runtime must stay isolated from `/` to prevent mobile hydration reflows." },
]

const FORBIDDEN_INTERNAL_PREFIXES: readonly {
  prefix: string
  reason: string
}[] = [
  { prefix: "lib/community-db/", reason: "Community DB engine must stay isolated from `/`." },
  { prefix: "stores/community/", reason: "Community runtime stores must stay isolated from `/`." },
  { prefix: "lib/query-persister.ts", reason: "IndexedDB query persister must stay isolated from `/`." },
  { prefix: "lib/media-cache/", reason: "Dedicated media cache IDB must stay isolated from `/`." },
  { prefix: "components/icons/animateicons/", reason: "Motion-backed animated icons must not leak into `/`." },
  { prefix: "components/icons/lucide.ts", reason: "Animated-icon barrel pulls motion/react; use static `lucide-react` in root shell & landing." },
  { prefix: "lib/community/notifications/desktop-system-notification.ts", reason: "Sign-out notification cleanup must be lazy-imported inside signOut." },
  { prefix: "lib/community/notifications/mobile-system-notification.ts", reason: "Mobile push cleanup must be lazy-imported inside signOut." },
  {
    prefix: "lib/community/messages/",
    reason: "Community message pipeline and draft utilities must stay isolated from `/`.",
  },
  { prefix: "components/community/schedule/", reason: "Schedule UI must stay behind the lazy feature scene boundary." },
  { prefix: "components/community/bots/", reason: "Bot Triggers & management UI must stay behind lazy boundaries." },
  {
    prefix: "lib/community/testids.ts",
    reason: "Full community testid registry must stay isolated from `/`; import public keys from @/lib/public-testids.",
  },
  {
    prefix: "components/community/community-avatar.tsx",
    reason: "Community avatar pulls profile-avatar and remote-image into `/`; use next/image or GeneratedAvatar.",
  },
  {
    prefix: "components/remote-image/",
    reason: "Remote image loader and blob-url lease runtime must stay isolated from `/`.",
  },
]

// Baseline after PR #1631: 111 static internal modules (down from 319 on pre-fix main).
// +1 for extracting zero-Zod lib/alook-sdk-keepalive.ts from lib/first-touch-attribution.ts (0 B landing JS growth).
const MAX_STATIC_INTERNAL_MODULES = 141

function toPosix(path: string): string {
  return path.split(sep).join("/")
}

function analyzeModule(filePath: string, sourceText: string): { isClient: boolean; specifiers: string[] } {
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true)
  let isClient = false
  for (const stmt of sourceFile.statements) {
    if (ts.isExpressionStatement(stmt) && ts.isStringLiteral(stmt.expression)) {
      if (stmt.expression.text === "use client") {
        isClient = true
        break
      }
    } else {
      break
    }
  }
  const specifiers: string[] = []
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause
      const isTypeOnly = Boolean(
        clause?.phaseModifier === ts.SyntaxKind.TypeKeyword
        || (clause
          && !clause.name
          && clause.namedBindings
          && ts.isNamedImports(clause.namedBindings)
          && clause.namedBindings.elements.length > 0
          && clause.namedBindings.elements.every((el) => el.isTypeOnly)),
      )
      if (!isTypeOnly) specifiers.push(node.moduleSpecifier.text)
    } else if (
      ts.isExportDeclaration(node)
      && node.moduleSpecifier
      && ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const isTypeOnly = Boolean(
        node.isTypeOnly
        || (node.exportClause
          && ts.isNamedExports(node.exportClause)
          && node.exportClause.elements.length > 0
          && node.exportClause.elements.every((el) => el.isTypeOnly)),
      )
      if (!isTypeOnly) specifiers.push(node.moduleSpecifier.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return { isClient, specifiers }
}

function resolveInternalFile(webSrcRoot: string, fromFile: string, specifier: string): string | null {
  let base: string
  if (specifier.startsWith("@/")) {
    base = resolve(webSrcRoot, specifier.slice(2))
  } else if (specifier.startsWith(".")) {
    base = resolve(dirname(fromFile), specifier)
  } else {
    return null
  }

  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.json`,
    resolve(base, "index.ts"),
    resolve(base, "index.tsx"),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile() && !candidate.endsWith(".css")) {
      return candidate
    }
  }
  return null
}

const moduleAnalysisCache = new Map<string, { isClient: boolean; specifiers: string[] }>()
let cachedDefaultGraph: ReturnType<typeof scanStaticGraph> | null = null

function scanStaticGraph(
  webSrcRoot: string,
  entryFiles: readonly string[],
  sourceOverrides?: ReadonlyMap<string, string>,
) {
  const inspect = (file: string) => {
    const override = sourceOverrides?.get(file)
    if (override !== undefined) return analyzeModule(file, override)
    const cached = moduleAnalysisCache.get(file)
    if (cached) return cached
    const parsed = analyzeModule(file, readFileSync(file, "utf8"))
    moduleAnalysisCache.set(file, parsed)
    return parsed
  }
  const visited = new Set<string>(entryFiles)
  const clientVisited = new Set<string>()
  const parent = new Map<string, string>()
  const clientParent = new Map<string, string>()
  const queue: Array<{ file: string; inClient: boolean }> = entryFiles.map((file) => {
    const { isClient } = inspect(file)
    if (isClient) clientVisited.add(file)
    return { file, inClient: isClient }
  })
  const externalHits = new Map<string, string>()
  const clientJsonHits = new Map<string, string>()

  while (queue.length > 0) {
    const { file: current, inClient } = queue.shift()!
    if (current.endsWith(".json")) continue
    const { isClient, specifiers } = inspect(current)
    const effectiveClient = inClient || isClient
    for (const specifier of specifiers) {
      const resolved = resolveInternalFile(webSrcRoot, current, specifier)
      if (resolved) {
        if (resolved.endsWith(".json")) {
          if (effectiveClient && !clientJsonHits.has(resolved)) clientJsonHits.set(resolved, current)
          continue
        }
        const childClient = effectiveClient || inspect(resolved).isClient
        if (!visited.has(resolved)) {
          visited.add(resolved)
          parent.set(resolved, current)
          if (childClient) {
            clientVisited.add(resolved)
            if (effectiveClient) clientParent.set(resolved, current)
          }
          queue.push({ file: resolved, inClient: childClient })
        } else if (childClient && !clientVisited.has(resolved)) {
          clientVisited.add(resolved)
          if (effectiveClient) clientParent.set(resolved, current)
          queue.push({ file: resolved, inClient: true })
        }
      } else if (!specifier.startsWith(".") && !specifier.startsWith("@/")) {
        if (!externalHits.has(specifier)) {
          externalHits.set(specifier, current)
        }
      }
    }
  }

  function traceChain(node: string, leaf?: string, useClientChain = false): string {
    const chain = leaf ? [leaf] : []
    const visitedChain = new Set<string>()
    let cursor: string | undefined = node
    while (cursor && !visitedChain.has(cursor)) {
      visitedChain.add(cursor)
      chain.push(toPosix(relative(webSrcRoot, cursor)))
      cursor = useClientChain ? (clientParent.get(cursor) ?? parent.get(cursor)) : parent.get(cursor)
    }
    return chain.reverse().join(" -> ")
  }

  return { visited, externalHits, clientJsonHits, traceChain }
}

function getDefaultLandingGraph() {
  cachedDefaultGraph ??= scanStaticGraph(WEB_SRC_ROOT, LANDING_ENTRY_FILES)
  return cachedDefaultGraph
}

function matchForbiddenPackage(specifier: string) {
  return FORBIDDEN_STATIC_PACKAGES.find((rule) =>
    rule.exactOnly
      ? specifier === rule.specifier
      : specifier === rule.specifier || specifier.startsWith(`${rule.specifier}/`),
  )
}

describe("landing page static bundle isolation contract", () => {
  it("extracts runtime static imports/re-exports while ignoring type-only and dynamic imports", () => {
    const sample = `
      import type { Foo } from "zod"
      import { type Bar } from "@tanstack/react-db"
      import { useState } from "react"
      export type { Baz } from "motion/react"
      export { helper } from "./helper"
      export async function load() {
        return import("gsap")
      }
    `
    expect(analyzeModule("sample.tsx", sample).specifiers).toEqual(["react", "./helper"])
  })

  it("blocks heavy app/editor/animation packages from entering the static graph of `/`", () => {
    const { externalHits, traceChain } = getDefaultLandingGraph()
    const violations: string[] = []

    for (const [specifier, importer] of externalHits) {
      const rule = matchForbiddenPackage(specifier)
      if (rule) {
        violations.push(`${traceChain(importer, specifier)}\n  Reason: ${rule.reason}`)
      }
    }

    expect(violations, `Forbidden static package leak(s) into '/':\n${violations.join("\n")}`).toEqual([])
  })

  it("blocks community runtime, animated-icon barrel, and sign-out cleanup modules from `/`", () => {
    const { visited, traceChain } = getDefaultLandingGraph()
    const violations: string[] = []

    for (const file of visited) {
      const rel = toPosix(relative(WEB_SRC_ROOT, file))
      const rule = FORBIDDEN_INTERNAL_PREFIXES.find((entry) =>
        entry.prefix.endsWith("/") ? rel.startsWith(entry.prefix) : rel === entry.prefix,
      )
      if (rule) {
        violations.push(`${traceChain(file)}\n  Reason: ${rule.reason}`)
      }
    }

    expect(violations, `Forbidden internal module leak(s) into '/':\n${violations.join("\n")}`).toEqual([])
  })

  it(`keeps static internal module count for '/' within ${MAX_STATIC_INTERNAL_MODULES} modules`, () => {
    const { visited } = getDefaultLandingGraph()
    expect(
      visited.size,
      `Static reachable internal modules for '/' grew to ${visited.size} (limit: ${MAX_STATIC_INTERNAL_MODULES}). Check new eager imports in app/layout.tsx or components/home/.`,
    ).toBeLessThanOrEqual(MAX_STATIC_INTERNAL_MODULES)
  })

  it("forbids static JSON imports inside 'use client' modules reachable from `/` (PR #2963)", () => {
    const { clientJsonHits, traceChain } = getDefaultLandingGraph()
    const violations = [...clientJsonHits.entries()].map(
      ([jsonFile, importer]) =>
        `${traceChain(importer, toPosix(relative(WEB_SRC_ROOT, jsonFile)), true)}\n`
        + "  Reason: Growing JSON data must stay server-only or behind dynamic import() so `/` initial JS stays small.",
    )
    expect(violations, `Client-bundled static JSON import(s) on '/':\n${violations.join("\n")}`).toEqual([])

    // Fault-red proof: injecting static changelog-summary or lib/community/messages/ into 'use client' landing-page.tsx
    // AND verifying clientParent traces through the 'use client' importer even if a Server entry visited first.
    const landingPagePath = resolve(WEB_SRC_ROOT, "components/home/landing-page.tsx")
    const leakedSource =
      '"use client"\n'
      + 'import { LANDING_RELEASE_ENTRIES } from "@/lib/changelog-summary"\n'
      + 'import { readComposerDraft } from "@/lib/community/messages/composer-draft"\n'
      + "export const leaked = [LANDING_RELEASE_ENTRIES, readComposerDraft]\n"
    const leakedGraph = scanStaticGraph(
      WEB_SRC_ROOT,
      LANDING_ENTRY_FILES,
      new Map([[landingPagePath, leakedSource]]),
    )
    const changelogJson = resolve(WEB_SRC_ROOT, "lib/changelog-summary.json")
    expect([...leakedGraph.clientJsonHits.keys()].map((f) => toPosix(relative(WEB_SRC_ROOT, f)))).toEqual([
      "lib/changelog-summary.json",
    ])
    const jsonImporter = leakedGraph.clientJsonHits.get(changelogJson)!
    expect(leakedGraph.traceChain(jsonImporter, "lib/changelog-summary.json", true)).toContain(
      "components/home/landing-page.tsx -> lib/changelog-summary.ts -> lib/changelog-summary.json",
    )
    const leakedMsgModules = [...leakedGraph.visited]
      .map((f) => toPosix(relative(WEB_SRC_ROOT, f)))
      .filter((rel) => rel.startsWith("lib/community/messages/"))
    expect(leakedMsgModules).toContain("lib/community/messages/composer-draft.ts")

    // Verify Server <-> Client import cycles terminate cleanly in traceChain and extensionless .json imports resolve.
    const cycleServer = resolve(WEB_SRC_ROOT, "app/(home)/page.tsx")
    const cycleClient = resolve(WEB_SRC_ROOT, "components/home/landing-page.tsx")
    const cycleGraph = scanStaticGraph(
      WEB_SRC_ROOT,
      [cycleServer],
      new Map([
        [cycleServer, 'import { C } from "@/components/home/landing-page"\nexport default C\n'],
        [
          cycleClient,
          '"use client"\nimport S from "@/app/(home)/page"\n'
            + 'import data from "@/lib/changelog-summary.json"\nexport const C = [S, data]\n',
        ],
      ]),
    )
    expect(cycleGraph.traceChain(cycleClient, "lib/changelog-summary.json", true)).toBe(
      "app/(home)/page.tsx -> components/home/landing-page.tsx -> lib/changelog-summary.json",
    )
    expect(resolveInternalFile(WEB_SRC_ROOT, cycleClient, "@/lib/changelog-summary.json")).toBe(changelogJson)
    const extlessJson = resolveInternalFile(WEB_SRC_ROOT, cycleClient, "@/lib/changelog-summary")
    expect(extlessJson).toBe(resolve(WEB_SRC_ROOT, "lib/changelog-summary.ts"))
  })
})
