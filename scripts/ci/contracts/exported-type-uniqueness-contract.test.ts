import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  type ExportedTypeMirrorsManifest,
  type PackageManifestInfo,
  validateExportedTypeUniqueness,
} from "./exported-type-uniqueness-contract"

const root = resolve(import.meta.dirname, "../../..")
const manifest = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../fixtures/exported-type-mirrors.json"), "utf8"),
) as ExportedTypeMirrorsManifest

const emptyManifest: ExportedTypeMirrorsManifest = {
  schemaVersion: 1,
  policy: "exact_standalone_mirrors_only",
  allowedMirrors: {},
}

function makeStandaloneResolver(packages: Record<string, PackageManifestInfo>) {
  return (relFile: string): PackageManifestInfo | null => {
    for (const [prefix, info] of Object.entries(packages)) {
      if (relFile.startsWith(prefix)) return info
    }
    return null
  }
}

describe("exported type uniqueness contract", () => {
  it("keeps repository production exported types unique outside allowlisted standalone mirrors", { timeout: 60_000 }, () => {
    const report = validateExportedTypeUniqueness(root, manifest)
    expect(report.scannedFileCount).toBeGreaterThan(1500)
    expect(report.violations).toEqual([])
    expect(Object.keys(report.duplicates).sort()).toEqual(
      Object.keys(manifest.allowedMirrors).sort(),
    )
  })

  it("flags an unallowlisted duplicate exported type with its declaring file list", () => {
    const report = validateExportedTypeUniqueness(root, emptyManifest, {
      filesOverride: [
        { file: "src/shared/src/a.ts", source: "export type Foo = { id: string }" },
        { file: "src/ws-do/src/b.ts", source: "export interface Foo { id: string }" },
      ],
    })
    expect(report.violations).toEqual([
      'Unallowlisted duplicate exported type "Foo" declared in: src/shared/src/a.ts, src/ws-do/src/b.ts',
    ])
  })

  it("permits type-only re-exports without treating them as duplicate declarations", () => {
    const report = validateExportedTypeUniqueness(root, emptyManifest, {
      filesOverride: [
        { file: "src/shared/src/a.ts", source: "export type Foo = { id: string }" },
        { file: "src/daemon/src/b.ts", source: 'export type { Foo } from "@alook/shared"' },
      ],
    })
    expect(report.violations).toEqual([])
    expect(report.duplicates).toEqual({})
  })

  it("catches alias wrappers that re-declare the same exported type name", () => {
    const report = validateExportedTypeUniqueness(root, emptyManifest, {
      filesOverride: [
        { file: "src/shared/src/a.ts", source: "export type Foo = { id: string }" },
        { file: "src/web/src/b.ts", source: "export type Foo = Shared.Foo" },
      ],
    })
    expect(report.violations).toHaveLength(1)
    expect(report.violations[0]).toContain('Unallowlisted duplicate exported type "Foo"')
  })

  it("rejects adding a third declaring file to an allowlisted mirror", () => {
    const fixtureManifest: ExportedTypeMirrorsManifest = {
      schemaVersion: 1,
      policy: "exact_standalone_mirrors_only",
      allowedMirrors: {
        MirrorType: {
          files: ["src/pkg-a/src/a.ts", "src/pkg-b/src/b.ts"],
          reason: "Standalone packages with zero workspace dependency",
        },
      },
    }
    const report = validateExportedTypeUniqueness(root, fixtureManifest, {
      filesOverride: [
        { file: "src/pkg-a/src/a.ts", source: "export type MirrorType = string" },
        { file: "src/pkg-b/src/b.ts", source: "export type MirrorType = string" },
        { file: "src/pkg-c/src/c.ts", source: "export type MirrorType = string" },
      ],
      packageResolver: makeStandaloneResolver({
        "src/pkg-a/": { root: "src/pkg-a", name: "@alook/pkg-a", dependencyNames: new Set() },
        "src/pkg-b/": { root: "src/pkg-b", name: "@alook/pkg-b", dependencyNames: new Set() },
      }),
    })
    expect(report.violations).toContain(
      'Allowlisted mirror "MirrorType" file list mismatch: expected [src/pkg-a/src/a.ts, src/pkg-b/src/b.ts], actual [src/pkg-a/src/a.ts, src/pkg-b/src/b.ts, src/pkg-c/src/c.ts]',
    )
  })

  it("rejects stale allowlist entries and dependency-connected package mirrors", () => {
    const fixtureManifest: ExportedTypeMirrorsManifest = {
      schemaVersion: 1,
      policy: "exact_standalone_mirrors_only",
      allowedMirrors: {
        StaleType: {
          files: ["src/pkg-a/src/a.ts", "src/pkg-b/src/b.ts"],
          reason: "Standalone packages",
        },
        ConnectedType: {
          files: ["src/pkg-a/src/a.ts", "src/pkg-b/src/b.ts"],
          reason: "Should fail standalone check",
        },
      },
    }
    const report = validateExportedTypeUniqueness(root, fixtureManifest, {
      filesOverride: [
        { file: "src/pkg-a/src/a.ts", source: "export type ConnectedType = string" },
        { file: "src/pkg-b/src/b.ts", source: "export type ConnectedType = string" },
      ],
      packageResolver: makeStandaloneResolver({
        "src/pkg-a/": { root: "src/pkg-a", name: "@alook/pkg-a", dependencyNames: new Set(["@alook/pkg-b"]) },
        "src/pkg-b/": { root: "src/pkg-b", name: "@alook/pkg-b", dependencyNames: new Set() },
      }),
    })
    expect(report.violations.some((msg) => msg.includes('Stale allowlist entry "StaleType"'))).toBe(true)
    expect(report.violations.some((msg) => msg.includes('connects dependent packages'))).toBe(true)
  })
})
