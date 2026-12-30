import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  MAX_PARTNER_THEME_CONFIG_JSON_BYTES,
  MAX_PARTNER_THEME_DECORATION_OPACITY,
  parsePartnerThemeCatalogEntry,
  verifyRasterAssetMagicBytes,
} from "../../src/shared/src/community/partner-theme-pack"
import {
  PARTNER_SEED_PACK_IDS,
  exportLegacyPartnerPacks,
  renderNerdconfStorybookAssets,
} from "../theme-packs/export-legacy-partners"
import {
  NERDCONF_STORYBOOK_ASSET_KEYS,
  buildNerdconfCatalogEntry,
  buildNerdconfSlotSvgs,
} from "../theme-packs/nerdconf-pack"
import {
  MAX_PARTNER_THEME_ASSET_BYTES,
  buildThemePackUpsertSql,
  buildWranglerPublishCommands,
  hashThemePackAsset,
  parsePublishCliArgs,
  runPublishCli,
  validateThemePackPublishBundle,
} from "../theme-packs/publish"

const VALID_SPEC = {
  id: "partner-tokyo",
  label: "Tokyo Partner",
  description: "Partner theme for Tokyo's launch",
  status: "active" as const,
  sortOrder: 40,
  eligibleServerIds: ["srv_tokyo"],
  now: "2026-12-30T00:00:00.000Z",
  config: {
    schemaVersion: 1 as const,
    tokens: {
      light: {
        "--background": "#f4f3ef",
        "--foreground": "#0b0f2a",
        "--primary": "#2d2de6",
        "--primary-foreground": "#ffffff",
      },
      dark: {
        "--background": "#090b12",
        "--foreground": "#f4f5fb",
        "--primary": "#6372ff",
        "--primary-foreground": "#080a14",
      },
    },
    swatch: {
      light: {
        background: "#f4f3ef",
        sidebar: "#eae8e2",
        primary: "#2d2de6",
        accent: "#e4e3f6",
        foreground: "#0b0f2a",
      },
      dark: {
        background: "#090b12",
        sidebar: "#101322",
        primary: "#6372ff",
        accent: "#1c2240",
        foreground: "#f4f5fb",
      },
    },
    decoration: {
      sidebar: { type: "none" as const },
    },
  },
}

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
])
const AVIF_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66,
])

