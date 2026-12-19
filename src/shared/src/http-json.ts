export type BoundedHttpJsonFailure = { ok: false; reason: "oversized" | "invalid-json"; byteCount: number }
export type BoundedHttpJsonResult = { ok: true; value: unknown; byteCount: number } | BoundedHttpJsonFailure
export type BoundedHttpTextResult =
  | { ok: true; text: string; byteCount: number }
  | { ok: false; reason: "oversized" | "invalid"; byteCount: number }

export async function readBoundedTextRequest(
  request: Pick<Request, "headers" | "body">,
  maxBytes: number,
): Promise<BoundedHttpTextResult> {
  const contentLength = request.headers.get("content-length")
  if (contentLength !== null) {
    const declared = Number(contentLength)
    if (Number.isSafeInteger(declared) && declared > maxBytes) {
      return { ok: false, reason: "oversized", byteCount: declared }
    }
  }
  const reader = request.body?.getReader()
  if (!reader) return { ok: false, reason: "invalid", byteCount: 0 }
  const chunks: Uint8Array[] = []
  let byteCount = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      byteCount += value.byteLength
      if (byteCount > maxBytes) {
        // Do not await cancel(): on a teed `request.clone()` stream, WHATWG
        // Streams waits for both branches to cancel before resolving cancel().
        void reader.cancel().catch(() => {})
        return { ok: false, reason: "oversized", byteCount }
      }
      chunks.push(value)
    }
  } catch {
    return { ok: false, reason: "invalid", byteCount }
  }
  const bytes = new Uint8Array(byteCount)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    return {
      ok: true,
      text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
      byteCount,
    }
  } catch {
    return { ok: false, reason: "invalid", byteCount }
  }
}

export async function readBoundedJsonRequest(
  request: Pick<Request, "headers" | "body">,
  maxBytes: number,
): Promise<BoundedHttpJsonResult> {
  const read = await readBoundedTextRequest(request, maxBytes)
  if (!read.ok) {
    return {
      ok: false,
      reason: read.reason === "oversized" ? "oversized" : "invalid-json",
      byteCount: read.byteCount,
    }
  }
  try {
    return { ok: true, value: JSON.parse(read.text), byteCount: read.byteCount }
  } catch {
    return { ok: false, reason: "invalid-json", byteCount: read.byteCount }
  }
}
