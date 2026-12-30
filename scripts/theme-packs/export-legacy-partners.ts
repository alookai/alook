import { mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import sharp from "sharp"
import {
  MAX_PARTNER_THEME_ASSET_BYTES,
  MAX_PARTNER_THEME_DECORATION_OPACITY,
  type PartnerThemeDecorationR2Image,
} from "../../src/shared/src/community/partner-theme-pack"
import { oklchToHex } from "../../src/shared/src/community/theme-engine"
import {
  LEGACY_PACK_META,
  LEGACY_PARTNER_PACK_IDS,
  LEGACY_PARTNER_SEEDS,
  LEGACY_STORYBOOK_ASSET_KEYS,
  buildLegacySlotDecoration,
  extractLegacyPackTokens,
  type LegacyPartnerPackId,
} from "./legacy-partner-sources/preview-entries"
import {
  buildNerdconfConfig,
  buildNerdconfSlotSvgs,
  NERDCONF_PACK_ID,
  NERDCONF_PACK_META,
  NERDCONF_STORYBOOK_ASSET_KEYS,
  type NerdconfSlotAssetKeys,
} from "./nerdconf-pack"
import {
  buildThemePackUpsertSql,
  buildWranglerPublishCommands,
  hashThemePackAsset,
  validateThemePackPublishBundle,
  type PreparedThemePackAsset,
  type ValidatedThemePackPublishBundle,
  type WranglerPublishCommand,
} from "./publish"

export { LEGACY_PARTNER_PACK_IDS, type LegacyPartnerPackId }

const RUNTIME_OPACITY = MAX_PARTNER_THEME_DECORATION_OPACITY
const ALPHA_BOOST = 1 / RUNTIME_OPACITY

export const PARTNER_SEED_PACK_IDS = [
  ...LEGACY_PARTNER_PACK_IDS,
  NERDCONF_PACK_ID,
] as const
export type PartnerSeedPackId = (typeof PARTNER_SEED_PACK_IDS)[number]

export function extractPackCssTokens(packId: LegacyPartnerPackId) {
  return extractLegacyPackTokens(packId)
}

const OKLCH_COLOR_RE =
  /^oklch\(\s*(0|1|0?\.\d+)\s+(0|0?\.\d+)\s+(\d{1,3}(?:\.\d+)?)(?:\s*\/\s*(0|1|0?\.\d+|\d{1,3}(?:\.\d+)?%))?\s*\)$/

function resolveSvgVarColor(rawValue: string): string {
  const trimmed = rawValue.trim()
  const match = OKLCH_COLOR_RE.exec(trimmed)
  if (match) {
    return oklchToHex({
      l: Number(match[1]),
      c: Number(match[2]),
      h: Number(match[3]),
    })
  }
  return trimmed
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export function bakeSvgForMode(rawSvg: string, vars: Record<string, string>): string {
  const viewBoxMatch = /viewBox="0 0 (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)"/.exec(rawSvg)
  const w = viewBoxMatch ? Math.round(Number(viewBoxMatch[1])) : 640
  const h = viewBoxMatch ? Math.round(Number(viewBoxMatch[2])) : 480
  let svg = rawSvg
    .replace(/var\(--font-mono\)/g, "ui-monospace")
    .replace(/var\((--[a-z0-9-]+)\)/g, (_, name: string) => {
      const value = vars[name]
      return value ? resolveSvgVarColor(value) : "#888888"
    })
    .replace(/\bclass="[^"]*"/g, "")

  // Protect <mask> elements and any <defs> gradient referenced by url(#id) inside a <mask>
  // so radial/linear vignette fade stops are never distorted by ALPHA_BOOST.
  const preservedBlocks: string[] = []
  const maskGradientIds = new Set<string>()
  const stash = (block: string) => {
    const token = `__ALOOK_MASK_PRESERVE_${preservedBlocks.length}__`
    preservedBlocks.push(block)
    return token
  }
  svg = svg.replace(/<mask\b[\s\S]*?<\/mask>/g, (maskBlock) => {
    for (const ref of maskBlock.matchAll(/url\(#([^)\s"']+)\)/g)) {
      if (ref[1]) maskGradientIds.add(ref[1])
    }
    return stash(maskBlock)
  })
  for (const gradId of maskGradientIds) {
    const escaped = escapeRegExp(gradId)
    const gradRe = new RegExp(
      `<(linear|radial)Gradient\\b[^>]*\\bid="${escaped}"[^>]*>[\\s\\S]*?<\\/\\1Gradient>`,
      "g",
    )
    svg = svg.replace(gradRe, (gradBlock) => stash(gradBlock))
  }

  svg = svg
    .replace(
      /\b(fill-opacity|stroke-opacity|stop-opacity|opacity)="([0-9.]+)"/g,
      (_, attr: string, num: string) => {
        const boosted = Math.min(1, Number(num) * ALPHA_BOOST)
        return `${attr}="${boosted.toFixed(3)}"`
      },
    )
    .replace(
      /rgba\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*([0-9.]+)\s*\)/g,
      (_, r: string, g: string, b: string, a: string) => {
        const boosted = Math.min(1, Number(a) * ALPHA_BOOST)
        return `rgba(${r}, ${g}, ${b}, ${boosted.toFixed(3)})`
      },
    )

  for (let i = preservedBlocks.length - 1; i >= 0; i -= 1) {
    svg = svg.replace(`__ALOOK_MASK_PRESERVE_${i}__`, () => preservedBlocks[i]!)
  }

  if (!svg.includes('xmlns="http://www.w3.org/2000/svg"')) {
    svg = svg.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"')
  }
  if (!/\bwidth="/.test(svg.slice(0, svg.indexOf(">")))) {
    svg = svg.replace("<svg", `<svg width="${w}" height="${h}"`)
  }
  return svg
}

async function rasterizeSvg2x(
  svg: string,
  format: "webp" | "png",
): Promise<Uint8Array> {
  const widthMatch = /\bwidth="(\d+)"/.exec(svg.slice(0, svg.indexOf(">")))
  const baseWidth = widthMatch ? Number(widthMatch[1]) : 640
  const attempts = baseWidth > 960
    ? [
        { density: 72, quality: 80, alphaQuality: 88 },
        { density: 56, quality: 72, alphaQuality: 80 },
      ]
    : [
        { density: 144, quality: 82, alphaQuality: 90 },
        { density: 108, quality: 76, alphaQuality: 85 },
        { density: 72, quality: 72, alphaQuality: 80 },
      ]
  const input = Buffer.from(svg, "utf8")
  let last = new Uint8Array(0)
  for (const attempt of attempts) {
    const pipeline = sharp(input, { density: attempt.density })
    const buffer =
      format === "png"
        ? await pipeline.png({ compressionLevel: 9, palette: true, quality: attempt.quality }).toBuffer()
        : await pipeline
            .webp({ quality: attempt.quality, alphaQuality: attempt.alphaQuality, effort: 5 })
            .toBuffer()
    last = new Uint8Array(buffer)
    if (last.byteLength <= MAX_PARTNER_THEME_ASSET_BYTES) return last
  }
  return last
}

export interface ExportedLegacyPartnerPack {
  readonly id: PartnerSeedPackId
  readonly bundle: ValidatedThemePackPublishBundle
  readonly assets: PreparedThemePackAsset[]
  readonly sql: string
  readonly commands: WranglerPublishCommand[]
}

export async function renderNerdconfStorybookAssets(
  publicAssetsRootDir: string,
): Promise<readonly string[]> {
  const nerdconfDir = join(publicAssetsRootDir, NERDCONF_PACK_ID)
  mkdirSync(nerdconfDir, { recursive: true })
  return Promise.all(
    buildNerdconfSlotSvgs().map(async (item) => {
      const assetKey = NERDCONF_STORYBOOK_ASSET_KEYS[item.key]
      const fileName = assetKey.slice(NERDCONF_PACK_ID.length + 1)
      const bytes = await rasterizeSvg2x(item.svg, "webp")
      const outPath = join(nerdconfDir, fileName)
      writeFileSync(outPath, bytes)
      return outPath
    }),
  )
}

export async function renderLegacyPartnerStorybookAssets(
  publicAssetsRootDir: string,
): Promise<readonly string[]> {
  const tasks: Array<Promise<string>> = []
  for (const packId of LEGACY_PARTNER_PACK_IDS) {
    const packDir = join(publicAssetsRootDir, packId)
    mkdirSync(packDir, { recursive: true })
    const tokens = extractLegacyPackTokens(packId)
    const slots = LEGACY_PARTNER_SEEDS[packId].slots
    const slotKeys = LEGACY_STORYBOOK_ASSET_KEYS[packId]

    for (const slot of ["sidebar", "conversation", "invite"] as const) {
      const { ambient, motif } = slots[slot]()
      const keys = slotKeys[slot]
      const entries: Array<readonly [string, string, Record<string, string>]> = [
        [keys.motifLight, motif, tokens.lightAll],
        [keys.motifDark, motif, tokens.darkAll],
        [keys.ambientLight, ambient, tokens.lightAll],
        [keys.ambientDark, ambient, tokens.darkAll],
      ]
      for (const [assetKey, rawSvg, vars] of entries) {
        const fileName = assetKey.slice(packId.length + 1)
        tasks.push(
          rasterizeSvg2x(bakeSvgForMode(rawSvg, vars), "webp").then((bytes) => {
            const outPath = join(packDir, fileName)
            writeFileSync(outPath, bytes)
            return outPath
          }),
        )
      }
    }
  }
  return Promise.all(tasks)
}

async function exportNerdconfPartnerPack(options: {
  readonly outDir: string
  readonly format: "webp" | "png"
  readonly remote: boolean
  readonly d1Database: string
  readonly r2Bucket: string
  readonly now: string
}): Promise<ExportedLegacyPartnerPack> {
  const packDir = join(options.outDir, NERDCONF_PACK_ID)
  mkdirSync(packDir, { recursive: true })
  const keyMap: Partial<Record<keyof NerdconfSlotAssetKeys, string>> = {}
  const assets = await Promise.all(
    buildNerdconfSlotSvgs().map(async (item) => {
      const bytes = await rasterizeSvg2x(item.svg, options.format)
      const hashed = hashThemePackAsset(NERDCONF_PACK_ID, options.format, bytes)
      const filePath = join(packDir, `${item.fileName}.${options.format}`)
      writeFileSync(filePath, bytes)
      keyMap[item.key] = hashed.assetKey
      return { filePath, ...hashed }
    }),
  )

  const bundle = validateThemePackPublishBundle({
    id: NERDCONF_PACK_META.id,
    label: NERDCONF_PACK_META.label,
    description: NERDCONF_PACK_META.description,
    status: "active",
    sortOrder: NERDCONF_PACK_META.sortOrder,
    eligibleServerIds: null,
    now: options.now,
    config: buildNerdconfConfig(keyMap as NerdconfSlotAssetKeys),
  })
  const sql = buildThemePackUpsertSql(bundle)
  const packSqlPath = join(packDir, `${NERDCONF_PACK_ID}.sql`)
  writeFileSync(packSqlPath, `${sql}\n`, "utf8")
  const commands = buildWranglerPublishCommands({
    d1Database: options.d1Database,
    r2Bucket: options.r2Bucket,
    sqlFilePath: packSqlPath,
    assets,
    remote: options.remote,
  })
  return { id: NERDCONF_PACK_ID, bundle, assets, sql, commands }
}

export async function exportLegacyPartnerPacks(options: {
  readonly outDir: string
  readonly format?: "webp" | "png"
  readonly remote?: boolean
  readonly d1Database?: string
  readonly r2Bucket?: string
  readonly now?: string
}): Promise<{
  readonly packs: ExportedLegacyPartnerPack[]
  readonly combinedSql: string
  readonly sqlFilePath: string
}> {
  const format = options.format ?? "webp"
  const remote = options.remote ?? false
  const d1Database = options.d1Database ?? "alook-app"
  const r2Bucket = options.r2Bucket ?? "alook-community-media"
  const now = options.now ?? new Date().toISOString()
  mkdirSync(options.outDir, { recursive: true })

  const packs: ExportedLegacyPartnerPack[] = []
  for (const packId of LEGACY_PARTNER_PACK_IDS) {
    const meta = LEGACY_PACK_META[packId]
    const tokens = extractLegacyPackTokens(packId)
    const slots = LEGACY_PARTNER_SEEDS[packId].slots
    const packDir = join(options.outDir, packId)
    mkdirSync(packDir, { recursive: true })

    const assets: PreparedThemePackAsset[] = []
    const decoration: Record<string, PartnerThemeDecorationR2Image> = {}

    const writeAsset = async (name: string, rawSvg: string, vars: Record<string, string>) => {
      const bytes = await rasterizeSvg2x(bakeSvgForMode(rawSvg, vars), format)
      const hashed = hashThemePackAsset(packId, format, bytes)
      const filePath = join(packDir, `${name}.${format}`)
      writeFileSync(filePath, bytes)
      assets.push({ filePath, ...hashed })
      return hashed.assetKey
    }

    for (const slot of ["sidebar", "conversation", "invite"] as const) {
      const { ambient, motif } = slots[slot]()
      const [motifLight, motifDark, ambientLight, ambientDark] = await Promise.all([
        writeAsset(`${slot}-motif-light`, motif, tokens.lightAll),
        writeAsset(`${slot}-motif-dark`, motif, tokens.darkAll),
        writeAsset(`${slot}-ambient-light`, ambient, tokens.lightAll),
        writeAsset(`${slot}-ambient-dark`, ambient, tokens.darkAll),
      ])
      decoration[slot] = buildLegacySlotDecoration(packId, slot, {
        motifLight,
        motifDark,
        ambientLight,
        ambientDark,
      })
    }

    const bundle = validateThemePackPublishBundle({
      id: packId,
      label: meta.label,
      description: meta.description,
      status: "active",
      sortOrder: meta.sortOrder,
      eligibleServerIds: null,
      now,
      config: {
        schemaVersion: 1,
        tokens: { light: tokens.lightAllowed, dark: tokens.darkAllowed },
        swatch: meta.swatch,
        decoration,
      },
    })
    const sql = buildThemePackUpsertSql(bundle)
    const packSqlPath = join(packDir, `${packId}.sql`)
    writeFileSync(packSqlPath, `${sql}\n`, "utf8")
    const commands = buildWranglerPublishCommands({
      d1Database,
      r2Bucket,
      sqlFilePath: packSqlPath,
      assets,
      remote,
    })
    packs.push({ id: packId, bundle, assets, sql, commands })
  }

  packs.push(
    await exportNerdconfPartnerPack({
      outDir: options.outDir,
      format,
      remote,
      d1Database,
      r2Bucket,
      now,
    }),
  )

  const combinedSql = packs.map((p) => p.sql).join("\n\n")
  const sqlFilePath = join(options.outDir, "seed-legacy-partners.sql")
  writeFileSync(sqlFilePath, `${combinedSql}\n`, "utf8")
  return { packs, combinedSql, sqlFilePath }
}

/* c8 ignore start -- CLI entrypoint only runs when executed directly */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const outIdx = args.indexOf("--out-dir")
  const outDir = outIdx >= 0 && args[outIdx + 1] ? resolve(args[outIdx + 1]!) : resolve("tmp-legacy-partners")
  const format = args.includes("--png") ? "png" : "webp"
  const remote = args.includes("--remote")
  void exportLegacyPartnerPacks({ outDir, format, remote }).then((res) => {
    process.stdout.write(
      JSON.stringify({
        packs: res.packs.map((p) => ({
          id: p.id,
          assetCount: p.assets.length,
          maxAssetBytes: Math.max(...p.assets.map((a) => a.sizeBytes)),
          configBytes: Buffer.byteLength(p.bundle.configJson, "utf8"),
        })),
        sqlFilePath: res.sqlFilePath,
      }) + "\n",
    )
  })
}
/* c8 ignore stop */
