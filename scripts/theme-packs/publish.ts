import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { extname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  MAX_PARTNER_THEME_CONFIG_JSON_BYTES,
  MAX_PARTNER_THEME_ELIGIBLE_SERVER_IDS_JSON_BYTES,
  PartnerThemePackStatusSchema,
  checkPartnerThemeContrast,
  parsePartnerThemeEligibleServerIds,
  parsePartnerThemePackConfig,
  type PartnerThemePackStatus,
} from "../../src/shared/src/community/partner-theme-pack"
import { SERVER_THEME_PACK_ID_RE } from "../../src/shared/src/community/server-theme"

export const MAX_PARTNER_THEME_ASSET_BYTES = 128 * 1024
const DEFAULT_D1_DATABASE = "alook-app"
const DEFAULT_R2_BUCKET = "alook-community-media"
const ALLOWED_SPEC_KEYS = new Set([
  "id",
  "label",
  "description",
  "status",
  "sortOrder",
  "config",
  "eligibleServerIds",
  "now",
])

const ASSET_EXT_MIME: Readonly<Record<"webp" | "png" | "avif", string>> = {
  webp: "image/webp",
  png: "image/png",
  avif: "image/avif",
}

export interface ValidatedThemePackPublishBundle {
  readonly id: string
  readonly label: string
  readonly description: string
  readonly status: PartnerThemePackStatus
  readonly sortOrder: number
  readonly configJson: string
  readonly eligibleServerIdsJson: string | null
  readonly now: string
}

export interface HashedThemePackAsset {
  readonly assetKey: string
  readonly r2Key: string
  readonly contentType: string
  readonly sizeBytes: number
}

export interface PreparedThemePackAsset extends HashedThemePackAsset {
  readonly filePath: string
}

export interface WranglerPublishCommand {
  readonly args: string[]
  readonly env: Readonly<Record<string, string>>
}

export interface PublishCliOptions {
  readonly specPath: string
  readonly assetPaths: string[]
  readonly dryRun: boolean
  readonly remote: boolean
  readonly d1Database: string
  readonly r2Bucket: string
}

function hasValidRasterMagic(ext: "webp" | "png" | "avif", bytes: Uint8Array): boolean {
  if (ext === "png") {
    return (
      bytes.byteLength >= 8
      && bytes[0] === 0x89
      && bytes[1] === 0x50
      && bytes[2] === 0x4e
      && bytes[3] === 0x47
      && bytes[4] === 0x0d
      && bytes[5] === 0x0a
      && bytes[6] === 0x1a
      && bytes[7] === 0x0a
    )
  }
  if (ext === "webp") {
    return (
      bytes.byteLength >= 12
      && bytes[0] === 0x52
      && bytes[1] === 0x49
      && bytes[2] === 0x46
      && bytes[3] === 0x46
      && bytes[8] === 0x57
      && bytes[9] === 0x45
      && bytes[10] === 0x42
      && bytes[11] === 0x50
    )
  }
  if (bytes.byteLength < 12) return false
  const ftyp = String.fromCharCode(bytes[4]!, bytes[5]!, bytes[6]!, bytes[7]!)
  const brand = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!)
  return ftyp === "ftyp" && (brand === "avif" || brand === "avis" || brand === "mif1")
}

export function hashThemePackAsset(
  packId: string,
  ext: "webp" | "png" | "avif",
  bytes: Uint8Array,
): HashedThemePackAsset {
  if (!SERVER_THEME_PACK_ID_RE.test(packId)) {
    throw new Error(`Invalid pack id: ${packId}`)
  }
  if (bytes.byteLength === 0) {
    throw new Error("Theme pack asset cannot be empty")
  }
  if (bytes.byteLength > MAX_PARTNER_THEME_ASSET_BYTES) {
    throw new Error(
      `Theme pack asset exceeds 128 KiB limit (${bytes.byteLength} > ${MAX_PARTNER_THEME_ASSET_BYTES})`,
    )
  }
  if (!hasValidRasterMagic(ext, bytes)) {
    throw new Error(`Asset bytes do not match ${ext} raster magic bytes`)
  }
  const hash16 = createHash("sha256").update(bytes).digest("hex").slice(0, 16)
  const assetKey = `${packId}/${hash16}.${ext}`
  return {
    assetKey,
    r2Key: `theme-packs/${assetKey}`,
    contentType: ASSET_EXT_MIME[ext],
    sizeBytes: bytes.byteLength,
  }
}

