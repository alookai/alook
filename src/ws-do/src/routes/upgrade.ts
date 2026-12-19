import { queries } from "@alook/shared/db"
import type { RouterContext } from "../router-context"

const CMK_CREDENTIAL_RE = /^cmk_[A-Za-z0-9_-]{8,128}$/
const WS_USER_ID_RE = /^[A-Za-z0-9_-]{1,128}$/

function rewriteUpgradeRequest(request: Request, url: URL): Request {
  const targetUrl = new URL(url.toString())
  targetUrl.pathname = "/ws"
  return new Request(targetUrl.toString(), {
    method: request.method,
    headers: request.headers,
  })
}

export async function handleUpgrade({ request, env, url, traceId, log }: RouterContext): Promise<Response> {
  if (request.method !== "GET") {
    return new Response("Method Not Allowed", { status: 405 })
  }
  // Community-machine daemon WS upgrade — Bearer cmk_<credential> only.
  // Router names the DO from `sha256(bearer).slice(0,32)` without hitting
  // D1; the DO re-validates the full hash authoritatively on first accept.
  const authHeader = request.headers.get("Authorization")
  if (authHeader?.startsWith("Bearer cmk_")) {
    const bearer = authHeader.slice(7).trim()
    if (!CMK_CREDENTIAL_RE.test(bearer)) {
      return new Response("Unauthorized", { status: 401 })
    }
    const hash = await queries.communityMachine.hashCredential(bearer)
    const doName = queries.communityMachine.doNameFromHash(hash)
    const reqLog = log.child({ traceId })
    reqLog.info("community machine websocket upgrade")
    const doId = env.WS_DO.idFromName("community-machine:" + doName)
    const stub = env.WS_DO.get(doId)
    try {
      return await stub.fetch(rewriteUpgradeRequest(request, url))
    } catch (err) {
      reqLog.warn("community_machine_websocket_upgrade_failed", { err: String(err) })
      return new Response("websocket upgrade unavailable", { status: 503 })
    }
  }

  const userId = url.searchParams.get("userId")
  if (!userId) return new Response("userId required", { status: 400 })
  if (!WS_USER_ID_RE.test(userId)) return new Response("invalid userId", { status: 400 })

  const reqLog = log.child({ traceId, userId })
  reqLog.info("websocket upgrade")

  const doId = env.WS_DO.idFromName("user:" + userId)
  const stub = env.WS_DO.get(doId)
  try {
    return await stub.fetch(rewriteUpgradeRequest(request, url))
  } catch (err) {
    reqLog.warn("websocket_upgrade_failed", { err: String(err) })
    return new Response("websocket upgrade unavailable", { status: 503 })
  }
}
