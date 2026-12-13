function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]"
  )
}

export function isCookieHumanSameOrigin(req: Pick<Request, "headers" | "url">): boolean {
  const originHeader = req.headers.get("Origin")
  if (!originHeader) return false

  let originUrl: URL
  try {
    originUrl = new URL(originHeader)
  } catch {
    return false
  }

  if (originHeader !== originUrl.origin) return false

  const requestUrl = new URL(req.url)
  if (originUrl.origin === requestUrl.origin) return true

  return (
    isLoopbackHostname(originUrl.hostname)
    && isLoopbackHostname(requestUrl.hostname)
    && req.headers.get("Host") === originUrl.host
  )
}

export function sameOriginHeaderUrl(request: Pick<Request, "headers" | "url">): URL | null {
  const origin = request.headers.get("Origin")
  if (!origin) return null
  try {
    const url = new URL(origin)
    if ((url.protocol !== "http:" && url.protocol !== "https:") || origin !== url.origin) {
      return null
    }
    const forwardedHost = request.headers.get("x-forwarded-host")?.split(",", 1)[0]?.trim()
    const requestHost = request.headers.get("host")?.trim()
    const expectedHost = forwardedHost || requestHost || new URL(request.url).host
    return expectedHost.toLowerCase() === url.host.toLowerCase() ? url : null
  } catch {
    return null
  }
}

export function resolveClientIp(request: Pick<Request, "headers">): string {
  const cfIp = request.headers.get("cf-connecting-ip")?.trim()
  if (cfIp) return cfIp
  const forwarded = request.headers.get("x-forwarded-for")?.split(",", 1)[0]?.trim()
  return forwarded || "unknown"
}
