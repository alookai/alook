import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import {
  COMMUNITY_BUILD_BUDGET,
  assertCommunityBuildBudget,
  measureCommunityBuildOutput,
} from "./verify-community-budget"

const tempDirs: string[] = []

function createMockCommunityNextDir(args: {
  html?: string
  chunks?: Record<string, string>
  manifestChunks?: string[]
}): string {
  const dir = mkdtempSync(join(tmpdir(), "community-budget-"))
  tempDirs.push(dir)
  mkdirSync(join(dir, "server/app/c/me"), { recursive: true })
  mkdirSync(join(dir, "static/chunks"), { recursive: true })

  const html = args.html ?? `<!doctype html><html><head>
    <link rel="stylesheet" href="/_next/static/chunks/community.css"/>
  </head><body><script src="/_next/static/chunks/c-shell.js"></script></body></html>`

  for (const rel of [
    "server/app/c.html",
    "server/app/c/me.html",
    "server/app/c/me/bots.html",
    "server/app/c/me/machines.html",
  ]) {
    writeFileSync(join(dir, rel), html, "utf8")
  }

  for (const [name, body] of Object.entries(
    args.chunks ?? {
      "community.css": "body{margin:0}",
      "c-shell.js": `function boot(a){return a.A(605205).then(m=>m.CommunityAuthenticatedEntry)} const m=[605205,a=>{a.v(b=>Promise.all(["static/chunks/w2-clean.js"].map(b)).then(()=>a(1)))}];`,
      "w2-clean.js": "console.log('community wave 2')",
    },
  )) {
    writeFileSync(join(dir, "static/chunks", name), body, "utf8")
  }

  const manifestList = (args.manifestChunks ?? ["c-shell.js"])
    .map((chunk) => `"static/chunks/${chunk}"`)
    .join(",")
  const manifestBody = `globalThis.__RSC_MANIFEST={"/c/page":{clientModules:{a:{chunks:[${manifestList}]}}}};`
  writeFileSync(join(dir, "server/app/c/page_client-reference-manifest.js"), manifestBody, "utf8")

  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("verify-community-budget", () => {
  it("passes for clean prerendered /c routes and client-reference manifests within budget", () => {
    const nextDir = createMockCommunityNextDir({})
    const metrics = measureCommunityBuildOutput(nextDir)

    expect(metrics.routes).toHaveLength(4)
    expect(metrics.routes[0].jsChunkCount).toBe(1)
    expect(metrics.routes[0].cssFileCount).toBe(1)
    expect(metrics.clientManifests).toHaveLength(1)
    expect(() => assertCommunityBuildBudget(metrics)).not.toThrow()
  })

  it("rejects lazy-only heavy vendor leaks (pdfjs-dist, emoji-mart, mermaid, @shikijs) in initial /c JS", () => {
    const nextDir = createMockCommunityNextDir({
      chunks: {
        "community.css": "body{margin:0}",
        "c-shell.js": "const a = 'pdfjs-dist'; const b = 'emoji-mart';",
      },
    })

    const metrics = measureCommunityBuildOutput(nextDir)
    expect(() => assertCommunityBuildBudget(metrics)).toThrow(
      /Lazy-only vendor marker "pdfjs-dist" leaked[\s\S]*Lazy-only vendor marker "emoji-mart" leaked/,
    )
  })

  it("rejects oversized initial JS total, single chunk ceiling, CSS total, and client-reference manifest size", () => {
    const nextDir = createMockCommunityNextDir({
      chunks: {
        "community.css": "a".repeat(250),
        "c-shell.js": "b".repeat(500),
      },
    })

    const metrics = measureCommunityBuildOutput(nextDir)
    expect(() =>
      assertCommunityBuildBudget(metrics, {
        ...COMMUNITY_BUILD_BUDGET,
        maxJsRawBytes: 200,
        maxSingleJsChunkRawBytes: 150,
        maxCssRawBytes: 100,
        maxClientManifestJsRawBytes: 200,
      }),
    ).toThrow(
      /Initial JS raw size[\s\S]*Largest initial JS chunk c-shell\.js[\s\S]*Initial CSS raw size[\s\S]*Client-reference manifest JS raw size/,
    )
  })

  it("parses prefix-deduplicated Next 16.5 client-reference manifests and fails closed on 0 JS chunks", () => {
    const nextDir = createMockCommunityNextDir({
      chunks: {
        "community.css": "body{margin:0}",
        "c-shell.js": "console.log('community')",
        "c-extra.js": "console.log('extra')",
      },
    })
    const dedupManifest = `(() => {
      const p0 = "/_next/static/chunks/", p2 = "static/chunks/";
      const s = [p0+"c-shell.js", p2+"c-extra.js"];
      globalThis.__RSC_MANIFEST = { "/c/page": { clientModules: { a: { chunks: s } } } };
    })();`
    writeFileSync(join(nextDir, "server/app/c/page_client-reference-manifest.js"), dedupManifest, "utf8")

    const metrics = measureCommunityBuildOutput(nextDir)
    expect(metrics.clientManifests).toHaveLength(1)
    expect(metrics.clientManifests[0].jsChunkCount).toBe(2)

    writeFileSync(
      join(nextDir, "server/app/c/page_client-reference-manifest.js"),
      `(() => { globalThis.__RSC_MANIFEST = { "/c/page": {} }; })();`,
      "utf8",
    )
    expect(() => measureCommunityBuildOutput(nextDir)).toThrow(/client-reference manifest yielded 0 JS chunks/)
  })

  it.each([
    ["block", "m=>{return{Component:m.CommunityAuthenticatedEntry}}"],
    ["projection", "m=>m.CommunityAuthenticatedEntry"],
  ])("rejects drizzle-orm and SQLiteTable leaks in Wave 1 and Wave 2 with a %s callback", (_, callback) => {
    const wave1WithDrizzle = createMockCommunityNextDir({
      chunks: {
        "community.css": "body{margin:0}",
        "c-shell.js": "const tracer = getTracer('drizzle-orm', '0.45.4');",
      },
    })
    expect(() => assertCommunityBuildBudget(measureCommunityBuildOutput(wave1WithDrizzle))).toThrow(
      /Lazy-only vendor marker "drizzle-orm" leaked into initial JS chunk c-shell\.js/,
    )

    const wave2WithDrizzle = createMockCommunityNextDir({
      chunks: {
        "community.css": "body{margin:0}",
        "c-shell.js": `function boot(a){return a.A(605205).then(${callback})} const m=[605205,a=>{a.v(b=>Promise.all(["static/chunks/w2-clean.js","static/chunks/w2-db.js"].map(b)).then(()=>a(1)))}];`,
        "w2-clean.js": "console.log('clean')",
        "w2-db.js": "const a = 'drizzle-orm'; const b = 'SQLiteTable'; const c = 'IN_HEAD_NO_SCRIPT';",
      },
    })
    const metrics = measureCommunityBuildOutput(wave2WithDrizzle)
    expect(metrics.authenticatedEntry?.jsChunkCount).toBe(2)
    expect(() => assertCommunityBuildBudget(metrics)).toThrow(
      /Forbidden vendor\/server marker "drizzle-orm" leaked into Wave 2 JS chunk w2-db\.js[\s\S]*Forbidden vendor\/server marker "SQLiteTable" leaked into Wave 2 JS chunk w2-db\.js[\s\S]*Forbidden vendor\/server marker "IN_HEAD_NO_SCRIPT" leaked into Wave 2 JS chunk w2-db\.js/,
    )

    const wave2Clean = createMockCommunityNextDir({
      chunks: {
        "community.css": "body{margin:0}",
        "c-shell.js": `function boot(a){return a.A(605205).then(${callback})} const m=[605205,a=>{a.v(b=>Promise.all(["static/chunks/w2-clean.js"].map(b)).then(()=>a(1)))}];`,
        "w2-clean.js": "console.log('clean authenticated entry')",
      },
    })
    const cleanMetrics = measureCommunityBuildOutput(wave2Clean)
    expect(cleanMetrics.authenticatedEntry?.jsChunkCount).toBe(1)
    expect(() => assertCommunityBuildBudget(cleanMetrics)).not.toThrow()
  })

  it("rejects oversized Wave 2 JS chunk count, raw size, gzip size, and mermaidAPI/katex leaks", () => {
    const wave2Oversized = createMockCommunityNextDir({
      chunks: {
        "community.css": "body{margin:0}",
        "c-shell.js": `function boot(a){return a.A(605205).then(m=>m.CommunityAuthenticatedEntry)} const m=[605205,a=>{a.v(b=>Promise.all(["static/chunks/w2-a.js","static/chunks/w2-b.js"].map(b)).then(()=>a(1)))}];`,
        "w2-a.js": `export const a = "${Array.from({ length: 120 }, (_, i) => `k${i}_${(i * 7919) % 997}`).join("")}";`,
        "w2-b.js": "export const b = 'ok';",
      },
    })
    const oversizedMetrics = measureCommunityBuildOutput(wave2Oversized)
    expect(oversizedMetrics.authenticatedEntry?.jsChunkCount).toBe(2)
    expect(() =>
      assertCommunityBuildBudget(oversizedMetrics, {
        ...COMMUNITY_BUILD_BUDGET,
        maxAuthenticatedEntryJsChunkCount: 1,
        maxAuthenticatedEntryJsRawBytes: 200,
        maxAuthenticatedEntryJsGzipBytes: 100,
      }),
    ).toThrow(
      /Wave 2 JS chunk count 2 exceeds 1[\s\S]*Wave 2 JS raw size[\s\S]*Wave 2 JS gzip size/,
    )

    const wave2VendorLeak = createMockCommunityNextDir({
      chunks: {
        "community.css": "body{margin:0}",
        "c-shell.js": `function boot(a){return a.A(605205).then(m=>m.CommunityAuthenticatedEntry)} const m=[605205,a=>{a.v(b=>Promise.all(["static/chunks/w2-vendor.js"].map(b)).then(()=>a(1)))}];`,
        "w2-vendor.js":
          "const m = globalThis.mermaidAPI; const h = 'katex-html'; const e = 'KaTeX parse error';",
      },
    })
    const vendorMetrics = measureCommunityBuildOutput(wave2VendorLeak)
    expect(() => assertCommunityBuildBudget(vendorMetrics)).toThrow(
      new RegExp(
        [
          'Forbidden vendor\\/server marker "mermaidAPI" leaked into Wave 2 JS chunk w2-vendor\\.js',
          'Forbidden vendor\\/server marker "katex-html" leaked into Wave 2 JS chunk w2-vendor\\.js',
          'Forbidden vendor\\/server marker "KaTeX parse error" leaked into Wave 2 JS chunk w2-vendor\\.js',
        ].join("[\\s\\S]*"),
      ),
    )

    // Streamdown core's remend optionKey and table-copy ".katex-mathml" DOM selector must not
    // false-positive when KaTeX's rendering engine markers are absent.
    const wave2BenignRemend = createMockCommunityNextDir({
      chunks: {
        "community.css": "body{margin:0}",
        "c-shell.js": `function boot(a){return a.A(605205).then(m=>m.CommunityAuthenticatedEntry)} const m=[605205,a=>{a.v(b=>Promise.all(["static/chunks/w2-remend.js"].map(b)).then(()=>a(1)))}];`,
        "w2-remend.js": [
          'const remend = { optionKey: "katex", name: "inlineKatex" };',
          'const sel = \':scope > .katex-mathml annotation[encoding="application/x-tex"]\';',
        ].join(" "),
      },
    })
    expect(() => assertCommunityBuildBudget(measureCommunityBuildOutput(wave2BenignRemend))).not.toThrow()
  })

  it("fails closed when Wave 2 authenticated entry assets cannot be extracted unless explicitly opted out", () => {
    const missingWave2 = createMockCommunityNextDir({
      chunks: {
        "community.css": "body{margin:0}",
        "c-shell.js": "console.log('renamed entry with no wave 2 loader')",
      },
    })
    const metrics = measureCommunityBuildOutput(missingWave2)
    expect(metrics.authenticatedEntry).toBeNull()
    expect(() => assertCommunityBuildBudget(metrics)).toThrow(
      /Wave 2 authenticated entry assets could not be extracted \(0 chunks found\); failing closed/,
    )
    expect(() =>
      assertCommunityBuildBudget(metrics, {
        ...COMMUNITY_BUILD_BUDGET,
        allowMissingAuthenticatedEntry: true,
      }),
    ).not.toThrow()
  })
})
