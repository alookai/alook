import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { isSafeDocUrl } from "../../../src/shared/src/community/doc-markdown-ast"
import {
  isPreviewRoutePath,
  isSafeRedirectPath,
  normalizeRedirectPathname,
} from "../../../src/shared/src/lib/safe-redirect"

interface AcceptedBoundaryVector {
  path: string
  expectedNormalizedPathname: string
  layers: number
}

interface RejectedBoundaryVector {
  path: string
  layers: number
}

interface ValidControlVector {
  path: string
  expectedNormalizedPathname: string
}

interface AdversarialUrlFixture {
  maxDecodePasses: number
  rationale: string
  previewBypassPaths: string[]
  apiPreviewBypassPaths: string[]
  publicShareBypassPaths: string[]
  malformedPercentPaths: string[]
  encodedBackslashPaths: string[]
  encodedSlashOpenRedirectPaths: string[]
  rawOpenRedirectPaths: string[]
  decodeLimitBoundary: {
    acceptedAtCap: AcceptedBoundaryVector[]
    rejectedAboveCap: RejectedBoundaryVector[]
  }
  validControlPaths: ValidControlVector[]
}

const FIXTURE_PATH = resolve(import.meta.dirname, "../fixtures/adversarial-url-paths.json")
const fixture: AdversarialUrlFixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8"))

function countPercentDecodeLayers(rawPath: string): number {
  const pathname = new URL(rawPath, "https://alook.invalid").pathname
  let current = pathname
  let layers = 0
  while (layers < 32) {
    const next = decodeURIComponent(current)
    if (next === current) return layers
    current = next
    layers += 1
  }
  throw new Error(`path did not converge within 32 decode passes: ${rawPath}`)
}

describe("cross-language adversarial URL fixture contract", () => {
  it("declares an integer decode-pass cap, rationale, unique non-empty vector groups, and exact cap/cap+1 boundaries", () => {
    expect(Number.isInteger(fixture.maxDecodePasses)).toBe(true)
    expect(fixture.maxDecodePasses).toBeGreaterThanOrEqual(2)
    expect(fixture.rationale.trim().length).toBeGreaterThan(20)

    const listGroups = [
      fixture.previewBypassPaths,
      fixture.apiPreviewBypassPaths,
      fixture.publicShareBypassPaths,
      fixture.malformedPercentPaths,
      fixture.encodedBackslashPaths,
      fixture.encodedSlashOpenRedirectPaths,
      fixture.rawOpenRedirectPaths,
    ]
    for (const group of listGroups) {
      expect(group.length).toBeGreaterThan(0)
      expect(new Set(group).size).toBe(group.length)
    }

    expect(fixture.decodeLimitBoundary.acceptedAtCap.length).toBeGreaterThan(0)
    expect(fixture.decodeLimitBoundary.rejectedAboveCap.length).toBeGreaterThan(0)
    expect(fixture.validControlPaths.length).toBeGreaterThan(0)

    for (const entry of fixture.decodeLimitBoundary.acceptedAtCap) {
      expect(entry.layers, entry.path).toBe(fixture.maxDecodePasses)
      expect(countPercentDecodeLayers(entry.path), entry.path).toBe(fixture.maxDecodePasses)
    }

    const rejectedLayerCounts = fixture.decodeLimitBoundary.rejectedAboveCap.map((entry) => {
      const actualLayers = countPercentDecodeLayers(entry.path)
      expect(actualLayers, entry.path).toBe(entry.layers)
      expect(actualLayers, entry.path).toBeGreaterThan(fixture.maxDecodePasses)
      return actualLayers
    })
    expect(rejectedLayerCounts).toContain(fixture.maxDecodePasses + 1)
  })

  it("enforces every fixture category and decode boundary in safe-redirect.ts", () => {
    for (const path of fixture.previewBypassPaths) {
      const normalized = normalizeRedirectPathname(path)
      expect(normalized === null || isPreviewRoutePath(normalized), path).toBe(true)
    }

    for (const path of [
      ...fixture.malformedPercentPaths,
      ...fixture.encodedBackslashPaths,
      ...fixture.encodedSlashOpenRedirectPaths,
      ...fixture.rawOpenRedirectPaths,
    ]) {
      expect(isSafeRedirectPath(path), path).toBe(false)
      expect(normalizeRedirectPathname(path), path).toBeNull()
    }

    for (const entry of fixture.decodeLimitBoundary.acceptedAtCap) {
      expect(isSafeRedirectPath(entry.path), entry.path).toBe(true)
      expect(normalizeRedirectPathname(entry.path), entry.path).toBe(entry.expectedNormalizedPathname)
    }

    for (const entry of fixture.decodeLimitBoundary.rejectedAboveCap) {
      expect(isSafeRedirectPath(entry.path), entry.path).toBe(false)
      expect(normalizeRedirectPathname(entry.path), entry.path).toBeNull()
    }

    for (const entry of fixture.validControlPaths) {
      expect(isSafeRedirectPath(entry.path), entry.path).toBe(true)
      expect(normalizeRedirectPathname(entry.path), entry.path).toBe(entry.expectedNormalizedPathname)
      expect(isPreviewRoutePath(entry.expectedNormalizedPathname), entry.path).toBe(false)
    }
  })

  it("enforces every fixture category and decode boundary in doc-markdown-ast.ts", () => {
    for (const path of [
      ...fixture.previewBypassPaths,
      ...fixture.apiPreviewBypassPaths,
    ]) {
      expect(isSafeDocUrl(path), path).toBe(false)
      expect(isSafeDocUrl(`https://alook.ai${path}`), `https://alook.ai${path}`).toBe(false)
    }

    for (const path of [
      ...fixture.malformedPercentPaths,
      ...fixture.encodedBackslashPaths,
      ...fixture.encodedSlashOpenRedirectPaths,
      ...fixture.rawOpenRedirectPaths,
    ]) {
      expect(isSafeDocUrl(path), path).toBe(false)
    }

    for (const entry of fixture.decodeLimitBoundary.acceptedAtCap) {
      expect(isSafeDocUrl(entry.path), entry.path).toBe(true)
      expect(isSafeDocUrl(`https://alook.ai${entry.path}`), `https://alook.ai${entry.path}`).toBe(true)
    }

    for (const entry of fixture.decodeLimitBoundary.rejectedAboveCap) {
      expect(isSafeDocUrl(entry.path), entry.path).toBe(false)
      expect(isSafeDocUrl(`https://alook.ai${entry.path}`), `https://alook.ai${entry.path}`).toBe(false)
    }

    for (const entry of fixture.validControlPaths) {
      expect(isSafeDocUrl(entry.path), entry.path).toBe(true)
      expect(isSafeDocUrl(`https://alook.ai${entry.path}`), `https://alook.ai${entry.path}`).toBe(true)
    }
  })
})