export function validateThemePackPublishBundle(
  spec: unknown,
  options?: { allowLowContrast?: boolean },
): ValidatedThemePackPublishBundle {
  if (typeof spec !== "object" || spec === null || Array.isArray(spec)) {
    throw new Error("Publish spec must be a JSON object")
  }
  const raw = spec as Record<string, unknown>
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_SPEC_KEYS.has(key)) {
      throw new Error(`Unexpected key in publish spec: ${key}`)
    }
  }
  if (typeof raw.id !== "string" || !SERVER_THEME_PACK_ID_RE.test(raw.id)) {
    throw new Error("Invalid partner theme pack id")
  }
  const label = typeof raw.label === "string" ? raw.label.trim() : ""
  if (label.length < 1 || label.length > 64) {
    throw new Error("label must be 1..64 non-blank characters")
  }
  const description = raw.description === undefined ? "" : raw.description
  if (typeof description !== "string" || description.length > 200) {
    throw new Error("description must be a string <= 200 characters")
  }
  const statusParsed = PartnerThemePackStatusSchema.safeParse(raw.status ?? "draft")
  if (!statusParsed.success) {
    throw new Error("status must be 'draft', 'active', or 'archived'")
  }
  const sortOrder = raw.sortOrder === undefined ? 100 : raw.sortOrder
  if (
    typeof sortOrder !== "number"
    || !Number.isInteger(sortOrder)
    || sortOrder < 0
    || sortOrder > 10000
  ) {
    throw new Error("sortOrder must be an integer between 0 and 10000")
  }
  const configJson = JSON.stringify(raw.config)
  if (typeof configJson !== "string") {
    throw new Error("config is required")
  }
  const parsedConfig = parsePartnerThemePackConfig(configJson)
  if (!parsedConfig.success) {
    throw new Error(`Invalid partner theme config: ${parsedConfig.error}`)
  }
  if (!options?.allowLowContrast) {
    const contrast = checkPartnerThemeContrast(parsedConfig.data)
    if (!contrast.ok) {
      const summary = contrast.issues
        .map(
          (i) =>
            `${i.mode} ${i.foregroundToken}/${i.backgroundToken} (${i.ratio.toFixed(2)}:1 < ${i.minimum}:1)`,
        )
        .join("; ")
      throw new Error(`Theme pack failed WCAG AA contrast gate: ${summary}`)
    }
  }
  const normalizedConfigJson = JSON.stringify(parsedConfig.data)
  if (Buffer.byteLength(normalizedConfigJson, "utf8") > MAX_PARTNER_THEME_CONFIG_JSON_BYTES) {
    throw new Error(
      `Serialized config_json exceeds ${MAX_PARTNER_THEME_CONFIG_JSON_BYTES} UTF-8 bytes`,
    )
  }

  let eligibleServerIdsJson: string | null = null
  if (raw.eligibleServerIds !== undefined && raw.eligibleServerIds !== null) {
    const candidateJson = JSON.stringify(raw.eligibleServerIds)
    const eligible = parsePartnerThemeEligibleServerIds(candidateJson)
    if (!eligible.success) {
      throw new Error(`Invalid eligibleServerIds: ${eligible.error}`)
    }
    eligibleServerIdsJson = JSON.stringify(eligible.data)
    if (
      Buffer.byteLength(eligibleServerIdsJson, "utf8")
      > MAX_PARTNER_THEME_ELIGIBLE_SERVER_IDS_JSON_BYTES
    ) {
      throw new Error(
        `Serialized eligible_server_ids_json exceeds ${MAX_PARTNER_THEME_ELIGIBLE_SERVER_IDS_JSON_BYTES} bytes`,
      )
    }
  }

  const now = raw.now === undefined ? new Date().toISOString() : raw.now
  if (typeof now !== "string" || now.length < 1 || now.length > 64) {
    throw new Error("now must be an ISO timestamp string (1..64 chars)")
  }

  return {
    id: raw.id,
    label,
    description,
    status: statusParsed.data,
    sortOrder,
    configJson: normalizedConfigJson,
    eligibleServerIdsJson,
    now,
  }
}

function sqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

export function buildThemePackUpsertSql(bundle: ValidatedThemePackPublishBundle): string {
  const eligibleSql =
    bundle.eligibleServerIdsJson === null ? "NULL" : sqlLiteral(bundle.eligibleServerIdsJson)
  return [
    "INSERT INTO partner_theme_packs (",
    "  id, label, description, status, sort_order, schema_version,",
    "  config_json, eligible_server_ids_json, version, created_at, updated_at",
    ") VALUES (",
    `  ${sqlLiteral(bundle.id)},`,
    `  ${sqlLiteral(bundle.label)},`,
    `  ${sqlLiteral(bundle.description)},`,
    `  ${sqlLiteral(bundle.status)},`,
    `  ${bundle.sortOrder},`,
    "  1,",
    `  ${sqlLiteral(bundle.configJson)},`,
    `  ${eligibleSql},`,
    "  1,",
    `  ${sqlLiteral(bundle.now)},`,
    `  ${sqlLiteral(bundle.now)}`,
    ") ON CONFLICT(id) DO UPDATE SET",
    "  label = excluded.label,",
    "  description = excluded.description,",
    "  status = excluded.status,",
    "  sort_order = excluded.sort_order,",
    "  schema_version = excluded.schema_version,",
    "  config_json = excluded.config_json,",
    "  eligible_server_ids_json = excluded.eligible_server_ids_json,",
    "  version = partner_theme_packs.version + 1,",
    "  updated_at = excluded.updated_at;",
  ].join("\n")
}

