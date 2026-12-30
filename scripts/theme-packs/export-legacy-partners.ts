import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import sharp from "sharp"
import {
  ALLOWED_PARTNER_THEME_TOKEN_KEYS,
  MAX_PARTNER_THEME_ASSET_BYTES,
  MAX_PARTNER_THEME_DECORATION_OPACITY,
  type PartnerThemeDecorationR2Image,
  type PartnerThemeSwatch,
  type PartnerThemeTokenKey,
} from "../../src/shared/src/community/partner-theme-pack"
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

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)))
const BRAND_DIR = resolve(REPO_ROOT, "src/web/src/components/brand")
const ALLOWED_TOKEN_SET: ReadonlySet<string> = new Set(ALLOWED_PARTNER_THEME_TOKEN_KEYS)
const RUNTIME_OPACITY = MAX_PARTNER_THEME_DECORATION_OPACITY
const ALPHA_BOOST = 1 / RUNTIME_OPACITY

export const LEGACY_PARTNER_PACK_IDS = [
  "ai-builders",
  "ai-agents-berlin",
  "sf-build-night",
] as const
export type LegacyPartnerPackId = (typeof LEGACY_PARTNER_PACK_IDS)[number]

export const PARTNER_SEED_PACK_IDS = [
  ...LEGACY_PARTNER_PACK_IDS,
  NERDCONF_PACK_ID,
] as const
export type PartnerSeedPackId = (typeof PARTNER_SEED_PACK_IDS)[number]

interface LegacyPackMeta {
  readonly id: LegacyPartnerPackId
  readonly label: string
  readonly description: string
  readonly sortOrder: number
  readonly swatch: PartnerThemeSwatch
}

const LEGACY_PACK_META: Readonly<Record<LegacyPartnerPackId, LegacyPackMeta>> = {
  "ai-builders": {
    id: "ai-builders",
    label: "AI Builders",
    description: "Architectural canvas with geometric AI and Singapore Marina Bay backdrops.",
    sortOrder: 20,
    swatch: {
      light: {
        background: "#f7faff",
        sidebar: "#eef3fb",
        primary: "#132238",
        accent: "#2563eb",
        foreground: "#0c1424",
      },
      dark: {
        background: "#07090e",
        sidebar: "#030508",
        primary: "#4a9eff",
        accent: "#93c5fd",
        foreground: "#e8e8e6",
      },
    },
  },
  "ai-agents-berlin": {
    id: "ai-agents-berlin",
    label: "AI Agents Berlin",
    description: "Berlin Bauhaus exhibition poster palette with kinetic diagonal spectrum.",
    sortOrder: 30,
    swatch: {
      light: {
        background: "#f4f3ef",
        sidebar: "#eae8e2",
        primary: "#2d2de6",
        accent: "#a80fb3",
        foreground: "#0b0f2a",
      },
      dark: {
        background: "#090b12",
        sidebar: "#101322",
        primary: "#6372ff",
        accent: "#e122fe",
        foreground: "#f4f5fb",
      },
    },
  },
  "sf-build-night": {
    id: "sf-build-night",
    label: "SF Build Night",
    description: "Runware modular GPU studio and brutalist Founder Social Club aesthetic.",
    sortOrder: 40,
    swatch: {
      light: {
        background: "#f5f6f1",
        sidebar: "#ebede5",
        primary: "#1d7430",
        accent: "#8be07a",
        foreground: "#141512",
      },
      dark: {
        background: "#0e0f0f",
        sidebar: "#151716",
        primary: "#afff9f",
        accent: "#5ec454",
        foreground: "#f3f5f0",
      },
    },
  },
}

function extractCssCustomProperties(css: string, selectorRe: RegExp): Record<string, string> {
  const cleaned = css.replace(/\/\*[\s\S]*?\*\//g, "")
  const match = selectorRe.exec(cleaned)
  if (!match) return {}
  const body = match[1] ?? ""
  const vars: Record<string, string> = {}
  for (const decl of body.split(";")) {
    const idx = decl.indexOf(":")
    if (idx === -1) continue
    const key = decl.slice(0, idx).trim()
    const val = decl.slice(idx + 1).trim()
    if (key.startsWith("--") && val) vars[key] = val
  }
  return vars
}

export function extractPackCssTokens(packId: LegacyPartnerPackId): {
  readonly lightAll: Record<string, string>
  readonly darkAll: Record<string, string>
  readonly lightAllowed: Partial<Record<PartnerThemeTokenKey, string>>
  readonly darkAllowed: Partial<Record<PartnerThemeTokenKey, string>>
} {
  const css = readFileSync(resolve(BRAND_DIR, `${packId}.module.css`), "utf8")
  const lightAll = extractCssCustomProperties(css, /\.theme\s*\{([^}]*)\}/)
  const darkAll = {
    ...lightAll,
    ...extractCssCustomProperties(css, /\.theme\[data-theme-mode="dark"\]\s*\{([^}]*)\}/),
  }
  const pickAllowed = (all: Record<string, string>) => {
    const out: Partial<Record<PartnerThemeTokenKey, string>> = {}
    for (const [k, v] of Object.entries(all)) {
      if (ALLOWED_TOKEN_SET.has(k)) out[k as PartnerThemeTokenKey] = v
    }
    return out
  }
  return {
    lightAll,
    darkAll,
    lightAllowed: pickAllowed(lightAll),
    darkAllowed: pickAllowed(darkAll),
  }
}

