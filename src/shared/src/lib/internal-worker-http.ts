const JSON_MEDIA_TYPE = "application/json"

async function timingSafeEqualStrings(left: string, right: string): Promise<boolean> {
  const encoder = new TextEncoder()
  const [leftDigest, rightDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(left)),
    crypto.subtle.digest("SHA-256", encoder.encode(right)),
  ])
  const a = new Uint8Array(leftDigest)
  const b = new Uint8Array(rightDigest)
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a[i]! ^ b[i]!
  return diff === 0
}

export function isJsonContentType(contentType: string | null): boolean {
  return (contentType ?? "").split(";", 1)[0]?.trim().toLowerCase() === JSON_MEDIA_TYPE
}

export async function guardInternalWorkerHttpRequest(
  request: Request,
  options: {
    internalToken?: string
    requireJson?: boolean
    requireToken?: boolean
  } = {},
): Promise<Response | null> {
  if (request.headers.has("Origin")) {
    return new Response("Forbidden", { status: 403 })
  }
  const hasTokenOption = options.internalToken !== undefined
  const expectedToken = options.internalToken?.trim()
  if ((options.requireToken || hasTokenOption) && !expectedToken) {
    return new Response("Unauthorized", { status: 401 })
  }
  if (expectedToken) {
    const auth = request.headers.get("Authorization") ?? ""
    const provided = auth.startsWith("Bearer ") ? auth.slice(7).trim() : ""
    if (!provided || !(await timingSafeEqualStrings(provided, expectedToken))) {
      return new Response("Unauthorized", { status: 401 })
    }
  }
  if (options.requireJson && !isJsonContentType(request.headers.get("Content-Type"))) {
    return new Response("Unsupported Media Type", { status: 415 })
  }
  return null
}
