import { withR2Retry } from "./r2-retry"

function isInvalidConditionalEtagError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return error instanceof TypeError || /invalid etag|etag/i.test(message)
}

export type ApiConditionalR2ObjectResult =
  | { kind: "missing" }
  | { kind: "not-modified"; object: R2Object; etag: string | null }
  | { kind: "body"; object: R2ObjectBody; etag: string | null }

export async function getConditionalR2Object(
  bucket: Pick<R2Bucket, "get">,
  key: string,
  headers: Pick<Headers, "get">,
  options: {
    maxRetries?: number
    retryNetworkLoss?: boolean
    signal?: AbortSignal
  } = {},
): Promise<ApiConditionalR2ObjectResult> {
  const ifNoneMatch = headers.get("if-none-match")
  const retryOpts = {
    op: "get",
    maxRetries: options.maxRetries,
    retryNetworkLoss: options.retryNetworkLoss,
    signal: options.signal,
  }
  let obj: R2Object | R2ObjectBody | null
  let conditionalApplied = false

  if (ifNoneMatch) {
    try {
      obj = await withR2Retry(
        () => bucket.get(key, { onlyIf: new Headers({ "if-none-match": ifNoneMatch }) }),
        retryOpts,
      )
      conditionalApplied = true
    } catch (error) {
      if (!isInvalidConditionalEtagError(error)) throw error
      obj = await withR2Retry(() => bucket.get(key), retryOpts)
    }
  } else {
    obj = await withR2Retry(() => bucket.get(key), retryOpts)
  }

  if (!obj) return { kind: "missing" }

  const etag = obj.httpEtag ?? null
  const body = "body" in obj ? (obj as R2ObjectBody).body : null
  const notModified = Boolean(ifNoneMatch) && (
    (conditionalApplied && !body)
    || (Boolean(etag) && ifNoneMatch === etag)
  )

  if (notModified) {
    if (body) {
      await body.cancel().catch(() => undefined)
    }
    return { kind: "not-modified", object: obj, etag }
  }

  if (!body) return { kind: "missing" }
  return { kind: "body", object: obj as R2ObjectBody, etag }
}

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
  const result = await getConditionalR2Object(bucket, key, req.headers)
  if (result.kind === "missing") return null

  if (result.kind === "not-modified") {
    const headers = new Headers({ "Cache-Control": options.cacheControl })
    if (options.includeContentTypeOn304) {
      headers.set(
        "Content-Type",
        result.object.httpMetadata?.contentType ?? options.defaultContentType ?? "image/png",
      )
    }
    if (result.etag) headers.set("ETag", result.etag)
    return new Response(null, { status: 304, headers })
  }

  const headers = {
    "Content-Type":
      result.object.httpMetadata?.contentType ?? options.defaultContentType ?? "image/png",
    "Cache-Control": options.cacheControl,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none'",
    ...(result.etag ? { ETag: result.etag } : {}),
  }
  if (req.method === "HEAD") {
    await result.object.body?.cancel?.().catch(() => undefined)
    return new Response(null, { headers })
  }

  return new Response(result.object.body, { headers })
}
