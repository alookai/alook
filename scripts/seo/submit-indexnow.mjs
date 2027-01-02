import { readFileSync } from "node:fs"
import { basename, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

export const DEFAULT_HOST = "alook.ai"
export const DEFAULT_ORIGIN = `https://${DEFAULT_HOST}`
export const DEFAULT_SITEMAP_URL = `${DEFAULT_ORIGIN}/sitemap.xml`
export const DEFAULT_INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow"
export const DEFAULT_INDEXNOW_KEY = "9e13112945a2377d2cc34382b88296d3"
export const INDEXNOW_MAX_BATCH_SIZE = 10_000

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)))
export const DEFAULT_KEY_FILE = resolve(REPO_ROOT, "src/web/public", `${DEFAULT_INDEXNOW_KEY}.txt`)

const KEY_HEX_PATTERN = /^[a-f0-9]{32}$/

// Fail-closed route guard: never submit authenticated app, auth, invite, API, or internal routes.
export const DISALLOWED_PATH_SEGMENTS = Object.freeze([
  "/c",
  "/d",
  "/sign-in",
  "/w",
  "/api",
  "/analytics-events",
  "/p",
  "/invite",
  "/studio",
  "/workspaces",
  "/_locales",
])

const LOCALE_PREFIX_RE = /^\/(?:en|zh-cn|zh-tw|ja|ko)(?=\/|$)/

const XML_ENTITIES = Object.freeze({
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
})

function unescapeXmlEntities(value) {
  return value.replace(/&(?:amp|lt|gt|quot|apos);/g, (entity) => XML_ENTITIES[entity] ?? entity)
}

export function extractSitemapLocs(xmlText) {
  if (typeof xmlText !== "string" || xmlText.trim().length === 0) {
    throw new Error("Sitemap XML is empty.")
  }
  if (/<sitemapindex(?:\s|>)/i.test(xmlText)) {
    throw new Error("Sitemap index documents are not supported; supply a concrete urlset sitemap.xml.")
  }
  if (!/<urlset(?:\s|>)/i.test(xmlText)) {
    throw new Error("Invalid sitemap XML: missing <urlset> root element.")
  }

  const locs = []
  const locPattern = /<loc\b[^>]*>([\s\S]*?)<\/loc>/gi
  for (const match of xmlText.matchAll(locPattern)) {
    let raw = match[1].trim()
    const cdataMatch = raw.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/)
    if (cdataMatch) {
      raw = cdataMatch[1].trim()
    } else {
      raw = unescapeXmlEntities(raw).trim()
    }
    if (raw.length > 0) {
      locs.push(raw)
    }
  }

  if (locs.length === 0) {
    throw new Error("Sitemap XML contains zero <loc> entries.")
  }

  return locs
}

function matchesDisallowedPath(pathname) {
  const lower = pathname.toLowerCase()
  const stripped = lower.replace(LOCALE_PREFIX_RE, "") || "/"
  const candidates = stripped === lower ? [lower] : [lower, stripped]
  for (const candidate of candidates) {
    for (const prefix of DISALLOWED_PATH_SEGMENTS) {
      if (candidate === prefix || candidate.startsWith(`${prefix}/`)) {
        return prefix
      }
    }
    if (candidate.startsWith("/analytics-events.")) {
      return "/analytics-events"
    }
  }
  return null
}

