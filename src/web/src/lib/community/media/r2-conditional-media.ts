import { withR2Retry } from "@alook/shared/r2-retry"

function isInvalidConditionalEtagError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return error instanceof TypeError || /invalid etag|etag/i.test(message)
}

export async function getConditionalMediaResponse(
  bucket: Pick<R2Bucket, "get">,
  key: string,
  req: Pick<Request, "headers">,
  options: {
    cacheControl: string
    defaultContentType?: string
    includeContentTypeOn304?: boolean
  },
): Promise<Response | null> {
  const ifNoneMatch = req.headers.get("if-none-match")
  let obj: R2Object | R2ObjectBody | null
  let conditionalApplied = false

  if (ifNoneMatch) {
    try {
      obj = await withR2Retry(
        () => bucket.get(key, { onlyIf: new Headers({ "if-none-match": ifNoneMatch }) }),
        { op: "get" },
      )
      conditionalApplied = true
    } catch (error) {
      if (!isInvalidConditionalEtagError(error)) throw error
      obj = await withR2Retry(() => bucket.get(key), { op: "get" })
    }
  } else {
    obj = await withR2Retry(() => bucket.get(key), { op: "get" })
  }

  if (!obj) return null

  const etag = obj.httpEtag
  const body = "body" in obj ? (obj as R2ObjectBody).body : null
  const notModified = Boolean(ifNoneMatch) && (
    (conditionalApplied && !body)
    || (Boolean(etag) && ifNoneMatch === etag)
  )

  if (notModified) {
    const headers = new Headers({ "Cache-Control": options.cacheControl })
    if (options.includeContentTypeOn304) {
      headers.set("Content-Type", obj.httpMetadata?.contentType ?? options.defaultContentType ?? "image/png")
    }
    if (etag) headers.set("ETag", etag)
    return new Response(null, { status: 304, headers })
  }

  if (!body) return null

  return new Response(body, {
    headers: {
      "Content-Type": obj.httpMetadata?.contentType ?? options.defaultContentType ?? "image/png",
      "Cache-Control": options.cacheControl,
      ...(etag ? { ETag: etag } : {}),
    },
  })
}
