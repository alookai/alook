import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { compile } from "@tailwindcss/node"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { parseTsFixture } from "./ts-scan-utils"

const webRoot = path.resolve(import.meta.dirname, "../../..")
const srcRoot = path.join(webRoot, "src")
const appDir = path.join(srcRoot, "app")
const blogRoot = path.join(webRoot, "blog")
const blogSrcRoot = path.join(blogRoot, "src")
const blogAppDir = path.join(blogSrcRoot, "app")
const req = createRequire(import.meta.url)

type ScannerCtor = new (opts: {
  sources: Array<{ base: string; pattern: string; negated?: boolean }>
}) => { scan: () => string[] }

const { Scanner } = req(
  req.resolve("@tailwindcss/oxide", { paths: [req.resolve("@tailwindcss/postcss")] }),
) as { Scanner: ScannerCtor }

function listTsFiles(dir: string): string[] {
  const results: string[] = []
  if (!existsSync(dir)) return results
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...listTsFiles(full))
    } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.includes(".test.")) {
      results.push(full)
    }
  }
  return results
}

function listPublicAppFiles(): string[] {
  const excludedTopDirs = new Set(["c", "demo", "brand-visual", "(public-community)", "api", "tools"])
  const results: string[] = []
  for (const entry of readdirSync(appDir, { withFileTypes: true })) {
    const full = path.join(appDir, entry.name)
    if (entry.isDirectory()) {
      if (excludedTopDirs.has(entry.name)) continue
      results.push(...listTsFiles(full))
    } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.includes(".test.")) {
      results.push(full)
    }
  }
  return results
}

function resolveLocalImport(fromFile: string, spec: string): string | null {
  let base: string
  if (spec.startsWith("@/")) {
    base = path.join(srcRoot, spec.slice(2))
  } else if (spec.startsWith("@blog/")) {
    base = path.join(blogSrcRoot, spec.slice(6))
  } else if (spec.startsWith(".")) {
    base = path.resolve(path.dirname(fromFile), spec)
  } else {
    return null
  }
  for (const ext of ["", ".ts", ".tsx", ".js", ".jsx", "/index.ts", "/index.tsx"]) {
    const candidate = base + ext
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return null
}

function collectRuntimeImports(filePath: string, includeDynamic = true): string[] {
  const source = readFileSync(filePath, "utf8")
  const specs: string[] = []
  for (const match of source.matchAll(
    /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g,
  )) {
    if (/^(?:import|export)\s+type\b/.test(match[0])) continue
    specs.push(match[1])
  }
  if (includeDynamic) {
    for (const match of source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) {
      specs.push(match[1])
    }
  }
  return specs
}

function walkReachableSourceFiles(
  entryPaths: readonly string[],
  options?: { skipDynamicInsidePrefix?: string },
): string[] {
  const visited = new Set<string>()
  const queue = [...entryPaths]
  while (queue.length > 0) {
    const current = queue.shift()!
    if (visited.has(current)) continue
    visited.add(current)
    if (!/\.(ts|tsx|js|jsx)$/.test(current)) continue
    const includeDynamic =
      !options?.skipDynamicInsidePrefix || !current.startsWith(options.skipDynamicInsidePrefix)
    for (const spec of collectRuntimeImports(current, includeDynamic)) {
      const target = resolveLocalImport(current, spec)
      if (target && !visited.has(target)) queue.push(target)
    }
  }
  return [...visited].filter((file) => /\.(ts|tsx)$/.test(file) && !file.includes(".test."))
}

async function compileEntryStylesheet(cssPath: string, scanRoot: string) {
  const source = readFileSync(cssPath, "utf8")
  const compiler = await compile(source, {
    base: path.dirname(cssPath),
    onDependency() {},
  })
  const sources: Array<{ base: string; pattern: string; negated?: boolean }> = []
  if (compiler.root !== "none") {
    sources.push(compiler.root ?? { base: scanRoot, pattern: "**/*", negated: false })
  }
  sources.push(...compiler.sources)
  const scanner = new Scanner({ sources })
  const candidates = scanner.scan()
  const built = compiler.build(candidates)
  return { compiler, candidates: new Set(candidates), built }
}

function scanFilesForCandidates(files: readonly string[]): Set<string> {
  const sources = files.map((file) => ({
    base: path.dirname(file),
    pattern: path.basename(file),
    negated: false,
  }))
  return new Set(new Scanner({ sources }).scan())
}

async function expectZeroUnscannedUtilities(
  cssPath: string,
  compiled: { candidates: Set<string> },
  files: readonly string[],
  label: string,
) {
  const unscanned = [...scanFilesForCandidates(files)].filter(
    (cand) => !compiled.candidates.has(cand),
  )
  if (unscanned.length === 0) return
  const freshCompiler = await compile(readFileSync(cssPath, "utf8"), {
    base: path.dirname(cssPath),
    onDependency() {},
  })
  const baseCss = freshCompiler.build([])
  const withUnscannedCss = freshCompiler.build(unscanned)
  expect(
    withUnscannedCss,
    `${label} omitted Tailwind utilities from runtime-reachable files (sample unscanned: ${unscanned.slice(0, 20).join(", ")})`,
  ).toBe(baseCss)
}

function expectValidExplicitSources(cssPath: string) {
  const cssDir = path.dirname(cssPath)
  const cssText = readFileSync(cssPath, "utf8")
  for (const match of cssText.matchAll(/^@source\s+"([^"]+)";$/gm)) {
    const pattern = match[1]!
    if (pattern.includes("*")) continue
    const target = path.resolve(cssDir, pattern)
    expect(existsSync(target), `Stale @source path in ${path.relative(webRoot, cssPath)}: ${pattern}`).toBe(true)
  }
}