export function validatePublicSitemapUrl(rawUrl, options = {}) {
  const allowedOrigin = options.allowedOrigin ?? DEFAULT_ORIGIN

  if (typeof rawUrl !== "string" || rawUrl.trim() !== rawUrl || rawUrl.length === 0) {
    return { ok: false, url: String(rawUrl), reason: "invalid-url" }
  }
  if (rawUrl.includes("?")) {
    return { ok: false, url: rawUrl, reason: "query-not-allowed" }
  }
  if (rawUrl.includes("#")) {
    return { ok: false, url: rawUrl, reason: "hash-not-allowed" }
  }
  if (rawUrl.includes("\\")) {
    return { ok: false, url: rawUrl, reason: "backslash-not-allowed" }
  }

  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    return { ok: false, url: rawUrl, reason: "malformed-url" }
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, url: rawUrl, reason: `disallowed-protocol:${parsed.protocol}` }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, url: rawUrl, reason: "credentials-not-allowed" }
  }
  if (parsed.origin !== allowedOrigin || parsed.port !== "") {
    return { ok: false, url: rawUrl, reason: `disallowed-origin:${parsed.origin}` }
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    return { ok: false, url: rawUrl, reason: "query-or-hash-not-allowed" }
  }

  const rawPathname = parsed.pathname
  if (!rawPathname.startsWith("/") || rawPathname.includes("//")) {
    return { ok: false, url: rawUrl, reason: "invalid-pathname" }
  }

  let decodedPathname
  try {
    decodedPathname = decodeURIComponent(rawPathname)
  } catch {
    return { ok: false, url: rawUrl, reason: "malformed-percent-encoding" }
  }

  if (
    decodedPathname.includes("\\")
    || decodedPathname.includes("//")
    || decodedPathname.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    return { ok: false, url: rawUrl, reason: "path-traversal-not-allowed" }
  }

  const blockedRaw = matchesDisallowedPath(rawPathname)
  if (blockedRaw) {
    return { ok: false, url: rawUrl, reason: `disallowed-path:${blockedRaw}` }
  }
  const blockedDecoded = matchesDisallowedPath(decodedPathname)
  if (blockedDecoded) {
    return { ok: false, url: rawUrl, reason: `disallowed-path:${blockedDecoded}` }
  }

  return { ok: true, url: rawUrl }
}

export function validateSitemapUrls(rawUrls, options = {}) {
  const seen = new Set()
  const allowed = []
  const rejected = []
  let duplicatesRemoved = 0

  for (const rawUrl of rawUrls) {
    if (seen.has(rawUrl)) {
      duplicatesRemoved += 1
      continue
    }
    seen.add(rawUrl)
    const verdict = validatePublicSitemapUrl(rawUrl, options)
    if (verdict.ok) {
      allowed.push(verdict.url)
    } else {
      rejected.push(verdict)
    }
  }

  return {
    totalLocs: rawUrls.length,
    uniqueUrls: seen.size,
    duplicatesRemoved,
    allowed,
    rejected,
  }
}

export function readAndVerifyKeyFile(keyFilePath = DEFAULT_KEY_FILE) {
  const resolvedPath = resolve(keyFilePath)
  const content = readFileSync(resolvedPath, "utf8")
  if (!KEY_HEX_PATTERN.test(content)) {
    throw new Error(
      `IndexNow key file ${resolvedPath} must contain strictly a 32-character lowercase hexadecimal key with no extra whitespace.`,
    )
  }
  const expectedFileName = `${content}.txt`
  if (basename(resolvedPath) !== expectedFileName) {
    throw new Error(
      `IndexNow key filename mismatch: expected ${expectedFileName}, got ${basename(resolvedPath)}.`,
    )
  }
  return content
}

export function chunkArray(items, batchSize = INDEXNOW_MAX_BATCH_SIZE) {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > INDEXNOW_MAX_BATCH_SIZE) {
    throw new Error(`Invalid batch size: ${batchSize} (must be integer 1..${INDEXNOW_MAX_BATCH_SIZE}).`)
  }
  const chunks = []
  for (let index = 0; index < items.length; index += batchSize) {
    chunks.push(items.slice(index, index + batchSize))
  }
  return chunks
}

