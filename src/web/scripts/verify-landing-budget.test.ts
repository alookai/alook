import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import {
  LANDING_BUILD_BUDGET,
  assertLandingBuildBudget,
  measureLandingBuildOutput,
} from "./verify-landing-budget"

const tempDirs: string[] = []

function createMockNextDir(args: {
  html: string
  chunks?: Record<string, string>
}): string {
  const dir = mkdtempSync(join(tmpdir(), "landing-budget-"))
  tempDirs.push(dir)
  mkdirSync(join(dir, "server/app"), { recursive: true })
  mkdirSync(join(dir, "static/chunks"), { recursive: true })
  writeFileSync(join(dir, "server/app/index.html"), args.html, "utf8")
  for (const [name, body] of Object.entries(args.chunks ?? {})) {
    writeFileSync(join(dir, "static/chunks", name), body, "utf8")
  }
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("verify-landing-budget", () => {
  it("passes for a clean prerendered landing page within budget", () => {
    const nextDir = createMockNextDir({
      html: `<!doctype html><html><head>
        <link rel="preload" href="/landing/typewriter-workspace.webp" as="image" fetchPriority="high"/>
        <link rel="stylesheet" href="/_next/static/chunks/app.css"/>
      </head><body><main>Hero</main><script src="/_next/static/chunks/main.js"></script></body></html>`,
      chunks: {
        "app.css": "body{margin:0}",
        "main.js": "console.log('ok')",
      },
    })

    const metrics = measureLandingBuildOutput(nextDir)
    expect(metrics.jsChunkCount).toBe(1)
    expect(metrics.cssFileCount).toBe(1)
    expect(metrics.hasSsrDemoIframe).toBe(false)
    expect(() => assertLandingBuildBudget(metrics)).not.toThrow()
  })

  it("rejects below-fold usecase comic, footer /alook.svg, and third-party GTM preloads hoisted into <head>", () => {
    const nextDir = createMockNextDir({
      html: `<!doctype html><html><head>
        <link rel="preload" href="/landing/typewriter-workspace.webp" as="image" fetchPriority="high"/>
        <link rel="preload" as="image" href="/usecases/team-bots-daily-updates/hero-20261117-comic.webp"/>
        <link rel="preload" as="image" href="/alook.svg"/>
        <link rel="preload" as="script" href="https://www.googletagmanager.com/gtm.js?id=GTM-56VHCCQZ"/>
      </head><body></body></html>`,
    })

    const metrics = measureLandingBuildOutput(nextDir)
    expect(() => assertLandingBuildBudget(metrics)).toThrow(
      /Forbidden below-fold <head> preload[\s\S]*\/alook\.svg[\s\S]*googletagmanager\.com/,
    )
  })

  it("rejects missing Hero LCP preload and eager SSR /demo iframe", () => {
    const nextDir = createMockNextDir({
      html: `<!doctype html><html><head></head><body><iframe src="/demo"></iframe></body></html>`,
    })

    const metrics = measureLandingBuildOutput(nextDir)
    expect(() => assertLandingBuildBudget(metrics)).toThrow(
      /Missing required <head> preload[\s\S]*SSR HTML eagerly mounts <iframe src="\/demo">/,
    )
  })

  it("rejects oversized initial JS or CSS bundles", () => {
    const nextDir = createMockNextDir({
      html: `<!doctype html><html><head>
        <link rel="preload" href="/landing/typewriter-workspace.webp" as="image" fetchPriority="high"/>
        <link rel="stylesheet" href="/_next/static/chunks/big.css"/>
      </head><body><script src="/_next/static/chunks/big.js"></script></body></html>`,
      chunks: {
        "big.css": "a".repeat(200),
        "big.js": "b".repeat(400),
      },
    })

    const metrics = measureLandingBuildOutput(nextDir)
    expect(() =>
      assertLandingBuildBudget(metrics, {
        ...LANDING_BUILD_BUDGET,
        maxJsRawBytes: 100,
        maxCssRawBytes: 100,
      }),
    ).toThrow(/Initial JS raw size[\s\S]*Initial CSS raw size/)
  })
})
