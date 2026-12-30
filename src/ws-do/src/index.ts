import { guardInternalWorkerHttpRequest } from "@alook/shared"
import { handleMachinePii } from "./routes/community-machine-pii"
import { handleMachineLocalTriggers } from "./routes/community-machine-local-triggers"
import { handleMachineAccounts } from "./routes/community-machine-accounts"
import { handleMachineIm } from "./routes/community-machine-im"
import { handleMachineModels } from "./routes/community-machine-models"
import { handleAuditBroadcast } from "./routes/audit-broadcast"
import {
  handleCommunityDeliveriesBroadcast,
  handleCommunityUserBroadcast,
  handleCommunityUsersBroadcast,
  handleUserBroadcast,
  handleUserRevokeSession,
  handleUsersBroadcast,
} from "./routes/broadcast"
import { handleMachinePush, handleMachineWake, handleMachineWakeBatch } from "./routes/community-machine-delivery"
import { handleMachineDiagnostics } from "./routes/community-machine-diagnostics"
import { handleMessageDelivery } from "./routes/message-delivery"
import {
  handleMachineBatchReset,
  handleMachineForceClose,
  handleMachineNap,
  handleMachineReset,
  handleMachineLifecycleCommand,
  handleMachineOwnerRevocationList,
  handleMachineRuntimeUpdate,
  handleMachineTunnel,
} from "./routes/community-machine-lifecycle"
import {
  handleMachineModelSwitch,
  handleMachineProviderSwitch,
  handleMachineRuntimeConfigUpdate,
} from "./routes/community-machine-switch"
import { handleHealth, handleInternalReady } from "./routes/health"
import { handleOwnerSchedule } from "./routes/owner-schedule"
import { handleOwnerSecurity } from "./routes/owner-security"
import { handleBatchPresence } from "./routes/presence"
import { handleRateLimit } from "./routes/rate-limit"
import { log, type RouterContext } from "./router-context"
import { handleUpgrade } from "./routes/upgrade"

export { WebSocketDurableObject } from "./ws-durable"
export { RateLimitDurableObject } from "./rate-limit-do"
export { OwnerScheduleDurableObject } from "./owner-schedule-do"

const BODYLESS_CONTROL_PATH_RE =
  /^\/community-machine\/(?:[^/]+\/force-close|by-id\/[^/]+\/forward-(?:stop|refresh|update))$/

function isWsUpgradePath(pathname: string): boolean {
  return (
    pathname === "/"
    || pathname === "/ws"
    || pathname === "/api/ws"
    || pathname.startsWith("/api/ws/")
  )
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)

    let response = handleHealth(request, url)
    if (response) return response

    const context: RouterContext = {
      request,
      env,
      url,
      traceId: request.headers.get("X-Trace-Id") ?? undefined,
      log,
    }

    if (
      request.method === "GET"
      && request.headers.get("Upgrade")?.toLowerCase() === "websocket"
      && isWsUpgradePath(url.pathname)
    ) {
      return handleUpgrade(context)
    }

    const method = request.method.toUpperCase()
    const isWriteMethod = method === "POST" || method === "PUT" || method === "PATCH"
    const allowMissingJsonType =
      !request.headers.has("Content-Type")
      && (request.body === null || request.headers.get("Content-Length") === "0")
      && BODYLESS_CONTROL_PATH_RE.test(url.pathname)
    const blocked = await guardInternalWorkerHttpRequest(request, {
      internalToken: env.ALOOK_INTERNAL_TOKEN,
      requireJson: isWriteMethod && !allowMissingJsonType,
    })
    if (blocked) return blocked

    response = handleInternalReady(request, env, url)
    if (response) return response

    response = await handleRateLimit(request, env, url)
    if (response) return response

    response = await handleCommunityUserBroadcast(context)
    if (response) return response
    response = await handleCommunityUsersBroadcast(context)
    if (response) return response
    response = await handleCommunityDeliveriesBroadcast(context)
    if (response) return response
    response = await handleMessageDelivery(context)
    if (response) return response
    response = await handleUserBroadcast(context)
    if (response) return response
    response = await handleUserRevokeSession(context)
    if (response) return response
    response = await handleUsersBroadcast(context)
    if (response) return response
    response = await handleAuditBroadcast(context)
    if (response) return response
    response = await handleBatchPresence(context)
    if (response) return response
    response = await handleMachinePii(context)
    if (response) return response
    response = await handleMachineLocalTriggers(context)
    if (response) return response
    response = await handleMachineAccounts(context)
    if (response) return response
    response = await handleMachineIm(context)
    if (response) return response
    response = await handleMachineModels(context)
    if (response) return response
    response = await handleMachineTunnel(context)
    if (response) return response
    response = await handleMachinePush(context)
    if (response) return response
    response = await handleMachineWake(context)
    if (response) return response
    response = await handleMachineWakeBatch(context)
    if (response) return response
    response = await handleMachineDiagnostics(context)
    if (response) return response
    response = await handleMachineReset(context)
    if (response) return response
    response = await handleMachineLifecycleCommand(context)
    if (response) return response
    response = await handleMachineRuntimeUpdate(context)
    if (response) return response
    response = await handleMachineOwnerRevocationList(context)
    if (response) return response
    response = await handleMachineBatchReset(context)
    if (response) return response
    response = await handleMachineModelSwitch(context)
    if (response) return response
    response = await handleMachineProviderSwitch(context)
    if (response) return response
    response = await handleMachineRuntimeConfigUpdate(context)
    if (response) return response
    response = await handleMachineNap(context)
    if (response) return response
    response = await handleMachineForceClose(context)
    if (response) return response
    response = await handleOwnerSchedule(context)
    if (response) return response
    response = await handleOwnerSecurity(context)
    if (response) return response

    return handleUpgrade(context)
  },
}
