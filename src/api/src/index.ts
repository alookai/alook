import { app } from "./app"
import type { ApiEnv } from "./types"

const PUBLIC_SHARE_HOST = "alook.page"
const PUBLIC_SHARE_API_PREFIX = "/api/public/pages/"

const worker: ExportedHandler<ApiEnv> = {
  async fetch(request, env, ctx) {
    const signal = request.signal
    const sanitized = new Request(request, signal ? { signal } : undefined)
    sanitized.headers.delete("X-Alook-Internal")

    const url = new URL(sanitized.url)
    if (url.hostname === PUBLIC_SHARE_HOST && !url.pathname.startsWith(PUBLIC_SHARE_API_PREFIX)) {
      return new Response("Not Found", {
        status: 404,
        headers: { "Cache-Control": "no-store" },
      })
    }

    return await app.fetch(sanitized, env, ctx)
  },
}

export default worker