describe("partner theme pack publish CLI helpers", () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("validates bundle specs, enforces WCAG AA contrast, and builds idempotent SQL with escaping", () => {
    const validated = validateThemePackPublishBundle(VALID_SPEC)
    expect(validated.id).toBe("partner-tokyo")
    expect(validated.eligibleServerIdsJson).toBe('["srv_tokyo"]')

    const sql = buildThemePackUpsertSql(validated)
    expect(sql).toContain("INSERT INTO partner_theme_packs")
    expect(sql).toContain("ON CONFLICT(id) DO UPDATE SET")
    expect(sql).toContain("version = partner_theme_packs.version + 1")
    expect(sql).toContain("Tokyo''s launch")

    const globalSpec = { ...VALID_SPEC, eligibleServerIds: null }
    const globalSql = buildThemePackUpsertSql(validateThemePackPublishBundle(globalSpec))
    expect(globalSql).toContain("NULL,\n  1,")

    // Rejects low-contrast themes unless explicitly bypassed
    const lowContrast = {
      ...VALID_SPEC,
      config: {
        ...VALID_SPEC.config,
        tokens: {
          ...VALID_SPEC.config.tokens,
          light: { ...VALID_SPEC.config.tokens.light, "--foreground": "#ecebe7" },
        },
      },
    }
    expect(() => validateThemePackPublishBundle(lowContrast)).toThrow(/WCAG AA/)
    expect(() => validateThemePackPublishBundle({ ...VALID_SPEC, id: "BAD_SLUG" })).toThrow()
  })

  it("hashes raster webp/png/avif assets and rejects SVG, bad magic bytes, and > 128 KiB files", () => {
    const png = hashThemePackAsset("partner-tokyo", "png", PNG_BYTES)
    expect(png.assetKey).toMatch(/^partner-tokyo\/[a-f0-9]{16}\.png$/)
    expect(png.r2Key).toBe(`theme-packs/${png.assetKey}`)
    expect(png.contentType).toBe("image/png")

    const webp = hashThemePackAsset("partner-tokyo", "webp", WEBP_BYTES)
    expect(webp.contentType).toBe("image/webp")

    const avif = hashThemePackAsset("partner-tokyo", "avif", AVIF_BYTES)
    expect(avif.contentType).toBe("image/avif")

    // SVG masquerading as .png is rejected by magic-byte check
    const svgBytes = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>")
    expect(() => hashThemePackAsset("partner-tokyo", "png", svgBytes)).toThrow(/magic bytes/)
    expect(() => hashThemePackAsset("partner-tokyo", "webp", svgBytes)).toThrow(/magic bytes/)
    expect(() => hashThemePackAsset("partner-tokyo", "avif", svgBytes)).toThrow(/magic bytes/)

    // Oversized (> 128 KiB) and empty buffers are rejected
    const oversized = new Uint8Array(MAX_PARTNER_THEME_ASSET_BYTES + 1)
    oversized.set(PNG_BYTES, 0)
    expect(() => hashThemePackAsset("partner-tokyo", "png", oversized)).toThrow(/128 KiB/)
    expect(() => hashThemePackAsset("partner-tokyo", "png", new Uint8Array(0))).toThrow(/empty/)
    expect(() => hashThemePackAsset("BAD_ID", "png", PNG_BYTES)).toThrow(/Invalid pack id/)
  })

  it("builds CI=true BROWSER=false wrangler commands and supports dry-run CLI execution", () => {
    const dir = mkdtempSync(join(tmpdir(), "theme-pack-publish-"))
    tempDirs.push(dir)
    const specPath = join(dir, "pack.json")
    const pngPath = join(dir, "mark.png")
    writeFileSync(specPath, JSON.stringify(VALID_SPEC), "utf8")
    writeFileSync(pngPath, PNG_BYTES)

    const parsedArgs = parsePublishCliArgs([
      "--spec",
      specPath,
      "--asset",
      pngPath,
      "--dry-run",
      "--remote",
      "--d1",
      "alook-app",
      "--r2",
      "alook-community-media",
    ])
    expect(parsedArgs).toEqual({
      specPath,
      assetPaths: [pngPath],
      dryRun: true,
      remote: true,
      d1Database: "alook-app",
      r2Bucket: "alook-community-media",
    })

    const commands = buildWranglerPublishCommands({
      d1Database: "alook-app",
      r2Bucket: "alook-community-media",
      sqlFilePath: join(dir, "upsert.sql"),
      assets: [{ filePath: pngPath, ...hashThemePackAsset("partner-tokyo", "png", PNG_BYTES) }],
      remote: true,
    })
    expect(commands).toHaveLength(2)
    expect(commands[0]?.args).toEqual(
      expect.arrayContaining(["wrangler", "r2", "object", "put", "--remote"]),
    )
    expect(commands[1]?.args).toEqual(
      expect.arrayContaining(["wrangler", "d1", "execute", "alook-app", "--remote"]),
    )
    for (const cmd of commands) {
      expect(cmd.env.CI).toBe("true")
      expect(cmd.env.BROWSER).toBe("false")
    }

    const executed: string[][] = []
    const dryResult = runPublishCli(["--spec", specPath, "--asset", pngPath, "--dry-run"], {
      runCommand: (args) => {
        executed.push(args)
      },
    })
    expect(dryResult.dryRun).toBe(true)
    expect(dryResult.assets).toHaveLength(1)
    expect(dryResult.sql).toContain("INSERT INTO partner_theme_packs")
    expect(executed).toEqual([])

    const applyResult = runPublishCli(["--spec", specPath, "--asset", pngPath], {
      runCommand: (args) => {
        executed.push(args)
      },
    })
    expect(applyResult.dryRun).toBe(false)
    expect(executed).toHaveLength(2)
  })

  it("exports all 4 partner packs (including nerdconf) to 2x transparent webp assets and validated D1 seed SQL", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "legacy-partner-export-"))
    tempDirs.push(outDir)

    const result = await exportLegacyPartnerPacks({
      outDir,
      format: "webp",
      remote: false,
      now: "2026-12-30T12:00:00.000Z",
    })

    expect(result.packs.map((p) => p.id)).toEqual([...PARTNER_SEED_PACK_IDS])
    expect(result.packs.map((p) => p.id)).toEqual([
      "ai-builders",
      "ai-agents-berlin",
      "sf-build-night",
      "nerdconf",
    ])
    expect(existsSync(result.sqlFilePath)).toBe(true)
    expect(result.combinedSql).toContain("INSERT INTO partner_theme_packs")

    for (const pack of result.packs) {
      expect(Buffer.byteLength(pack.bundle.configJson, "utf8")).toBeLessThanOrEqual(
        MAX_PARTNER_THEME_CONFIG_JSON_BYTES,
      )
      expect(pack.assets.length).toBeGreaterThanOrEqual(6)
      for (const asset of pack.assets) {
        expect(asset.sizeBytes).toBeLessThanOrEqual(MAX_PARTNER_THEME_ASSET_BYTES)
        const diskBytes = new Uint8Array(readFileSync(asset.filePath))
        expect(verifyRasterAssetMagicBytes("webp", diskBytes)).toBe(true)
      }
      for (const cmd of pack.commands) {
        expect(cmd.env.CI).toBe("true")
        expect(cmd.env.BROWSER).toBe("false")
      }
    }

    const nerdconf = result.packs.find((p) => p.id === "nerdconf")
    expect(nerdconf).toBeDefined()
    expect(nerdconf!.bundle.label).toBe("NERDCONF")
    expect(nerdconf!.assets.length).toBe(12)
    const parsed = parsePartnerThemeCatalogEntry({
      id: nerdconf!.bundle.id,
      label: nerdconf!.bundle.label,
      description: nerdconf!.bundle.description,
      status: nerdconf!.bundle.status,
      sortOrder: nerdconf!.bundle.sortOrder,
      schemaVersion: 1,
      version: 1,
      updatedAt: nerdconf!.bundle.now,
      config: JSON.parse(nerdconf!.bundle.configJson),
    })
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.config.tokens.light["--muted"]).toBe("#e0ece0")
      expect(parsed.data.config.tokens.dark["--muted"]).toBe("#191f19")
      for (const slot of ["conversation", "sidebar", "invite"] as const) {
        const dec = parsed.data.config.decoration?.[slot]
        expect(dec?.type).toBe("r2-image")
        if (dec?.type === "r2-image") {
          expect(dec.opacityLight).toBeLessThanOrEqual(MAX_PARTNER_THEME_DECORATION_OPACITY)
          expect(dec.opacityDark).toBeLessThanOrEqual(MAX_PARTNER_THEME_DECORATION_OPACITY)
          expect(dec.ambientAssetKeyLight).toMatch(/^nerdconf\/[a-f0-9]{16}\.webp$/)
          expect(dec.ambientAssetKeyDark).toMatch(/^nerdconf\/[a-f0-9]{16}\.webp$/)
        }
      }
    }

    const previewDir = mkdtempSync(join(tmpdir(), "nerdconf-storybook-assets-"))
    tempDirs.push(previewDir)
    const rendered = await renderNerdconfStorybookAssets(previewDir)
    expect(rendered).toHaveLength(12)
    for (const filePath of rendered) {
      expect(verifyRasterAssetMagicBytes("webp", new Uint8Array(readFileSync(filePath)))).toBe(true)
    }
    const previewEntry = buildNerdconfCatalogEntry(NERDCONF_STORYBOOK_ASSET_KEYS)
    expect(parsePartnerThemeCatalogEntry(previewEntry).success).toBe(true)

    const svgsByKey = new Map(buildNerdconfSlotSvgs().map((item) => [item.key, item.svg]))
    expect(svgsByKey.get("sidebarMotifLight")).not.toContain("mini-ufo")
    expect(svgsByKey.get("sidebarMotifDark")).not.toContain("mini-ufo")
    expect(svgsByKey.get("conversationMotifLight")).toContain("mini-ufo")
    expect(svgsByKey.get("conversationMotifDark")).toContain("mini-ufo")
  })
})