function bakeSvgForMode(rawSvg: string, vars: Record<string, string>): string {
  const viewBoxMatch = /viewBox="0 0 (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)"/.exec(rawSvg)
  const w = viewBoxMatch ? Math.round(Number(viewBoxMatch[1])) : 640
  const h = viewBoxMatch ? Math.round(Number(viewBoxMatch[2])) : 480
  let svg = rawSvg
    .replace(/var\(--font-mono\)/g, "ui-monospace")
    .replace(/var\((--[a-z0-9-]+)\)/g, (_, name: string) => vars[name] ?? "#888888")
    .replace(
      /\b(fill-opacity|stroke-opacity|stop-opacity)="([0-9.]+)"/g,
      (_, attr: string, num: string) => {
        const boosted = Math.min(1, Number(num) * ALPHA_BOOST)
        return `${attr}="${boosted.toFixed(3)}"`
      },
    )
    .replace(/\bclass="[^"]*"/g, "")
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

type RenderableBackdrop = unknown

async function loadPackDecorationComponents(packId: LegacyPartnerPackId): Promise<{
  readonly sidebar: RenderableBackdrop
  readonly conversation: RenderableBackdrop
  readonly invite: RenderableBackdrop
}> {
  if (packId === "ai-builders") {
    const mod = await import("../../src/web/src/lib/theme/packs/ai-builders-decorations")
    return {
      sidebar: mod.AiBuildersSidebarBackdrop,
      conversation: mod.AiBuildersConversationBackdrop,
      invite: mod.AiBuildersInviteBackdrop,
    }
  }
  if (packId === "ai-agents-berlin") {
    const mod = await import("../../src/web/src/lib/theme/packs/ai-agents-berlin-decorations")
    return {
      sidebar: mod.AiAgentsBerlinSidebarBackdrop,
      conversation: mod.AiAgentsBerlinConversationBackdrop,
      invite: mod.AiAgentsBerlinInviteBackdrop,
    }
  }
  const mod = await import("../../src/web/src/lib/theme/packs/sf-build-night-decorations")
  return {
    sidebar: mod.SfBuildNightSidebarBackdrop,
    conversation: mod.SfBuildNightConversationBackdrop,
    invite: mod.SfBuildNightInviteBackdrop,
  }
}

function renderSlotSvgs(Component: RenderableBackdrop): { ambient: string | null; motif: string } {
  const webRequire = createRequire(resolve(REPO_ROOT, "src/web/package.json"))
  const { createElement } = webRequire("react") as {
    createElement: (type: unknown) => unknown
  }
  const { renderToStaticMarkup } = webRequire("react-dom/server") as {
    renderToStaticMarkup: (node: unknown) => string
  }
  const html = renderToStaticMarkup(createElement(Component))
  const svgs = html.match(/<svg[\s\S]*?<\/svg>/g) ?? []
  if (svgs.length === 0) throw new Error("Decoration component produced zero SVG elements")
  if (svgs.length === 1) return { ambient: null, motif: svgs[0]! }
  return { ambient: svgs[0]!, motif: svgs[1]! }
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
    const tokens = extractPackCssTokens(packId)
    const components = await loadPackDecorationComponents(packId)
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
      const { ambient, motif } = renderSlotSvgs(components[slot])
      const assetKeyLight = await writeAsset(`${slot}-motif-light`, motif, tokens.lightAll)
      const assetKeyDark = await writeAsset(`${slot}-motif-dark`, motif, tokens.darkAll)
      let ambientAssetKeyLight: string | undefined
      let ambientAssetKeyDark: string | undefined
      if (ambient) {
        ambientAssetKeyLight = await writeAsset(`${slot}-ambient-light`, ambient, tokens.lightAll)
        ambientAssetKeyDark = await writeAsset(`${slot}-ambient-dark`, ambient, tokens.darkAll)
      }
      decoration[slot] = {
        type: "r2-image",
        assetKeyLight,
        assetKeyDark,
        ...(ambientAssetKeyLight && ambientAssetKeyDark
          ? {
              ambientAssetKeyLight,
              ambientAssetKeyDark,
              ambientOpacityLight: RUNTIME_OPACITY,
              ambientOpacityDark: RUNTIME_OPACITY,
            }
          : {}),
        anchor: slot === "conversation" ? "bottom-right" : "fill",
        fit: slot === "conversation" ? "contain" : "cover",
        ...(slot === "conversation" ? { maxWidthPx: 680 } : {}),
        opacityLight: RUNTIME_OPACITY,
        opacityDark: RUNTIME_OPACITY,
      }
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
