const WEB_BUILD_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/
const CANONICAL_PROBE_TIMEOUT_MS = 5_000

const CHUNK_LOAD_ERROR_PATTERN =
  /\bChunkLoadError\b|Loading (?:CSS )?chunk\b|Failed to load chunk\b|Failed to fetch dynamically imported module\b|Importing a module script failed\b|error loading dynamically imported module\b|Unable to preload CSS\b/i

export function isValidWebBuildId(value: unknown): value is string {
  return typeof value === "string" && WEB_BUILD_ID_PATTERN.test(value)
}

export function isChunkLoadError(error: unknown, depth = 0): boolean {
  if (depth > 3 || !error || typeof error !== "object") return false
  const record = error as { name?: unknown; message?: unknown; cause?: unknown }
  if (record.name === "ChunkLoadError") return true
  if (typeof record.message === "string" && CHUNK_LOAD_ERROR_PATTERN.test(record.message)) return true
  if (record.cause !== undefined && record.cause !== error) {
    return isChunkLoadError(record.cause, depth + 1)
  }
  return false
}

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12
}

function parseMetaAttributes(html: string, start: number): { end: number; name?: string; content?: string } {
  let i = start
  const len = html.length
  let metaName: string | undefined
  let metaContent: string | undefined

  while (i < len) {
    while (i < len && isWhitespace(html.charCodeAt(i))) i += 1
    if (i >= len) break
    const ch = html[i]
    if (ch === ">") return { end: i + 1, name: metaName, content: metaContent }
    if (ch === "/") {
      i += 1
      if (i < len && html[i] === ">") return { end: i + 1, name: metaName, content: metaContent }
      continue
    }

    const nameStart = i
    while (i < len) {
      const code = html.charCodeAt(i)
      if (isWhitespace(code) || code === 61 || code === 62 || code === 47) break
      i += 1
    }
    const attrName = html.slice(nameStart, i).toLowerCase()
    while (i < len && isWhitespace(html.charCodeAt(i))) i += 1

    let attrValue = ""
    if (i < len && html[i] === "=") {
      i += 1
      while (i < len && isWhitespace(html.charCodeAt(i))) i += 1
      if (i < len && (html[i] === "\"" || html[i] === "'")) {
        const quote = html[i]
        i += 1
        const valStart = i
        const closeIdx = html.indexOf(quote, i)
        if (closeIdx === -1) return { end: len, name: metaName, content: metaContent }
        attrValue = html.slice(valStart, closeIdx)
        i = closeIdx + 1
      } else {
        const valStart = i
        while (i < len) {
          const code = html.charCodeAt(i)
          if (isWhitespace(code) || code === 62) break
          i += 1
        }
        attrValue = html.slice(valStart, i)
      }
    }

    if (attrName === "name" && metaName === undefined) metaName = attrValue
    if (attrName === "content" && metaContent === undefined) metaContent = attrValue
  }

  return { end: len, name: metaName, content: metaContent }
}

export function extractMetaWebBuildId(html: string): string | null {
  const lower = html.toLowerCase()
  const len = html.length
  let i = 0

  while (i < len) {
    const lt = html.indexOf("<", i)
    if (lt === -1) return null
    if (lower.startsWith("<!--", lt)) {
      const close = html.indexOf("-->", lt + 4)
      if (close === -1) return null
      i = close + 3
      continue
    }
    if (lower.startsWith("</head", lt)) {
      const next = lower.charCodeAt(lt + 6)
      if (Number.isNaN(next) || next === 62 || isWhitespace(next)) return null
    }
    if (lower.startsWith("<script", lt) && (lt + 7 < len) && (isWhitespace(lower.charCodeAt(lt + 7)) || lower[lt + 7] === ">" || lower[lt + 7] === "/")) {
      const close = lower.indexOf("</script", lt + 7)
      if (close === -1) return null
      const closeGt = html.indexOf(">", close + 8)
      i = closeGt === -1 ? len : closeGt + 1
      continue
    }
    if (lower.startsWith("<style", lt) && (lt + 6 < len) && (isWhitespace(lower.charCodeAt(lt + 6)) || lower[lt + 6] === ">" || lower[lt + 6] === "/")) {
      const close = lower.indexOf("</style", lt + 6)
      if (close === -1) return null
      const closeGt = html.indexOf(">", close + 7)
      i = closeGt === -1 ? len : closeGt + 1
      continue
    }
    if (lower.startsWith("<meta", lt) && lt + 5 < len && (isWhitespace(lower.charCodeAt(lt + 5)) || lower[lt + 5] === "/")) {
      const parsed = parseMetaAttributes(html, lt + 5)
      if (parsed.name?.trim().toLowerCase() === "alook-web-build") {
        const candidate = parsed.content?.trim()
        return candidate && isValidWebBuildId(candidate) ? candidate : null
      }
      i = parsed.end
      continue
    }
    i = lt + 1
  }

  return null
}

export async function probeCanonicalDocumentBuild(
  origin: string,
  timeoutMs = CANONICAL_PROBE_TIMEOUT_MS,
): Promise<string | null> {
  if (typeof fetch !== "function") return null
  let targetUrl: string
  try {
    targetUrl = new URL("/c", origin).href
  } catch {
    return null
  }
  const controller = typeof AbortController === "function" ? new AbortController() : null
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller?.abort()
      reject(new Error("Canonical document probe timed out"))
    }, timeoutMs)
  })

  try {
    const response = await Promise.race([
      fetch(targetUrl, {
        cache: "no-store",
        redirect: "error",
        mode: "same-origin",
        credentials: "omit",
        ...(controller ? { signal: controller.signal } : {}),
      }),
      timeoutPromise,
    ])
    if (!response.ok || response.status !== 200 || response.redirected) return null
    const mediaType = (response.headers?.get("content-type") ?? "").split(";", 1)[0]?.trim().toLowerCase()
    if (mediaType !== "text/html") return null
    const html = await Promise.race([response.text(), timeoutPromise])
    return extractMetaWebBuildId(html)
  } catch {
    return null
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
