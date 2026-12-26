import { fetchR2MediaObject } from "@alook/shared/media-edge"
import { withR2Retry } from "./r2-retry"

export async function getConditionalMediaResponse(
  bucket: Pick<R2Bucket, "get">,
  key: string,
  req: Pick<Request, "headers"> & { method?: string },
  options: {
    cacheControl: string
    defaultContentType?: string
    includeContentTypeOn304?: boolean
  },
): Promise<Response | null> {
  const isHead = req.method === "HEAD"
  const result = await withR2Retry(
    () =>
      fetchR2MediaObject(bucket, key, {
        isHead,
        ifNoneMatch: req.headers.get("if-none-match"),
        preferHead: false,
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
