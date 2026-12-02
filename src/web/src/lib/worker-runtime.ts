import { finalizeCommunityDocumentResponse, finalizePublicWorkerResponse } from "./public-worker-response"

const PUBLIC_DOCUMENTS = new Set(["/", "/pricing", "/privacy", "/templates"])

function isPublicRoute(pathname: string): boolean {
  return PUBLIC_DOCUMENTS.has(pathname) || /^\/templates\/[^/]+\/?$/.test(pathname)
}

function isUpstreamDisconnectError(err: unknown): boolean {
  const seen = new Set<unknown>()
  let cur: unknown = err
  for (let depth = 0; depth < 4 && cur !== undefined && cur !== null; depth++) {
    if (typeof cur === "object") {
      if (seen.has(cur)) break
      seen.add(cur)
    }
    const message = cur instanceof Error ? cur.message : typeof cur === "string" ? cur : null
    if (message && /network connection lost/i.test(message)) return true
    cur = typeof cur === "object" && "cause" in cur ? (cur as { cause?: unknown }).cause : undefined
  }
  return false
}

export function createWebWorkerHandler(
  openNextHandler: ExportedHandler<CloudflareEnv>,
): ExportedHandler<CloudflareEnv> {
  return {
    async fetch(request, env, ctx) {
      request = new Request(request) as typeof request
      request.headers.delete("X-Alook-Internal")
      const url = new URL(request.url)
      const isWsUpgrade = request.headers.get("Upgrade")?.toLowerCase() === "websocket"
      const isWsPath = url.pathname === "/api/ws" || url.pathname.startsWith("/api/ws/")

      if (isWsUpgrade && isWsPath) {
        try {
          return await env.WS_DO_WORKER.fetch(request)
        } catch (err) {
          if (!isUpstreamDisconnectError(err)) throw err
          console.warn({
            level: "warn",
            msg: "ws_proxy_upstream_disconnect",
            service: "web-worker-runtime",
            pathname: url.pathname,
            error: err instanceof Error ? err.message : String(err),
            ts: new Date().toISOString(),
          })
          return new Response("Bad Gateway", {
            status: 502,
            headers: { "Cache-Control": "no-store" },
          })
        }
      }

      const response = await openNextHandler.fetch!(request, env, ctx)
      return finalizeCommunityDocumentResponse(
        finalizePublicWorkerResponse(response, isPublicRoute(url.pathname), request),
        request,
      )
    },
  }
}
