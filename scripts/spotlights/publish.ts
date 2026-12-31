import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { extname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  collectSpotlightAssetKeys, FEATURE_SPOTLIGHT_ID_RE, FEATURE_SPOTLIGHT_VERSION_RE,
  isFeatureSpotlightStatus, isIsoTimestampString, MAX_FEATURE_SPOTLIGHT_ASSET_BYTES,
  MAX_FEATURE_SPOTLIGHT_PAYLOAD_BYTES, MAX_FEATURE_SPOTLIGHT_PRIORITY,
  MAX_SPOTLIGHT_PACK_SCENE_BYTES, MAX_SPOTLIGHT_SCENE_BYTES,
  SPOTLIGHT_SCENE_ASSET_CONTENT_TYPE, validateFeatureSpotlightPayload,
  validateSpotlightSceneBundle, verifyRasterAssetMagicBytes,
  type FeatureSpotlightPayloadV1, type FeatureSpotlightStatus,
  type SpotlightAssetExtension, type SpotlightRasterFormat,
} from "../../src/shared/src/community/feature-spotlight"

export { MAX_FEATURE_SPOTLIGHT_ASSET_BYTES, MAX_SPOTLIGHT_PACK_SCENE_BYTES, MAX_SPOTLIGHT_SCENE_BYTES }

const DEFAULT_D1_DATABASE = "alook-app"
const DEFAULT_R2_BUCKET = "alook-community-media"
const STAGING_D1_DATABASE = "alook-app-staging"
const STAGING_R2_BUCKET = "alook-community-media-staging"
const WRANGLER_ENV_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
const ALLOWED_SPEC_KEYS = new Set([
  "id", "releaseVersion", "status", "priority", "publishedAt", "expiresAt", "payload", "now",
])
const ASSET_EXT_MIME: Readonly<Record<SpotlightAssetExtension, string>> = {
  webp: "image/webp", png: "image/png", avif: "image/avif", html: SPOTLIGHT_SCENE_ASSET_CONTENT_TYPE,
}

export interface ValidatedSpotlightPublishBundle {
  readonly id: string; readonly releaseVersion: string; readonly status: FeatureSpotlightStatus
  readonly priority: number; readonly publishedAt: string; readonly expiresAt: string
  readonly payload: FeatureSpotlightPayloadV1; readonly payloadJson: string; readonly now: string
}
export interface HashedSpotlightAsset {
  readonly assetKey: string; readonly r2Key: string; readonly contentType: string; readonly sizeBytes: number
}
export interface PreparedSpotlightAsset extends HashedSpotlightAsset { readonly filePath: string }
export interface SpotlightWranglerCommand { readonly args: string[]; readonly env: Readonly<Record<string, string>> }
export interface SpotlightPublishCliOptions {
  readonly specPath: string; readonly assetPaths: string[]; readonly dryRun: boolean
  readonly remote: boolean; readonly envName?: string; readonly d1Database: string; readonly r2Bucket: string
  readonly allowFuturePublishedAt?: boolean
}

export function hashSpotlightAsset(
  spotlightId: string, ext: SpotlightAssetExtension, bytes: Uint8Array,
): HashedSpotlightAsset {
  if (!FEATURE_SPOTLIGHT_ID_RE.test(spotlightId)) throw new Error(`Invalid spotlight id: ${spotlightId}`)
  if (bytes.byteLength === 0) throw new Error("Spotlight asset cannot be empty")
  if (ext === "html") {
    const checked = validateSpotlightSceneBundle(bytes)
    if (!checked.ok) throw new Error(`Invalid spotlight scene bundle: ${checked.reason}`)
  } else {
    if (bytes.byteLength > MAX_FEATURE_SPOTLIGHT_ASSET_BYTES) {
      throw new Error(`Spotlight asset exceeds 256 KiB (${bytes.byteLength} > ${MAX_FEATURE_SPOTLIGHT_ASSET_BYTES})`)
    }
    if (!verifyRasterAssetMagicBytes(ext as SpotlightRasterFormat, bytes)) {
      throw new Error(`Asset bytes do not match ${ext} raster magic bytes`)
    }
  }
  const hash16 = createHash("sha256").update(bytes).digest("hex").slice(0, 16)
  const assetKey = `${spotlightId}/${hash16}.${ext}`
  return { assetKey, r2Key: `spotlights/${assetKey}`, contentType: ASSET_EXT_MIME[ext], sizeBytes: bytes.byteLength }
}

