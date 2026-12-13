import { finalizeCommunityDocumentResponse, finalizePublicWorkerResponse } from "./public-worker-response"

const PUBLIC_DOCUMENTS = new Set(["/", "/pricing", "/privacy"])

function isPublicRoute(pathname: string): boolean {
  return PUBLIC_DOCUMENTS.has(pathname)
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

function isClientAbortError(err: unknown, signal: AbortSignal | undefined): boolean {
  if (!signal?.aborted) return false
  if (signal.reason !== undefined && err === signal.reason) return true
  if (isUpstreamDisconnectError(err)) return true
  const seen = new Set<unknown>()
  let cur: unknown = err
  for (let depth = 0; depth < 4 && cur !== undefined && cur !== null; depth++) {
    if (typeof cur === "object") {
      if (seen.has(cur)) break
      seen.add(cur)
      if ("name" in cur && (cur as { name?: unknown }).name === "AbortError") return true
      cur = "cause" in cur ? (cur as { cause?: unknown }).cause : undefined
    } else {
      break
    }
  }
  return false
}

function clientClosedResponse(): Response {
  return new Response(null, {
    status: 499,
    headers: { "Cache-Control": "no-store" },
  })
}

async function fetchWithClientAbortGuard(
  openNextFetch: NonNullable<ExportedHandler<CloudflareEnv>["fetch"]>,
  request: Parameters<NonNullable<ExportedHandler<CloudflareEnv>["fetch"]>>[0],
  env: CloudflareEnv,
  ctx: ExecutionContext,
  clientSignal: AbortSignal | undefined,
): Promise<Response> {
  if (clientSignal?.aborted) {
    return clientClosedResponse()
  }

  if (!clientSignal) {
    return await openNextFetch(request, env, ctx)
  }

  // @opennextjs/aws destroys OpenNextNodeResponse without calling writeHeaders()
  // when request.signal aborts pre-header, leaving its outer fetch Promise
  // permanently unresolved and causing workerd to cancel the Worker as hung.
  // Register the abort listener BEFORE invoking openNextFetch so both sync
  // aborts and downstream AbortError rejections resolve cleanly to 499.
  let settledBy: "abort" | "openNext" | null = null
  let onAbort: (() => void) | undefined
  const abortPromise = new Promise<Response>((resolve) => {
    onAbort = () => {
      if (settledBy === null) settledBy = "abort"
      resolve(clientClosedResponse())
    }
    clientSignal.addEventListener("abort", onAbort, { once: true })
  })

  try {
    let openNextPromise: Promise<Response>
    try {
      openNextPromise = Promise.resolve(openNextFetch(request, env, ctx))
    } catch (err) {
      if (isClientAbortError(err, clientSignal)) {
        settledBy = "abort"
        return clientClosedResponse()
      }
      throw err
    }

    const guardedOpenNext = openNextPromise.then(
      (res) => {
        if (settledBy === "abort") {
          void res.body?.cancel?.().catch(() => {})
          return clientClosedResponse()
        }
        settledBy = "openNext"
        return res
      },
      (err) => {
        if (settledBy === "abort" || isClientAbortError(err, clientSignal)) {
          settledBy = "abort"
          return clientClosedResponse()
        }
        throw err
      },
    )

    return await Promise.race([abortPromise, guardedOpenNext])
  } finally {
    if (onAbort) {
      clientSignal.removeEventListener("abort", onAbort)
    }
  }
}

function isRetiredLegacyDaemonPath(pathname: string): boolean {
  const normalized = pathname.replace(/\/{2,}/g, "/")
  if (normalized === "/api/ws/daemon" || normalized.startsWith("/api/ws/daemon/")) {
    return true
  }
  if (normalized === "/api/daemon" || normalized.startsWith("/api/daemon/")) {
    return normalized !== "/api/daemon/latest-version" && normalized !== "/api/daemon/latest-version/"
  }
  return false
}

export function createWebWorkerHandler(
  openNextHandler: ExportedHandler<CloudflareEnv>,
): ExportedHandler<CloudflareEnv> {
  return {
    async fetch(request, env, ctx) {
      const clientSignal = request.signal
      request = new Request(request, clientSignal ? { signal: clientSignal } : undefined) as typeof request
      request.headers.delete("X-Alook-Internal")
      const url = new URL(request.url)

      // Zero-I/O early exit for retired legacy daemon polling & WS paths so they
      // never invoke OpenNext /_not-found R2+Cache lookups or WS_DO_WORKER.
      if (isRetiredLegacyDaemonPath(url.pathname)) {
        return new Response(JSON.stringify({ error: "Not Found" }), {
          status: 404,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          },
        })
      }

      const isWsUpgrade = request.headers.get("Upgrade")?.toLowerCase() === "websocket"
      const isWsPath = url.pathname === "/api/ws" || url.pathname.startsWith("/api/ws/")

      if (isWsUpgrade && isWsPath) {
        if (clientSignal?.aborted) {
          return clientClosedResponse()
        }
        try {
          return await env.WS_DO_WORKER.fetch(request)
        } catch (err) {
          if (isClientAbortError(err, clientSignal)) {
            return clientClosedResponse()
          }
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

      const response = await fetchWithClientAbortGuard(
        openNextHandler.fetch!,
        request,
        env,
        ctx,
        clientSignal,
      )
      return finalizeCommunityDocumentResponse(
        finalizePublicWorkerResponse(response, isPublicRoute(url.pathname), request),
        request,
      )
    },
  }
}
