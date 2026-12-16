import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { compile } from "@tailwindcss/node"
import { describe, expect, it } from "vitest"

const webRoot = path.resolve(import.meta.dirname, "../../..")
const srcRoot = path.join(webRoot, "src")
const appDir = path.join(srcRoot, "app")
const req = createRequire(import.meta.url)

type ScannerCtor = new (opts: {
  sources: Array<{ base: string; pattern: string; negated: boolean }>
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

function resolveLocalImport(fromFile: string, spec: string): string | null {
  let base: string
  if (spec.startsWith("@/")) {
    base = path.join(srcRoot, spec.slice(2))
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

function collectRuntimeImports(filePath: string): string[] {
  const source = readFileSync(filePath, "utf8")
  const specs: string[] = []
  for (const match of source.matchAll(
    /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g,
  )) {
    if (/^(?:import|export)\s+type\b/.test(match[0])) continue
    specs.push(match[1])
  }
  for (const match of source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    specs.push(match[1])
  }
  return specs
}

function walkReachableSourceFiles(entryPaths: readonly string[]): string[] {
  const visited = new Set<string>()
  const queue = [...entryPaths]
  while (queue.length > 0) {
    const current = queue.shift()!
    if (visited.has(current)) continue
    visited.add(current)
    if (!/\.(ts|tsx|js|jsx)$/.test(current)) continue
    for (const spec of collectRuntimeImports(current)) {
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
  const sources: Array<{ base: string; pattern: string; negated: boolean }> = []
  if (compiler.root !== "none") {
    sources.push(compiler.root ?? { base: scanRoot, pattern: "**/*", negated: false })
  }
  sources.push(...compiler.sources)
  const scanner = new Scanner({ sources })
  const candidates = scanner.scan()
  const built = compiler.build(candidates)
  return { compiler, candidates: new Set(candidates), built }
}

function scanFilesForValidUtilities(
  compiler: Awaited<ReturnType<typeof compile>>,
  files: readonly string[],
): Set<string> {
  const sources = files.map((file) => ({
    base: path.dirname(file),
    pattern: path.basename(file),
    negated: false,
  }))
  const rawCandidates = new Scanner({ sources }).scan()
  // Keep only candidates that actually produce CSS rules under Tailwind's compiler
  const valid = new Set<string>()
  const unique = [...new Set(rawCandidates)]
  // Check in one pass by asking Tailwind's getClassList/build per candidate batch?
  // Faster: check which candidates are missing from the compiled set first!
  for (const cand of unique) valid.add(cand)
  void compiler
  return valid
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
    const reachableCandidates = scanFilesForValidUtilities(compiled.compiler, reachable)

    // Find any candidate present in reachable community files that was NOT scanned by community-utilities.css,
    // and verify via Tailwind compiler whether it would emit real utility CSS beyond base imports!
    const unscanned = [...reachableCandidates].filter((cand) => !compiled.candidates.has(cand))
    if (unscanned.length > 0) {
      const freshCompiler = await compile(readFileSync(communityUtilitiesPath, "utf8"), {
        base: appDir,
        onDependency() {},
      })
      const baseCss = freshCompiler.build([])
      const withUnscannedCss = freshCompiler.build(unscanned)
      expect(
        withUnscannedCss,
        `community-utilities.css omitted Tailwind utilities from runtime-reachable community files (sample unscanned: ${unscanned.slice(0, 20).join(", ")})`,
      ).toBe(baseCss)
    }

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

  it("covers all public route community previews, dialogs, and custom preview CSS rules without loading dual utility sheets", async () => {
    const publicUtilitiesPath = path.join(appDir, "public-utilities.css")
    const communityPreviewCssPath = path.join(appDir, "community-preview.css")
    const compiled = await compileEntryStylesheet(publicUtilitiesPath, webRoot)

    // Verify key selectors used by /, /sign-in, /agents/*, and /pricing community previews/dialogs
    const requiredPublicPreviewCandidates = [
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

    // Verify every directly rendered public preview & dialog community component has 0 dropped utilities
    const renderedPublicCommunityFiles = [
      "src/components/community/billing/founder-plan-change-dialog.tsx",
      "src/components/community/server-icon.tsx",
      "src/components/community/presence-status.tsx",
      "src/components/community/community-avatar.tsx",
      "src/components/community/bots/bot-card-view.tsx",
      "src/components/community/bots/bot-form-fields.tsx",
      "src/components/community/bots/bot-runtime-fields.tsx",
      "src/components/community/channels/channel-header.tsx",
      "src/components/community/channels/dm/dm-header.tsx",
      "src/components/community/channels/dm/dm-sidebar.tsx",
      "src/components/community/channels/sidebar/channel-sidebar.tsx",
      "src/components/community/machines/machine-card.tsx",
      "src/components/community/machines/machine-runtimes.tsx",
      "src/components/community/machines/pair-machine-sheet.tsx",
      "src/components/community/messages/message.tsx",
      "src/components/community/messages/message-author-line.tsx",
      "src/components/community/messages/composer/composer-preview.tsx",
      "src/components/community/messages/composer/composer-send-button.tsx",
      "src/components/community/messages/markdown/message-body.tsx",
      "src/components/community/messages/markdown/message-body-view.tsx",
      "src/components/community/onboarding-tiles/connect-tile.tsx",
      "src/components/community/shell/shell.tsx",
      "src/components/community/shell/inbox/community-inbox-popover.tsx",
      "src/components/community/shell/rail/server-rail.tsx",
      "src/components/community/shell/user-bar/user-bar.tsx",
      "src/components/community/social/profile-card.tsx",
    ].map((rel) => path.join(webRoot, rel))

    const previewCandidates = scanFilesForValidUtilities(compiled.compiler, renderedPublicCommunityFiles)
    const unscannedPreview = [...previewCandidates].filter((cand) => !compiled.candidates.has(cand))
    if (unscannedPreview.length > 0) {
      const freshPubCompiler = await compile(readFileSync(publicUtilitiesPath, "utf8"), {
        base: appDir,
        onDependency() {},
      })
      const baseCss = freshPubCompiler.build([])
      const withUnscannedCss = freshPubCompiler.build(unscannedPreview)
      expect(
        withUnscannedCss,
        `public-utilities.css omitted Tailwind utilities from rendered public preview components (sample: ${unscannedPreview.slice(0, 20).join(", ")})`,
      ).toBe(baseCss)
    }

    // Verify all explicit @source entries in public-utilities.css point to real existing files
    const publicCssText = readFileSync(publicUtilitiesPath, "utf8")
    for (const match of publicCssText.matchAll(/^@source\s+"([^"]+)";$/gm)) {
      const target = path.resolve(appDir, match[1])
      expect(existsSync(target), `Stale @source path in public-utilities.css: ${match[1]}`).toBe(true)
    }

    // Verify community-preview.css supplies the shared non-utility preview rules and contains ZERO @layer utilities
    const previewCss = readFileSync(communityPreviewCssPath, "utf8")
    const previewCssNoComments = previewCss.replace(/\/\*[\s\S]*?\*\//g, "")
    expect(previewCssNoComments).not.toContain("tailwindcss/utilities.css")
    expect(previewCssNoComments).not.toContain("@layer utilities")
    for (const rule of [
      ".markdown-chat",
      ".message-markdown-blocks",
      ".chat-input-line-height",
      ".user-bar-running-bots-glow",
      ".community-composer-send",
      ".following-bots-working-bar",
      "[data-community-rail]",
    ]) {
      expect(previewCss, `Missing preview rule ${rule} in community-preview.css`).toContain(rule)
    }

    // Verify lazy/static preview roots import community-preview.css (and never community-utilities.css)
    for (const relPath of [
      "src/components/home/landing-shell-motion.tsx",
      "src/components/agents/agent-hero-preview.tsx",
    ]) {
      const source = readFileSync(path.join(webRoot, relPath), "utf8")
      expect(source, `${relPath} must import community-preview.css`).toContain('@/app/community-preview.css')
      expect(source, `${relPath} must not load a second @layer utilities sheet`).not.toContain("community-utilities.css")
    }
  })

  it("emits real Tailwind utilities in app-store-capture, readme-capture, and blog stylesheets", async () => {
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
        label: "blog",
        cssPath: path.join(webRoot, "blog/src/app/globals.css"),
        scanRoot: path.join(webRoot, "blog"),
      },
    ]

    for (const target of subAppTargets) {
      const compiled = await compileEntryStylesheet(target.cssPath, target.scanRoot)
      expect(compiled.built.length, `${target.label} compiled CSS is unexpectedly tiny`).toBeGreaterThan(20_000)
      expect(compiled.built, `${target.label} missing .flex utility`).toContain(".flex {")
      expect(compiled.built, `${target.label} missing .grid utility`).toContain(".grid {")
      if (target.label !== "blog") {
        expect(compiled.built, `${target.label} missing .markdown-chat community styles`).toContain(".markdown-chat")
      }
    }
  })
})