function expectNoPublicLeakage(cssText: string, label: string) {
  for (const forbidden of [".tiptap", ".ProseMirror", "ma-shan-zheng"]) {
    expect(cssText, `${label} must not leak ${forbidden}`).not.toContain(forbidden)
  }
}

describe("Tailwind v4 @source coverage contract", () => {
  it("covers 100% of runtime files imported by /c, /demo, /brand-visual, /c/invite-shell, and root layout in community-utilities.css", async () => {
    const communityUtilitiesPath = path.join(appDir, "community-utilities.css")
    const compiled = await compileEntryStylesheet(communityUtilitiesPath, webRoot)

    const communityEntries = [
      path.join(appDir, "layout.tsx"),
      ...listTsFiles(path.join(appDir, "c")),
      ...listTsFiles(path.join(appDir, "demo")),
      ...listTsFiles(path.join(appDir, "brand-visual")),
      ...listTsFiles(path.join(appDir, "(public-community)")),
    ]
    const reachable = walkReachableSourceFiles(communityEntries)
    await expectZeroUnscannedUtilities(
      communityUtilitiesPath,
      compiled,
      reachable,
      "community-utilities.css",
    )

    // Spot-check all 7 previously omitted surfaces so they can never silently disappear
    const requiredCommunityCandidates = [
      "antialiased", // app/layout.tsx
      "[&>svg]:block", // components/avatar + remote-image
      "[&>svg]:size-full", // components/avatar + remote-image
      "w-11.5", // components/desktop-chrome
      "left-7.25", // components/runtime/analytics-consent.tsx
      "scroll-mt-24", // components/privacy + terms (imported by user-settings.tsx)
      "!visible", // components/home/landing-shell-bot-annotation.tsx + remote-image
    ]
    for (const candidate of requiredCommunityCandidates) {
      expect(compiled.candidates.has(candidate), `Missing community utility: ${candidate}`).toBe(true)
    }
  })

  it("covers all statically reachable public route community components without dual utility sheets or leakage", async () => {
    const publicUtilitiesPath = path.join(appDir, "public-utilities.css")
    const communityPreviewCssPath = path.join(appDir, "community-preview.css")
    const compiled = await compileEntryStylesheet(publicUtilitiesPath, webRoot)

    // Spot-check key selectors used by /, /sign-in, /agents/*, /pricing, and public .chat-composer mockups
    const requiredPublicPreviewCandidates = [
      "pl-12", // composer-view.tsx (.chat-composer left button clearance)
      "pr-16", // composer-view.tsx (.chat-composer right action clearance)
      "sm:pr-14", // composer-view.tsx
      "left-2", // composer-view.tsx (+ button positioning)
      "pl-(--community-composer-inline-start)", // composer-view.tsx
      "pr-(--community-composer-inline-end)", // composer-view.tsx
      "after:content-[attr(data-initial)]", // server-icon.tsx
      "[-webkit-text-stroke:0.5px_currentColor]", // server-icon.tsx
      "text-white", // server-icon.tsx
      "bg-status-online", // presence-status.tsx / dm-sidebar.tsx / profile-card.tsx
      "bg-status-offline", // presence-status.tsx / machine-card.tsx
      "-mt-10", // profile-card.tsx
      "-mt-8", // profile-card.tsx
      "bg-(--app-bg)", // shell.tsx
      "bg-sidebar-accent", // channel-sidebar.tsx / dm-sidebar.tsx
      "dark:bg-popover", // community preview surfaces
      "@container/user-bar", // user-bar.tsx
      "@container/sidebar-list", // channel-sidebar.tsx
      "sm:max-w-md", // founder-plan-change-dialog.tsx (/pricing)
    ]
    for (const candidate of requiredPublicPreviewCandidates) {
      expect(compiled.candidates.has(candidate), `Missing public preview utility: ${candidate}`).toBe(true)
    }
    for (const cssSnippet of [
      ".pl-12 {",
      ".pr-16 {",
      ".sm\\:pr-14 {",
      ".left-2 {",
      "padding-left: var(--community-composer-inline-start);",
      "padding-right: var(--community-composer-inline-end);",
    ]) {
      expect(compiled.built, `Compiled public-utilities.css missing ${cssSnippet}`).toContain(cssSnippet)
    }
    expectNoPublicLeakage(compiled.built, "public-utilities.css")

    // Auto-walk ALL public routes into src/components/community/** so transitive children
    // like composer-view.tsx can never be silently dropped again. Dynamic imports inside
    // components/community/ (authenticated overlay/route prefetches) are excluded.
    const communityRoot = path.join(srcRoot, "components/community") + path.sep
    const reachablePublicCommunityFiles = walkReachableSourceFiles(listPublicAppFiles(), {
      skipDynamicInsidePrefix: communityRoot,
    }).filter((file) => file.startsWith(communityRoot))
    expect(reachablePublicCommunityFiles.length).toBeGreaterThan(25)
    expect(
      reachablePublicCommunityFiles.some((file) => file.endsWith("composer/composer-view.tsx")),
      "Public route walk must reach composer-view.tsx",
    ).toBe(true)

    await expectZeroUnscannedUtilities(
      publicUtilitiesPath,
      compiled,
      reachablePublicCommunityFiles,
      "public-utilities.css",
    )
    expectValidExplicitSources(publicUtilitiesPath)

    // Verify community-preview.css supplies shared non-utility preview rules with ZERO @layer utilities or leakage
    const previewCss = readFileSync(communityPreviewCssPath, "utf8")
    const previewCssNoComments = previewCss.replace(/\/\*[\s\S]*?\*\//g, "")
    expect(previewCssNoComments).not.toContain("tailwindcss/utilities.css")
    expect(previewCssNoComments).not.toContain("@layer utilities")
    expectNoPublicLeakage(previewCss, "community-preview.css")
    for (const rule of [
      ".markdown-chat",
      ".chat-input-line-height",
      ".user-bar-running-bots-glow",
      ".community-composer-send",
      ".following-bots-working-bar",
      "[data-community-rail]",
    ]) {
      expect(previewCss, `Missing preview rule ${rule} in community-preview.css`).toContain(rule)
    }
    const globalsCssForBlocks = readFileSync(path.join(appDir, "globals.css"), "utf8")
    expect(globalsCssForBlocks, "globals.css must supply .message-markdown-blocks edge margin resets").toContain(".message-markdown-blocks")
    expect(
      globalsCssForBlocks,
      "globals.css must not set unlayered display: flow-root on .message-markdown-blocks (would tie with bot-mark-sticker -webkit-box)",
    ).not.toMatch(/\.message-markdown-blocks\s*\{[^}]*display:\s*flow-root/)
    const botMarkStickerCss = readFileSync(
      path.join(srcRoot, "components/community/social/bot-mark-sticker.module.css"),
      "utf8",
    )
    expect(botMarkStickerCss).toMatch(/\.noteClamped\s+:global\(\.message-markdown-blocks\)\s*\{[^}]*display:\s*-webkit-box/)
    expect(botMarkStickerCss).toMatch(/\.markedBody\s+:global\(\.message-markdown-blocks\)\s*\{[^}]*display:\s*-webkit-box/)

    // Verify lazy preview root imports community-preview.css (and never community-utilities.css),
    // while decoupled /agents* hero preview imports neither community stylesheet.
    const motionSource = readFileSync(path.join(webRoot, "src/components/home/landing-shell-motion.tsx"), "utf8")
    expect(motionSource, "landing-shell-motion.tsx must import community-preview.css").toContain("@/app/community-preview.css")
    expect(motionSource, "landing-shell-motion.tsx must not load a second @layer utilities sheet").not.toContain("community-utilities.css")
    const agentsPreviewSource = readFileSync(path.join(webRoot, "src/components/agents/agent-hero-preview.tsx"), "utf8")
    expect(agentsPreviewSource, "agent-hero-preview.tsx must stay decoupled from community-preview.css").not.toContain("community-preview.css")
    expect(agentsPreviewSource, "agent-hero-preview.tsx must not load community-utilities.css").not.toContain("community-utilities.css")
  })

  it("isolates /tools Tailwind utilities out of public-utilities.css into tools-utilities.css with 100% coverage", async () => {
    const publicUtilitiesPath = path.join(appDir, "public-utilities.css")
    const toolsUtilitiesPath = path.join(appDir, "tools/tools-utilities.css")
    const toolsLayoutPath = path.join(appDir, "tools/layout.tsx")

    const publicCompiled = await compileEntryStylesheet(publicUtilitiesPath, webRoot)
    const toolsCompiled = await compileEntryStylesheet(toolsUtilitiesPath, webRoot)

    // Verify /tools layout imports public-utilities.css BEFORE tools-utilities.css (never community-utilities.css)
    // so tools-utilities.css always wins cascade order on /tools/* without responsive/variant inversion.
    const toolsLayoutSource = readFileSync(toolsLayoutPath, "utf8")
    const publicImportIdx = toolsLayoutSource.indexOf('@/app/public-utilities.css')
    const toolsImportIdx = toolsLayoutSource.indexOf('@/app/tools/tools-utilities.css')
    expect(publicImportIdx, "tools/layout.tsx must import public-utilities.css first").toBeGreaterThanOrEqual(0)
    expect(toolsImportIdx, "tools/layout.tsx must import tools-utilities.css after public-utilities.css").toBeGreaterThan(publicImportIdx)
    expect(toolsLayoutSource).not.toContain("community-utilities.css")

    // Tools-only utilities must NOT leak into shared public-utilities.css (/ and /sign-in)
    const toolsOnlyCandidates = [
      "max-w-295", // lib/tools/tool-shared.ts (TOOL_CONTAINER_CLASS) & components/tools/tool-page-shell.tsx
      "lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]", // components/tools/tool-page-shell.tsx (TOOL_SPLIT_CLASS)
      "sm:h-118", // components/tools/tool-page-shell.tsx (ToolOutputPanel scroll viewport)
    ]
    for (const candidate of toolsOnlyCandidates) {
      expect(
        publicCompiled.candidates.has(candidate),
        `public-utilities.css must exclude /tools candidate ${candidate}`,
      ).toBe(false)
      expect(
        toolsCompiled.candidates.has(candidate),
        `tools-utilities.css missing /tools candidate ${candidate}`,
      ).toBe(true)
    }
    expect(publicCompiled.built, "public-utilities.css must not emit .max-w-295").not.toContain(".max-w-295")
    expect(publicCompiled.built, "public-utilities.css must not emit minmax(0,26rem)").not.toContain("minmax(0,26rem)")
    expect(toolsCompiled.built, "tools-utilities.css missing .max-w-295").toContain(".max-w-295 {")
    expect(toolsCompiled.built, "tools-utilities.css missing minmax(0,26rem)").toContain("minmax(0,26rem)")

    // 100% of runtime-reachable /tools UI/class files (app/layout.tsx, app/tools/**, components/**, lib/tools/**)
    // must be covered inside tools-utilities.css itself so responsive variants never invert across stylesheets.
    // Dynamic imports inside lib/theme/ (lazy /c theme pack decorations) and pure non-tools hooks/lib modules are excluded.
    const themeLibRoot = path.join(srcRoot, "lib/theme") + path.sep
    const toolsLibRoot = path.join(srcRoot, "lib/tools") + path.sep
    const componentsRoot = path.join(srcRoot, "components") + path.sep
    const animateIconsRoot = path.join(srcRoot, "components/icons/animateicons") + path.sep
    const toolsReachableFiles = walkReachableSourceFiles(
      [path.join(appDir, "layout.tsx"), ...listTsFiles(path.join(appDir, "tools"))],
      { skipDynamicInsidePrefix: themeLibRoot },
    ).filter(
      (file) =>
        file !== path.join(appDir, "fonts.ts") &&
        !file.startsWith(animateIconsRoot) &&
        (file.startsWith(appDir + path.sep) ||
          file.startsWith(componentsRoot) ||
          file.startsWith(toolsLibRoot)),
    )
    await expectZeroUnscannedUtilities(
      toolsUtilitiesPath,
      toolsCompiled,
      toolsReachableFiles,
      "tools-utilities.css",
    )

    expectValidExplicitSources(toolsUtilitiesPath)
    expectNoPublicLeakage(toolsCompiled.built, "tools-utilities.css")
  })

  it("explicitly emits all referenced @theme and Tailwind root tokens in utility-free globals.css", async () => {
    const globalsCssPath = path.join(appDir, "globals.css")
    const globalsCss = readFileSync(globalsCssPath, "utf8")
    const rootBlock = globalsCss.match(/^:root\s*\{[\s\S]*?^\}/m)?.[0] ?? ""

    for (const token of [
      "--spacing:",
      "--font-sans:",
      "--font-mono:",
      "--font-heading:",
      "--font-brand:",
      "--measure-prose:",
      "--radius-sm:",
      "--radius-md:",
      "--radius-lg:",
      "--radius-xl:",
      "--ease-continuity:",
      "--shadow-md:",
    ]) {
      expect(rootBlock, `src/web/src/app/globals.css :root must emit ${token}`).toContain(token)
    }

    // Never apply `text-wrap: pretty` in globals.css: Safari/mobile rebalances
    // short CJK/chat lines early and leaves visible trailing gaps in messages.
    // Scoped editorial prose opts in via its own CSS modules instead.
    const globalsWithoutComments = globalsCss.replace(/\/\*[\s\S]*?\*\//g, "")
    expect(globalsWithoutComments).not.toMatch(/\btext-wrap\s*:\s*pretty\b/)

    // Verify Hero brand wordmark and accent stay wired to live tokens
    const heroSource = readFileSync(path.join(srcRoot, "components/home/hero-section.tsx"), "utf8")
    expect(heroSource).toContain('fontFamily: "var(--font-brand)"')
    expect(heroSource).toContain('color: "var(--tn-blue, #3d67a8)"')

    // Compile globals.css through Tailwind v4 and verify EVERY var(--*) referencing a
    // Tailwind/theme token across src/web/src and src/web/blog/src is emitted in compiled CSS
    const compiledGlobals = await compileEntryStylesheet(globalsCssPath, webRoot)
    const emittedVars = new Set(
      [...compiledGlobals.built.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]!),
    )

    // Next/font variables injected on <html> via next/font/local
    const runtimeInjectedFontVars = new Set([
      "--font-caveat",
      "--font-dm-mono",
      "--font-dm-sans",
      "--font-literata",
      "--font-size",
      "--font-family",
    ])
    const themeTokenPrefix =
      /^--(spacing|font-|radius-|shadow-|ease-|color-|text-|tracking-|leading-|blur-)/

    const scanDirs = [srcRoot, blogSrcRoot]
    const missingThemeVars = new Map<string, string[]>()
    const walkScan = (dir: string) => {
      if (!existsSync(dir)) return
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          if (entry.name === "test") continue
          walkScan(full)
        } else if (/\.(css|ts|tsx)$/.test(entry.name) && !entry.name.includes(".test.")) {
          if (full === path.join(appDir, "tailwind-theme.css")) continue
          const text = readFileSync(full, "utf8")
          for (const match of text.matchAll(/var\((--[a-zA-Z0-9_-]+)(?:\s*,|\s*\))/g)) {
            const token = match[1]!
            if (!themeTokenPrefix.test(token) || runtimeInjectedFontVars.has(token)) continue
            if (!emittedVars.has(token)) {
              const list = missingThemeVars.get(token) ?? []
              list.push(path.relative(webRoot, full))
              missingThemeVars.set(token, list)
            }
          }
        }
      }
    }
    for (const dir of scanDirs) walkScan(dir)

    expect(
      [...missingThemeVars.entries()].map(([token, files]) => `${token} (${files[0]})`),
      "Tailwind/theme custom properties referenced via var(...) must be emitted in compiled globals.css",
    ).toEqual([])
  })

  it("keeps blog-utilities.css and guides-utilities.css single-pass, slim, leak-free, and 100% covered", async () => {
    const blogGlobalsCss = readFileSync(path.join(blogAppDir, "globals.css"), "utf8")
    const blogGlobalsNoComments = blogGlobalsCss.replace(/\/\*[\s\S]*?\*\//g, "")
    expect(blogGlobalsNoComments).not.toContain("tailwindcss/utilities.css")
    expect(blogGlobalsNoComments).not.toContain("@layer utilities")
    expectNoPublicLeakage(blogGlobalsCss, "blog/src/app/globals.css")

    // Verify single-pass layout wiring (no route loads both blog-utilities.css and guides-utilities.css)
    for (const rel of ["blog/layout.tsx", "not-found.tsx"]) {
      const src = readFileSync(path.join(blogAppDir, rel), "utf8")
      expect(src, `${rel} must import blog-utilities.css`).toContain("blog-utilities.css")
      expect(src, `${rel} must not import guides-utilities.css`).not.toContain("guides-utilities.css")
    }
    for (const rel of ["tutorials/layout.tsx", "usecases/layout.tsx"]) {
      const src = readFileSync(path.join(blogAppDir, rel), "utf8")
      expect(src, `${rel} must import guides-utilities.css`).toContain("guides-utilities.css")
      expect(src, `${rel} must not import blog-utilities.css`).not.toContain("blog-utilities.css")
    }

    // 1. /blog zone coverage, budget, and leakage check
    const blogUtilitiesPath = path.join(blogAppDir, "blog/blog-utilities.css")
    const blogCompiled = await compileEntryStylesheet(blogUtilitiesPath, blogRoot)
    const blogEntries = [
      path.join(blogAppDir, "layout.tsx"),
      path.join(blogAppDir, "error.tsx"),
      path.join(blogAppDir, "not-found.tsx"),
      path.join(blogRoot, "mdx-components.tsx"),
      ...listTsFiles(path.join(blogAppDir, "blog")),
    ]
    // Non-JSX runtime/config/copy modules whose prose or JS tokens (next/font "normal",
    // WAAPI "ease-in", Array.prototype.filter, prose "top-5"/"running") collide with Tailwind
    // utility names without ever declaring className utilities.
    const nonUtilityBlogReachable = new Set([
      path.join(appDir, "fonts.ts"),
      path.join(srcRoot, "lib/theme/theme-ripple.ts"),
      path.join(srcRoot, "lib/analytics-foundation.ts"),
      path.join(srcRoot, "lib/avatar/theme.ts"),
      path.join(srcRoot, "lib/brand-copy.ts"),
      path.join(srcRoot, "lib/community/navigation/community-route.ts"),
      path.join(srcRoot, "lib/usecases.ts"),
      path.join(blogSrcRoot, "lib/blog/topics.ts"),
    ])
    for (const excludedPath of nonUtilityBlogReachable) {
      expect(
        readFileSync(excludedPath, "utf8"),
        `${path.relative(webRoot, excludedPath)} excluded from blog-utilities.css must not declare className utilities`,
      ).not.toContain("className")
    }
    const blogReachable = walkReachableSourceFiles(blogEntries)
    await expectZeroUnscannedUtilities(
      blogUtilitiesPath,
      blogCompiled,
      blogReachable.filter((file) => !nonUtilityBlogReachable.has(file)),
      "blog-utilities.css",
    )
    expectValidExplicitSources(blogUtilitiesPath)
    expectNoPublicLeakage(blogCompiled.built, "blog-utilities.css")

    // Guard key prose, card, grid, and pill-tray rail utilities
    for (const candidate of [
      "flex",
      "grid",
      "overflow-x-auto",
      "scroll-fade-x",
      "scroll-fade-6",
      "w-max",
      "max-w-5xl",
      "lg:grid-cols-[minmax(0,0.82fr)_minmax(0,1.18fr)]",
    ]) {
      expect(blogCompiled.candidates.has(candidate), `blog-utilities.css missing ${candidate}`).toBe(true)
    }
    // Unminified @tailwindcss/node ceiling (~100 KiB unminified ~= ~63 KiB minified, keeping total /blog CSS < 260 KiB raw)
    expect(
      blogCompiled.built.length,
      `blog-utilities.css grew unexpectedly (${(blogCompiled.built.length / 1024).toFixed(1)} KiB unminified)`,
    ).toBeLessThan(150_000)

    // 2. /tutorials + /usecases zone coverage check
    const guidesUtilitiesPath = path.join(blogAppDir, "guides-utilities.css")
    const guidesCompiled = await compileEntryStylesheet(guidesUtilitiesPath, blogRoot)
    const guidesEntries = [
      path.join(blogAppDir, "layout.tsx"),
      path.join(blogAppDir, "error.tsx"),
      ...listTsFiles(path.join(blogAppDir, "tutorials")),
      ...listTsFiles(path.join(blogAppDir, "usecases")),
    ]
    const guidesReachable = walkReachableSourceFiles(guidesEntries)
    await expectZeroUnscannedUtilities(
      guidesUtilitiesPath,
      guidesCompiled,
      guidesReachable.filter((file) => !nonUtilityBlogReachable.has(file)),
      "guides-utilities.css",
    )
    expectValidExplicitSources(guidesUtilitiesPath)
    expectNoPublicLeakage(guidesCompiled.built, "guides-utilities.css")
    expect(
      guidesCompiled.built.length,
      `guides-utilities.css grew unexpectedly (${(guidesCompiled.built.length / 1024).toFixed(1)} KiB unminified)`,
    ).toBeLessThan(150_000)

    // 3. Blog & guides client JS governance: never pull root @alook/shared barrel or motion-heavy lucide wrapper
    const instrumentation = readFileSync(path.join(blogSrcRoot, "instrumentation-client.ts"), "utf8")
    expect(instrumentation).toContain('"@alook/shared/mode"')
    expect(instrumentation).not.toMatch(/from\s+["']@alook\/shared["']/)

    const blogOwnedFiles = [
      ...blogReachable.filter((file) => file.startsWith(blogRoot)),
      ...guidesReachable.filter((file) => file.startsWith(blogRoot)),
      ...listTsFiles(path.join(blogSrcRoot, "components/blog")),
      ...listTsFiles(path.join(blogSrcRoot, "components/guides")),
    ]
    for (const file of new Set(blogOwnedFiles)) {
      const source = readFileSync(file, "utf8")
      expect(
        source,
        `${path.relative(webRoot, file)} must import from "lucide-react" instead of motion-heavy "@/components/icons/lucide"`,
      ).not.toMatch(/from\s+["']@\/components\/icons\/lucide["']/)
      expect(
        source,
        `${path.relative(webRoot, file)} must use zero-zod @alook/shared/* subpaths, not "@alook/shared"`,
      ).not.toMatch(/from\s+["']@alook\/shared["']/)
    }
  })

  it("emits real Tailwind utilities in app-store-capture, readme-capture, and storybook stylesheets", async () => {
    const subAppTargets = [
      {
        label: "app-store-capture",
        cssPath: path.join(webRoot, "app-store-capture/app/globals.css"),
        scanRoot: path.join(webRoot, "app-store-capture"),
      },
      {
        label: "readme-capture",
        cssPath: path.join(webRoot, "readme-capture/app/globals.css"),
        scanRoot: path.join(webRoot, "readme-capture"),
      },
      {
        label: "storybook",
        cssPath: path.join(webRoot, "../storybook/preview/styles.css"),
        scanRoot: path.join(webRoot, "../storybook"),
      },
    ]

    for (const target of subAppTargets) {
      const compiled = await compileEntryStylesheet(target.cssPath, target.scanRoot)
      expect(compiled.built.length, `${target.label} compiled CSS is unexpectedly tiny`).toBeGreaterThan(20_000)
      expect(compiled.built, `${target.label} missing .flex utility`).toContain(".flex {")
      expect(compiled.built, `${target.label} missing .grid utility`).toContain(".grid {")
      expect(compiled.built, `${target.label} missing .markdown-chat community styles`).toContain(".markdown-chat")
    }
  })

  it("excludes JSON data files from public and community Tailwind utility scans so release notes never bloat CSS", async () => {
    for (const filename of ["public-utilities.css", "community-utilities.css"] as const) {
      const cssPath = path.join(appDir, filename)
      const source = readFileSync(cssPath, "utf8")
      expect(
        source,
        `${filename} must exclude src/web/src/**/*.json from Tailwind scanning`,
      ).toContain('@source not "../**/*.json";')
      expect(
        source,
        `${filename} must exclude src/web/messages from Tailwind scanning`,
      ).toContain('@source not "../../messages";')
      expect(
        source,
        `${filename} must exclude src/web/.cache (Paraglide generated output) from Tailwind scanning`,
      ).toContain('@source not "../../.cache";')
    }
    for (const [label, cssPath] of [
      ["tools-utilities.css", path.join(appDir, "tools/tools-utilities.css")],
      ["blog-utilities.css", path.join(blogAppDir, "blog/blog-utilities.css")],
    ] as const) {
      expect(
        readFileSync(cssPath, "utf8"),
        `${label} must use source(none) so messages/ and .cache/ are never scanned`,
      ).toContain("source(none)")
    }

    const publicCss = readFileSync(path.join(appDir, "public-utilities.css"), "utf8")
    for (const excludedTarget of [
      '@source not "../components/ui/calendar.tsx";',
      '@source not "../components/ui/resizable.tsx";',
      '@source not "../lib/theme/packs";',
    ]) {
      expect(
        publicCss,
        `public-utilities.css must exclude unreachable community target ${excludedTarget}`,
      ).toContain(excludedTarget)
    }

    // Verify changelog.json prose tokens do not leak into public-utilities.css
    const publicCompiled = await compileEntryStylesheet(path.join(appDir, "public-utilities.css"), webRoot)
    const changelogTokens = new Set(
      new Scanner({
        sources: [{ base: path.join(srcRoot, "lib"), pattern: "changelog*.json", negated: false }],
      }).scan(),
    )
    const baselineCss = publicCss.replace('@source not "../**/*.json";\n', "")
    const baselineCompiler = await compile(baselineCss, { base: appDir, onDependency() {} })
    const baselineCandidates = new Set(
      new Scanner({
        sources: [
          { base: webRoot, pattern: "**/*", negated: false },
          ...baselineCompiler.sources.map((s) => ({ base: s.base, pattern: s.pattern, negated: s.negated })),
        ],
      }).scan(),
    )
    const leakedFromChangelog = [...changelogTokens].filter(
      (token) => baselineCandidates.has(token) && !publicCompiled.candidates.has(token),
    )
    expect(
      leakedFromChangelog.length,
      "excluding ../**/*.json must drop changelog prose candidates from public-utilities.css",
    ).toBeGreaterThan(0)
  })

  it("stubs every route *-utilities.css sheet via shared Vite resolveId plugin in Storybook", async () => {
    const storybookRoot = path.resolve(webRoot, "../storybook")
    const pluginModulePath = path.join(storybookRoot, "preview/zone-utilities-alias.ts")
    const expectedEmptyCss = path.join(storybookRoot, "preview/empty.css").replaceAll("\\", "/")

    const { storybookResolveAliases, stubStorybookZoneUtilitiesPlugin } = (await import(
      pathToFileURL(pluginModulePath).href
    )) as {
      storybookResolveAliases: Array<{ find: string; replacement: string }>
      stubStorybookZoneUtilitiesPlugin: () => {
        enforce: string
        resolveId: (id: string, importer?: string) => string | null
      }
    }

    expect(storybookResolveAliases).toEqual([
      { find: "@", replacement: srcRoot },
      { find: "@blog", replacement: blogSrcRoot },
    ])

    const plugin = stubStorybookZoneUtilitiesPlugin()
    expect(plugin.enforce).toBe("pre")

    const utilityImports = [
      "@/app/public-utilities.css",
      "@/app/community-utilities.css",
      "@/app/tools/tools-utilities.css",
      "./blog-utilities.css",
      "./blog/blog-utilities.css",
      "../guides-utilities.css",
      "..\\guides-utilities.css",
    ]
    for (const specifier of utilityImports) {
      expect(plugin.resolveId(specifier), specifier).toBe(expectedEmptyCss)
      expect(plugin.resolveId(`${specifier}?inline`), `${specifier}?inline`).toBe(
        `${expectedEmptyCss}?inline`,
      )
      expect(plugin.resolveId(`${specifier}?t=123`), `${specifier}?t=123`).toBe(
        `${expectedEmptyCss}?t=123`,
      )
    }

    const nonZoneImports = [
      "tailwindcss/utilities.css",
      "@/app/community-globals.css",
      "@/app/community-preview.css",
      "./settings-shell.module.css",
      "node_modules/pkg/foo-utilities.css",
    ]
    for (const specifier of nonZoneImports) {
      expect(plugin.resolveId(specifier), specifier).toBeNull()
    }
    expect(plugin.resolveId("./foo-utilities.css", "/repo/node_modules/pkg/index.js")).toBeNull()

    const configFiles = [
      path.join(storybookRoot, ".storybook/main.ts"),
      path.join(storybookRoot, "vitest.config.ts"),
    ]
    for (const configPath of configFiles) {
      const sf = parseTsFixture(readFileSync(configPath, "utf8"), configPath)
      const importedFromSsot = new Set<string>()
      let callsPlugin = false
      const visit = (node: ts.Node): void => {
        if (
          ts.isImportDeclaration(node)
          && ts.isStringLiteral(node.moduleSpecifier)
          && node.moduleSpecifier.text.endsWith("preview/zone-utilities-alias.ts")
          && node.importClause?.namedBindings
          && ts.isNamedImports(node.importClause.namedBindings)
        ) {
          for (const el of node.importClause.namedBindings.elements) {
            importedFromSsot.add(el.name.text)
          }
        }
        if (
          ts.isCallExpression(node)
          && ts.isIdentifier(node.expression)
          && node.expression.text === "stubStorybookZoneUtilitiesPlugin"
        ) {
          callsPlugin = true
        }
        ts.forEachChild(node, visit)
      }
      visit(sf)
      const relConfig = path.relative(path.resolve(webRoot, "../.."), configPath)
      expect(importedFromSsot.has("stubStorybookZoneUtilitiesPlugin"), relConfig).toBe(true)
      expect(importedFromSsot.has("storybookResolveAliases"), relConfig).toBe(true)
      expect(callsPlugin, `${relConfig} must invoke stubStorybookZoneUtilitiesPlugin()`).toBe(true)
    }

    const stylesCss = readFileSync(path.join(storybookRoot, "preview/styles.css"), "utf8")
    expect(stylesCss).toContain('@source "../../web/blog/src/content/**/*.mdx";')
    expect(stylesCss).toContain('@source "../../web/blog/mdx-components.tsx";')
  })
})