export async function submitIndexNow(options = {}) {
  const {
    sitemapUrl = DEFAULT_SITEMAP_URL,
    sitemapFile = undefined,
    keyFile = DEFAULT_KEY_FILE,
    endpoint = DEFAULT_INDEXNOW_ENDPOINT,
    host = DEFAULT_HOST,
    dryRun = false,
    batchSize = INDEXNOW_MAX_BATCH_SIZE,
    fetchImpl = globalThis.fetch,
  } = options

  const key = readAndVerifyKeyFile(keyFile)
  const keyLocation = `https://${host}/${key}.txt`

  let xmlText
  if (sitemapFile) {
    xmlText = readFileSync(resolve(sitemapFile), "utf8")
  } else {
    if (typeof fetchImpl !== "function") {
      throw new Error("Global fetch is unavailable.")
    }
    const response = await fetchImpl(sitemapUrl, {
      method: "GET",
      headers: { accept: "application/xml, text/xml;q=0.9, */*;q=0.1" },
    })
    if (!response.ok) {
      throw new Error(`Failed to fetch sitemap ${sitemapUrl}: HTTP ${response.status} ${response.statusText}`)
    }
    xmlText = await response.text()
  }

  const rawLocs = extractSitemapLocs(xmlText)
  const validation = validateSitemapUrls(rawLocs, { allowedOrigin: `https://${host}` })

  if (validation.rejected.length > 0) {
    const details = validation.rejected
      .map((item) => `  - ${item.url} (${item.reason})`)
      .join("\n")
    throw new Error(
      `Fail-closed abort: ${validation.rejected.length} disallowed URL(s) detected in sitemap. Nothing was submitted.\n${details}`,
    )
  }

  const batches = chunkArray(validation.allowed, batchSize)

  if (dryRun) {
    return {
      mode: "dry-run",
      host,
      keyLocation,
      source: sitemapFile ? resolve(sitemapFile) : sitemapUrl,
      totalLocs: validation.totalLocs,
      uniqueUrls: validation.uniqueUrls,
      duplicatesRemoved: validation.duplicatesRemoved,
      submittedCount: 0,
      batches: batches.length,
      urls: validation.allowed,
    }
  }

  if (typeof fetchImpl !== "function") {
    throw new Error("Global fetch is unavailable.")
  }

  const batchResults = []
  for (let index = 0; index < batches.length; index += 1) {
    const urlList = batches[index]
    const payload = {
      host,
      key,
      keyLocation,
      urlList,
    }
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload),
    })
    if (response.status !== 200 && response.status !== 202) {
      const bodyText = (await response.text().catch(() => "")).trim().slice(0, 300)
      throw new Error(
        `IndexNow submission failed for batch ${index + 1}/${batches.length}: HTTP ${response.status} ${response.statusText}${bodyText ? ` — ${bodyText}` : ""}`,
      )
    }
    batchResults.push({
      batch: index + 1,
      count: urlList.length,
      status: response.status,
    })
  }

  return {
    mode: "submit",
    host,
    keyLocation,
    endpoint,
    source: sitemapFile ? resolve(sitemapFile) : sitemapUrl,
    totalLocs: validation.totalLocs,
    uniqueUrls: validation.uniqueUrls,
    duplicatesRemoved: validation.duplicatesRemoved,
    submittedCount: validation.allowed.length,
    batches: batchResults.length,
    batchResults,
    urls: validation.allowed,
  }
}

export function parseCliArgs(argv) {
  const options = {
    sitemapUrl: DEFAULT_SITEMAP_URL,
    sitemapFile: undefined,
    keyFile: DEFAULT_KEY_FILE,
    endpoint: DEFAULT_INDEXNOW_ENDPOINT,
    batchSize: INDEXNOW_MAX_BATCH_SIZE,
    dryRun: false,
  }

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => {
      if (index + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`)
      }
      index += 1
      return argv[index]
    }

    if (arg === "--dry-run") options.dryRun = true
    else if (arg === "--sitemap-url") options.sitemapUrl = next()
    else if (arg === "--sitemap-file") options.sitemapFile = next()
    else if (arg === "--key-file") options.keyFile = next()
    else if (arg === "--endpoint") options.endpoint = next()
    else if (arg === "--batch-size") options.batchSize = Number(next())
    else throw new Error(`Unknown option: ${arg}`)
  }

  return options
}

export async function runCli(argv = process.argv.slice(2), deps = {}) {
  const stdout = deps.stdout ?? process.stdout
  const stderr = deps.stderr ?? process.stderr

  try {
    const options = parseCliArgs(argv)
    const result = await submitIndexNow({
      ...options,
      fetchImpl: deps.fetchImpl ?? globalThis.fetch,
    })

    const header = [
      `IndexNow sitemap sync (${result.mode})`,
      `Source: ${result.source}`,
      `Host: ${result.host}`,
      `Key location: ${result.keyLocation}`,
      `Total <loc> entries: ${result.totalLocs} (unique: ${result.uniqueUrls}, duplicates removed: ${result.duplicatesRemoved})`,
      `Allowed URLs: ${result.urls.length}, Batches: ${result.batches}`,
    ]
    if (result.mode === "dry-run") {
      header.push("Dry-run enabled: 0 requests sent to IndexNow.")
      header.push("URLs queued:")
      for (const url of result.urls) {
        header.push(`  - ${url}`)
      }
    } else {
      header.push(`Submitted URLs: ${result.submittedCount}`)
      for (const batch of result.batchResults) {
        header.push(`  - Batch ${batch.batch}: ${batch.count} URLs -> HTTP ${batch.status}`)
      }
    }
    stdout.write(`${header.join("\n")}\n`)
    return 0
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    stderr.write(`Error: ${message}\n`)
    return 1
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
  process.exit(await runCli())
}