export function validateSpotlightPublishBundle(
  spec: unknown,
  options?: { readonly allowFuturePublishedAt?: boolean },
): ValidatedSpotlightPublishBundle {
  if (typeof spec !== "object" || spec === null || Array.isArray(spec)) {
    throw new Error("Publish spec must be a JSON object")
  }
  const raw = spec as Record<string, unknown>
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_SPEC_KEYS.has(key)) throw new Error(`Unexpected key in publish spec: ${key}`)
  }
  if (typeof raw.id !== "string" || !FEATURE_SPOTLIGHT_ID_RE.test(raw.id)) {
    throw new Error("Invalid feature spotlight id")
  }
  if (typeof raw.releaseVersion !== "string" || !FEATURE_SPOTLIGHT_VERSION_RE.test(raw.releaseVersion)) {
    throw new Error("Invalid releaseVersion")
  }
  const rawStatus = raw.status ?? "draft"
  if (!isFeatureSpotlightStatus(rawStatus)) throw new Error("status must be 'draft', 'active', or 'archived'")
  const priority = raw.priority ?? 100
  const validPriority = typeof priority === "number" && Number.isInteger(priority)
    && priority >= 0 && priority <= MAX_FEATURE_SPOTLIGHT_PRIORITY
  if (!validPriority) throw new Error(`priority must be 0..${MAX_FEATURE_SPOTLIGHT_PRIORITY}`)
  if (!isIsoTimestampString(raw.publishedAt)) throw new Error("publishedAt must be a valid ISO timestamp")
  if (!isIsoTimestampString(raw.expiresAt)) throw new Error("expiresAt must be a valid ISO timestamp")
  if (Date.parse(raw.expiresAt) <= Date.parse(raw.publishedAt) || raw.expiresAt <= raw.publishedAt) {
    throw new Error("expiresAt must be strictly after publishedAt")
  }
  const now = raw.now === undefined ? new Date().toISOString() : raw.now
  if (!isIsoTimestampString(now)) throw new Error("now must be a valid ISO timestamp")
  if (
    rawStatus === "active"
    && !options?.allowFuturePublishedAt
    && Date.parse(raw.publishedAt) > Date.parse(now)
  ) {
    throw new Error(
      `Active spotlight publishedAt (${raw.publishedAt}) is in the future relative to UTC now (${now}); `
      + "pass --allow-future-published-at to schedule intentionally",
    )
  }
  const parsedPayload = validateFeatureSpotlightPayload(raw.payload, raw.id)
  if (!parsedPayload.success) throw new Error(`Invalid feature spotlight payload: ${parsedPayload.error}`)
  const payloadJson = JSON.stringify(parsedPayload.data)
  if (Buffer.byteLength(payloadJson, "utf8") > MAX_FEATURE_SPOTLIGHT_PAYLOAD_BYTES) {
    throw new Error(`Serialized payload_json exceeds ${MAX_FEATURE_SPOTLIGHT_PAYLOAD_BYTES} UTF-8 bytes`)
  }
  return {
    id: raw.id, releaseVersion: raw.releaseVersion, status: rawStatus, priority,
    publishedAt: raw.publishedAt, expiresAt: raw.expiresAt, payload: parsedPayload.data, payloadJson, now,
  }
}

const sqlLiteral = (value: string) => `'${value.replaceAll("'", "''")}'`

export function buildSpotlightUpsertSql(bundle: ValidatedSpotlightPublishBundle): string {
  return [
    "INSERT INTO feature_spotlights (",
    "  id, release_version, status, priority, schema_version,",
    "  payload_json, published_at, expires_at, version, created_at, updated_at",
    ") VALUES (",
    `  ${sqlLiteral(bundle.id)}, ${sqlLiteral(bundle.releaseVersion)},`,
    `  ${sqlLiteral(bundle.status)}, ${bundle.priority}, 1,`,
    `  ${sqlLiteral(bundle.payloadJson)}, ${sqlLiteral(bundle.publishedAt)}, ${sqlLiteral(bundle.expiresAt)},`,
    `  1, ${sqlLiteral(bundle.now)}, ${sqlLiteral(bundle.now)}`,
    ") ON CONFLICT(id) DO UPDATE SET",
    "  release_version = excluded.release_version, status = excluded.status, priority = excluded.priority,",
    "  schema_version = excluded.schema_version, payload_json = excluded.payload_json,",
    "  published_at = excluded.published_at, expires_at = excluded.expires_at,",
    "  version = feature_spotlights.version + 1, updated_at = excluded.updated_at;",
  ].join("\n")
}

export function buildSpotlightWranglerCommands(params: {
  d1Database: string; r2Bucket: string; sqlFilePath: string
  assets: readonly PreparedSpotlightAsset[]; remote: boolean; envName?: string
}): SpotlightWranglerCommand[] {
  const scopeFlag = params.remote ? "--remote" : "--local"
  const env = { CI: "true", BROWSER: "false" } as const
  const commands: SpotlightWranglerCommand[] = params.assets.map((asset) => ({
    args: [
      "wrangler", "r2", "object", "put", `${params.r2Bucket}/${asset.r2Key}`,
      "--file", asset.filePath, "--content-type", asset.contentType, scopeFlag,
    ],
    env,
  }))
  const d1Args = [
    "wrangler", "d1", "execute", params.d1Database,
    "--config", "src/api/wrangler.toml",
    ...(params.envName ? ["--env", params.envName] : []),
    "--file", params.sqlFilePath, scopeFlag,
  ]
  commands.push({ args: d1Args, env })
  return commands
}