export function buildWranglerPublishCommands(params: {
  d1Database: string
  r2Bucket: string
  sqlFilePath: string
  assets: readonly PreparedThemePackAsset[]
  remote: boolean
}): WranglerPublishCommand[] {
  const scopeFlag = params.remote ? "--remote" : "--local"
  const env = { CI: "true", BROWSER: "false" } as const
  const commands: WranglerPublishCommand[] = []
  for (const asset of params.assets) {
    commands.push({
      args: [
        "wrangler",
        "r2",
        "object",
        "put",
        `${params.r2Bucket}/${asset.r2Key}`,
        "--file",
        asset.filePath,
        "--content-type",
        asset.contentType,
        scopeFlag,
      ],
      env,
    })
  }
  commands.push({
    args: [
      "wrangler",
      "d1",
      "execute",
      params.d1Database,
      "--config",
      "src/api/wrangler.toml",
      "--file",
      params.sqlFilePath,
      scopeFlag,
    ],
    env,
  })
  return commands
}

export function parsePublishCliArgs(argv: readonly string[]): PublishCliOptions {
  let specPath = ""
  const assetPaths: string[] = []
  let dryRun = false
  let remote = false
  let d1Database = DEFAULT_D1_DATABASE
  let r2Bucket = DEFAULT_R2_BUCKET

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--spec") {
      specPath = argv[++i] ?? ""
    } else if (arg === "--asset") {
      const path = argv[++i] ?? ""
      if (!path) throw new Error("--asset requires a file path")
      assetPaths.push(path)
    } else if (arg === "--dry-run") {
      dryRun = true
    } else if (arg === "--remote") {
      remote = true
    } else if (arg === "--d1") {
      d1Database = argv[++i] ?? ""
    } else if (arg === "--r2") {
      r2Bucket = argv[++i] ?? ""
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`)
    }
  }
  if (!specPath) throw new Error("Missing required --spec <path>")
  if (!d1Database) throw new Error("Missing value for --d1")
  if (!r2Bucket) throw new Error("Missing value for --r2")
  return { specPath, assetPaths, dryRun, remote, d1Database, r2Bucket }
}

function resolveRasterExtension(filePath: string): "webp" | "png" | "avif" {
  const ext = extname(filePath).toLowerCase().slice(1)
  if (ext === "webp" || ext === "png" || ext === "avif") return ext
  throw new Error(`Unsupported theme pack asset extension "${ext}" (expected webp, png, or avif)`)
}

export function runPublishCli(
  argv: readonly string[],
  deps?: {
    runCommand?: (args: string[], env: Readonly<Record<string, string>>) => void
  },
): {
  dryRun: boolean
  bundle: ValidatedThemePackPublishBundle
  assets: PreparedThemePackAsset[]
  sql: string
  commands: WranglerPublishCommand[]
} {
  const opts = parsePublishCliArgs(argv)
  const rawSpec = JSON.parse(readFileSync(resolve(opts.specPath), "utf8")) as unknown
  const bundle = validateThemePackPublishBundle(rawSpec)
  const assets: PreparedThemePackAsset[] = opts.assetPaths.map((assetPath) => {
    const absPath = resolve(assetPath)
    const ext = resolveRasterExtension(absPath)
    const bytes = new Uint8Array(readFileSync(absPath))
    return {
      filePath: absPath,
      ...hashThemePackAsset(bundle.id, ext, bytes),
    }
  })
  const sql = buildThemePackUpsertSql(bundle)
  const tempDir = mkdtempSync(join(tmpdir(), "alook-theme-pack-"))
  const sqlFilePath = join(tempDir, `${bundle.id}.sql`)
  try {
    writeFileSync(sqlFilePath, `${sql}\n`, "utf8")
    const commands = buildWranglerPublishCommands({
      d1Database: opts.d1Database,
      r2Bucket: opts.r2Bucket,
      sqlFilePath,
      assets,
      remote: opts.remote,
    })
    if (!opts.dryRun) {
      const runner =
        deps?.runCommand
        ?? ((args: string[], env: Readonly<Record<string, string>>) => {
          execFileSync("pnpm", ["exec", ...args], {
            stdio: "inherit",
            env: { ...process.env, ...env },
          })
        })
      for (const cmd of commands) {
        runner(cmd.args, cmd.env)
      }
    }
    return { dryRun: opts.dryRun, bundle, assets, sql, commands }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

/* c8 ignore start -- CLI entrypoint only runs when executed directly */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = runPublishCli(process.argv.slice(2))
  if (result.dryRun) {
    process.stdout.write(`${result.sql}\n`)
  }
}
/* c8 ignore stop */
