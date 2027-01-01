import { fetchR2MediaObject } from "@alook/shared/media-edge"
import {
  verifyRasterAssetMagicBytes,
  type PartnerThemeRasterExtension,
} from "@alook/shared/partner-theme-pack"
import { apiErrorResponse } from "./api-error"
import { withR2Retry } from "./r2-retry"

const MAGIC_PEEK_MIN_BYTES = 16

export async function peekAndVerifyRasterStream(
  res: Response,
  ext: PartnerThemeRasterExtension,
): Promise<
  { readonly ok: true; readonly body: ReadableStream<Uint8Array> } | { readonly ok: false }
> {
  if (!res.body) return { ok: false }
  const reader = res.body.getReader()
  const buffered: Uint8Array[] = []
  let collected = 0
  try {
    while (collected < MAGIC_PEEK_MIN_BYTES) {
      const step = await reader.read()
      if (step.done) break
      if (step.value && step.value.byteLength > 0) {
        buffered.push(step.value)
        collected += step.value.byteLength
      }
    }
  } catch (err) {
    void reader.cancel().catch(() => undefined)
    throw err
  }
  const head = new Uint8Array(collected)
  let offset = 0
  for (const chunk of buffered) {
    head.set(chunk, offset)
    offset += chunk.byteLength
  }
  if (!verifyRasterAssetMagicBytes(ext, head)) {
    void reader.cancel().catch(() => undefined)
    return { ok: false }
  }
  let idx = 0
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (idx < buffered.length) {
        controller.enqueue(buffered[idx++]!)
        return
      }
      const next = await reader.read()
      if (next.done) {
        controller.close()
      } else if (next.value) {
        controller.enqueue(next.value)
      }
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
  return { ok: true, body }
}

export async function getConditionalMediaResponse(
  bucket: Pick<R2Bucket, "get">,
  key: string,
  req: Pick<Request, "headers"> & { method?: string },
  options: {
    cacheControl: string
    defaultContentType?: string
    includeContentTypeOn304?: boolean
    maxBytes?: number
  },
): Promise<Response | null> {
  const isHead = req.method === "HEAD"
  const result = await withR2Retry(
    () =>
      fetchR2MediaObject(bucket, key, {
        isHead,
        ifNoneMatch: req.headers.get("if-none-match"),
      }),
    { op: "get" },
  )
  if (result.kind === "missing" || result.kind === "range-invalid") return null

  const fallbackType = options.defaultContentType ?? "image/png"
  if (result.kind === "not-modified") {
    const headers = new Headers({ "Cache-Control": options.cacheControl })
    if (options.includeContentTypeOn304) {
      headers.set("Content-Type", result.contentType ?? fallbackType)
    }
    if (result.etag) headers.set("ETag", result.etag)
    return new Response(null, { status: 304, headers })
  }

  if (options.maxBytes !== undefined && result.obj.size > options.maxBytes) {
    if ("body" in result.obj) void result.obj.body.cancel().catch(() => undefined)
    return apiErrorResponse(413, "media_too_large", "Media asset exceeds maximum size", undefined, {
      "Cache-Control": "no-store",
    })
  }

  const headers = {
    "Content-Type": result.obj.httpMetadata?.contentType ?? fallbackType,
    "Cache-Control": options.cacheControl,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none'",
    ...(result.etag ? { ETag: result.etag } : {}),
  }
  if (isHead || !("body" in result.obj)) return new Response(null, { headers })
  return new Response(result.obj.body, { headers })
}