export function parseSpotlightPublishArgs(argv: readonly string[]): SpotlightPublishCliOptions {
  let specPath = ""
  const assetPaths: string[] = []
  let apply = false
  let remote = false
  let allowFuturePublishedAt = false
  let envName: string | undefined
  let d1Database: string | undefined
  let r2Bucket: string | undefined
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--spec") specPath = argv[++i] ?? ""
    else if (arg === "--asset") {
      const path = argv[++i] ?? ""
      if (!path) throw new Error("--asset requires a file path")
      assetPaths.push(path)
    } else if (arg === "--apply") apply = true
    else if (arg === "--dry-run") apply = false
    else if (arg === "--remote") remote = true
    else if (arg === "--allow-future-published-at") allowFuturePublishedAt = true
    else if (arg === "--env") {
      const nextEnv = argv[++i] ?? ""
      if (!WRANGLER_ENV_RE.test(nextEnv)) throw new Error(`Invalid value for --env: "${nextEnv}"`)
      envName = nextEnv
    } else if (arg === "--d1") d1Database = argv[++i] ?? ""
    else if (arg === "--r2") r2Bucket = argv[++i] ?? ""
    else throw new Error(`Unknown CLI argument: ${arg}`)
  }
  if (!specPath) throw new Error("Missing required --spec <path>")
  const resolvedD1 = d1Database ?? (envName === "staging" ? STAGING_D1_DATABASE : DEFAULT_D1_DATABASE)
  const resolvedR2 = r2Bucket ?? (envName === "staging" ? STAGING_R2_BUCKET : DEFAULT_R2_BUCKET)
  if (!resolvedD1) throw new Error("Missing value for --d1")
  if (!resolvedR2) throw new Error("Missing value for --r2")
  return {
    specPath, assetPaths, dryRun: !apply, remote,
    ...(envName ? { envName } : {}), d1Database: resolvedD1, r2Bucket: resolvedR2,
    ...(allowFuturePublishedAt ? { allowFuturePublishedAt: true } : {}),
  }
}

function resolveAssetExtension(filePath: string): SpotlightAssetExtension {
  const ext = extname(filePath).toLowerCase().slice(1)
  if (ext === "webp" || ext === "png" || ext === "avif" || ext === "html") return ext
  throw new Error(`Unsupported spotlight asset extension "${ext}" (expected webp, png, avif, or html)`)
}

export function runSpotlightPublishCli(
  argv: readonly string[],
  deps?: { runCommand?: (args: string[], env: Readonly<Record<string, string>>) => void },
): {
  dryRun: boolean; bundle: ValidatedSpotlightPublishBundle
  assets: PreparedSpotlightAsset[]; sql: string; commands: SpotlightWranglerCommand[]
} {
  const opts = parseSpotlightPublishArgs(argv)
  const bundle = validateSpotlightPublishBundle(
    JSON.parse(readFileSync(resolve(opts.specPath), "utf8")) as unknown,
    { allowFuturePublishedAt: opts.allowFuturePublishedAt },
  )
  let totalSceneBytes = 0
  const assets: PreparedSpotlightAsset[] = opts.assetPaths.map((assetPath) => {
    const absPath = resolve(assetPath)
    const ext = resolveAssetExtension(absPath)
    const hashed = hashSpotlightAsset(bundle.id, ext, new Uint8Array(readFileSync(absPath)))
    if (ext === "html") totalSceneBytes += hashed.sizeBytes
    return { filePath: absPath, ...hashed }
  })
  if (totalSceneBytes > MAX_SPOTLIGHT_PACK_SCENE_BYTES) {
    throw new Error(
      `Total spotlight scene bytes exceed 256 KiB (${totalSceneBytes} > ${MAX_SPOTLIGHT_PACK_SCENE_BYTES})`,
    )
  }
  const suppliedKeys = new Set(assets.map((asset) => asset.assetKey))
  for (const requiredKey of collectSpotlightAssetKeys(bundle.payload)) {
    if (!suppliedKeys.has(requiredKey)) throw new Error(`Missing --asset matching payload asset key: ${requiredKey}`)
  }
  const sql = buildSpotlightUpsertSql(bundle)
  const tempDir = mkdtempSync(join(tmpdir(), "alook-spotlight-"))
  const sqlFilePath = join(tempDir, `${bundle.id}.sql`)
  try {
    writeFileSync(sqlFilePath, `${sql}\n`, "utf8")
    const commands = buildSpotlightWranglerCommands({
      d1Database: opts.d1Database, r2Bucket: opts.r2Bucket, sqlFilePath, assets,
      remote: opts.remote, ...(opts.envName ? { envName: opts.envName } : {}),
    })
    if (!opts.dryRun) {
      const runner = deps?.runCommand ?? ((args: string[], env: Readonly<Record<string, string>>) => {
        execFileSync("pnpm", ["exec", ...args], { stdio: "inherit", env: { ...process.env, ...env } })
      })
      for (const cmd of commands) runner(cmd.args, cmd.env)
    }
    return { dryRun: opts.dryRun, bundle, assets, sql, commands }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

/* c8 ignore start -- CLI entrypoint only runs when executed directly */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = runSpotlightPublishCli(process.argv.slice(2))
  if (result.dryRun) process.stdout.write(`${result.sql}\n`)
}
/* c8 ignore stop */
