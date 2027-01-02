import { waitForModelDiscovery } from "./model-discovery-wait"
import {
  getCachedImQrStatus,
  waitForEmailApproveSend,
  waitForEmailConnect,
  waitForImQrStart,
} from "./machine-im"
import { waitForLocalTriggers } from "./machine-local-triggers"
import { failAllMachineRpcWaiters } from "./machine-rpc-waiter"
import {
  parseAgentEventBatchBody,
  parseAgentWakeBatchBody,
  readBoundedJsonRequest,
} from "../community-browser-event-ingress"
import { AGENT_WAKE_BATCH_BODY_MAX_BYTES } from "@alook/shared/wake-dispatch"
import { PRIVATE_INBOX_PUSH_BATCH_MAX_BYTES } from "@alook/shared/bot-private-inbox-dispatch"
import {
  ImCommandSchema,
  isReactiveOnlyAccountPool,
  MACHINE_ACCOUNTS_REQUEST_MAX_BYTES,
  MachineAccountsManageCommandSchema,
  MachineRefreshCommandSchema,
  MachineTunnelReqFrameSchema,
  MachineTunnelResFrameSchema,
  MachineUpdateRuntimeCommandSchema,
  PII_REQUEST_MAX_BYTES,
  PiiCommandSchema,
  LOCAL_TRIGGERS_REQUEST_MAX_BYTES,
  LocalTriggerCommandSchema,
  DiagnosticCollectCommandSchema,
  REMOTE_TUNNEL_INTERNAL_MAX_BYTES,
  REMOTE_TUNNEL_MAX_BYTES,
  REMOTE_TUNNEL_TIMEOUT_MS,
  RuntimeModelDiscoveryCommandSchema,
  RUNTIME_MODEL_CATALOG_FINGERPRINT_HEADER,
  type MachineTunnelReqFrame,
  type MachineTunnelResFrame,
} from "@alook/shared"
import { sanitizeAnalyticsSlug } from "@alook/shared/analytics"
import { OwnerBotCertHostCommandSchema, OwnerRevocationListHostCommandSchema } from "@alook/shared/owner-auth"
import { createDb, queries } from "@alook/shared/db"
import { recordWsDoAnalyticsEvent } from "./analytics"
import { notifyUserOwnedBotRuntime } from "./owned-bot-runtime"
import { broadcastWakeTyping, clearWakeTypingState } from "./machine-wake-typing"
import {
  clearMachinePendingSync,
  HANDLE_KEY,
  hydrateMachinePendingSync,
  IDENTITY_KEY,
  isWebSocketOpen,
  persistMachinePendingSync,
  RUNTIME_ERROR_KEY,
  safeCloseWebSocket,
  safeSendWebSocket,
} from "./internal"
import type {
  CommunityMachineConnectionState,
  CommunityMachineHandle,
  CommunityMachineIdentity,
  ConnectionState,
  RestartAttribution,
  WsDurableContext,
} from "./internal"
import { registerDiagnosticDeadline, scheduleHeartbeatAlarm } from "./machine-lifecycle"
import { markRuntimeErrorOverlayPresence } from "./machine-ready"
import { clearAllPendingRestarts, putPendingRestart } from "./machine-restart"
import {
  clearPersistedTelemetryDedupe,
  invalidatePersistedAgentDedupe,
  persistTelemetryDedupe,
} from "./telemetry-cache"

export type MachineControlHooks = Readonly<{
  recordPendingRestarts: (body: string) => Promise<void>
  clearRuntimeErrorOverlay: () => Promise<void>
  fanOutMachineUpdated: (userId: string, machineId: string) => Promise<void>
}>

async function parseForceCloseOpts(
  request: Request,
): Promise<{ reason: "machine_deleted"; deletedBotIds?: string[] } | undefined> {
  if (!request.body) return undefined
  const parsed = await readBoundedJsonRequest(request, 16 * 1024)
  if (!parsed.ok || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) return undefined
  const body = parsed.value as { reason?: unknown; deletedBotIds?: unknown }
  if (body.reason !== "machine_deleted") return undefined
  const deletedBotIds = Array.isArray(body.deletedBotIds)
    ? body.deletedBotIds
        .filter((entry): entry is string => typeof entry === "string" && entry.length > 0 && entry.length <= 128)
        .slice(0, 256)
    : []
  return { reason: "machine_deleted", ...(deletedBotIds.length > 0 ? { deletedBotIds } : {}) }
}

export async function handleMachineControlFetch(
  context: WsDurableContext,
  request: Request,
  url: URL,
  hooks: MachineControlHooks,
): Promise<Response | null> {
  if (url.pathname === "/force-close" && request.method === "POST") {
    const opts = await parseForceCloseOpts(request)
    const closed = await forceCloseCommunityMachine(context, hooks.fanOutMachineUpdated, opts)
    return Response.json({ closed })
  }

  if (url.pathname === "/discover-models" && request.method === "POST") {
    const input = await readBoundedJsonRequest(request, 4096)
    const command = RuntimeModelDiscoveryCommandSchema.safeParse(input.ok ? input.value : null)
    if (!command.success) return Response.json({ error: "invalid request" }, { status: 400 })
    const dispatch = () => forwardToCommunityMachine(context, JSON.stringify(command.data), "modelDiscovery")
    if (url.searchParams.get("wait") === "1") {
      try { return Response.json(await waitForModelDiscovery(context, command.data, dispatch, { useCache: url.searchParams.get("cache") === "1", catalogFingerprint: request.headers.get(RUNTIME_MODEL_CATALOG_FINGERPRINT_HEADER) ?? undefined })) }
      catch { return Response.json({ error: "model discovery unavailable" }, { status: 503 }) }
    }
    return Response.json(dispatch())
  }

  if (url.pathname === "/pii" && request.method === "POST") {
    const input = await readBoundedJsonRequest(request, PII_REQUEST_MAX_BYTES)
    const command = PiiCommandSchema.safeParse(input.ok ? input.value : null)
    if (!command.success) return Response.json({ error: "invalid request" }, { status: 400 })
    return Response.json(forwardToCommunityMachine(context, JSON.stringify(command.data), "pii"))
  }

  if (url.pathname === "/owner-revocation-list" && request.method === "POST") {
    const input = await readBoundedJsonRequest(request, 64 * 1024)
    const command = OwnerRevocationListHostCommandSchema.safeParse(input.ok ? input.value : null)
    if (!command.success) return Response.json({ error: "invalid request" }, { status: 400 })
    return Response.json(forwardToCommunityMachine(context, JSON.stringify(command.data), "ownerSigEnforced"))
  }

  if (url.pathname === "/owner-bot-cert" && request.method === "POST") {
    const input = await readBoundedJsonRequest(request, 16 * 1024)
    const command = OwnerBotCertHostCommandSchema.safeParse(input.ok ? input.value : null)
    if (!command.success) return Response.json({ error: "invalid request" }, { status: 400 })
    return Response.json(forwardToCommunityMachine(context, JSON.stringify(command.data), "ownerBotCert", true))
  }

  if (url.pathname === "/local-triggers" && request.method === "POST") {
    const input = await readBoundedJsonRequest(request, LOCAL_TRIGGERS_REQUEST_MAX_BYTES)
    const command = LocalTriggerCommandSchema.safeParse(input.ok ? input.value : null)
    if (!command.success) return Response.json({ error: "invalid request" }, { status: 400 })
    return Response.json(
      await waitForLocalTriggers(context, command.data, () =>
        forwardToCommunityMachine(context, JSON.stringify(command.data), "localTriggers", true),
      ),
    )
  }

  if (url.pathname === "/accounts" && request.method === "POST") {
    const input = await readBoundedJsonRequest(request, MACHINE_ACCOUNTS_REQUEST_MAX_BYTES)
    const command = MachineAccountsManageCommandSchema.safeParse(input.ok ? input.value : null)
    if (!command.success) return Response.json({ error: "invalid request" }, { status: 400 })
    const op = command.data.operation
    const capability = "poolId" in op && isReactiveOnlyAccountPool(op.poolId) ? "accountsReactive" : "accounts"
    return Response.json(forwardToCommunityMachine(context, JSON.stringify(command.data), capability, true))
  }

  if (url.pathname === "/tunnel" && request.method === "POST") {
    const input = await readBoundedJsonRequest(request, REMOTE_TUNNEL_INTERNAL_MAX_BYTES)
    const parsed = MachineTunnelReqFrameSchema.safeParse(input.ok ? input.value : null)
    if (!parsed.success) return Response.json({ error: "invalid tunnel request", code: "INVALID_TUNNEL" }, { status: 400 })
    const res = await dispatchMachineTunnel(context, parsed.data)
    return Response.json(res, { status: res.status })
  }

  if (url.pathname === "/im" && request.method === "POST") {
    const input = await readBoundedJsonRequest(request, 16 * 1024)
    const command = ImCommandSchema.safeParse(input.ok ? input.value : null)
    if (!command.success) return Response.json({ error: "invalid request" }, { status: 400 })
    const isEmailCommand =
      command.data.type === "email:connect" || command.data.type === "email:approve_send"
    const isEmailOAuth =
      (command.data.type === "email:connect" && command.data.authType === "oauth")
      || (command.data.type === "im:config_sync" && command.data.replyMode !== undefined)
    const requiredCapability = isEmailOAuth
      ? "emailOAuth"
      : isEmailCommand
        ? "emailConnector"
        : "imConnector"
    const dispatch = () =>
      forwardToCommunityMachine(
        context,
        JSON.stringify(command.data),
        requiredCapability,
        isEmailCommand,
      )
    if (url.searchParams.get("wait") === "1" && command.data.type === "im:qr_start") {
      return Response.json(await waitForImQrStart(context, command.data, dispatch))
    }
    if (url.searchParams.get("wait") === "1" && command.data.type === "email:connect") {
      return Response.json(await waitForEmailConnect(context, command.data, dispatch))
    }
    if (url.searchParams.get("wait") === "1" && command.data.type === "email:approve_send") {
      return Response.json(await waitForEmailApproveSend(context, command.data, dispatch))
    }
    return Response.json(dispatch())
  }

  if (url.pathname === "/capabilities" && request.method === "GET") {
    let online = false
    let emailOAuth = false
    for (const ws of context.ctx.getWebSockets()) {
      if (!isWebSocketOpen(ws)) continue
      const s = ws.deserializeAttachment() as ConnectionState
      if (s?.type === "community-machine" && s.authenticated) {
        online = true
        if (s.emailOAuth === true) emailOAuth = true
      }
    }
    return Response.json({ online, emailOAuth })
  }

  if (url.pathname === "/im-qr-status" && request.method === "GET") {
    const triggerId = url.searchParams.get("triggerId")?.trim()
    if (!triggerId) return Response.json({ error: "invalid request" }, { status: 400 })
    const state = await getCachedImQrStatus(context, triggerId)
    return Response.json({ state })
  }

  if (url.pathname === "/refresh" && request.method === "POST") {
    const input = await readBoundedJsonRequest(request, 1024)
    const command = MachineRefreshCommandSchema.safeParse(input.ok ? input.value : null)
    if (!command.success) return Response.json({ error: "invalid refresh request" }, { status: 400 })
    return Response.json(forwardToCommunityMachine(context, JSON.stringify(command.data), "machineRefresh"))
  }

  if (url.pathname === "/runtime-update" && request.method === "POST") {
    const input = await readBoundedJsonRequest(request, 1024)
    const command = MachineUpdateRuntimeCommandSchema.safeParse(input.ok ? input.value : null)
    if (!command.success) return Response.json({ error: "invalid runtime update request" }, { status: 400 })
    return Response.json(forwardToCommunityMachine(context, JSON.stringify(command.data), "runtimeUpdate"))
  }

  if (url.pathname === "/stop" && request.method === "POST") {
    return Response.json(forwardToCommunityMachine(context, JSON.stringify({ type: "machine:stop" }), "machineStop"))
  }

  if (url.pathname === "/push" && request.method === "POST") {
    const body = await request.text()
    try {
      const parsed = JSON.parse(body) as { type?: unknown; agentId?: unknown; botId?: unknown }
      if (
        parsed?.type === "bot:added"
        || parsed?.type === "bot:removed"
        || parsed?.type === "bot:updated"
      ) {
        const targetId = typeof parsed.agentId === "string" && parsed.agentId.length > 0
          ? parsed.agentId
          : typeof parsed.botId === "string" && parsed.botId.length > 0
            ? parsed.botId
            : null
        if (targetId) {
          const isLifecycle = parsed.type === "bot:added" || parsed.type === "bot:removed"
          await invalidatePersistedAgentDedupe(
            context,
            targetId,
            isLifecycle ? { lifecycle: true } : undefined,
          )
          if (parsed.type === "bot:removed") {
            await clearWakeTypingState(context, targetId, { emitStop: true })
            const sync = context.machineRuntimeSync
            if (sync) {
              try {
                await hydrateMachinePendingSync(context)
                const removedStatus = sync.pendingStatusUpdates.delete(targetId)
                const removedCleared = sync.pendingClearedStatusBotIds.delete(targetId)
                if (removedStatus || removedCleared) {
                  await persistMachinePendingSync(context)
                }
              } catch (err) {
                context.log.warn("bot_removed_pending_sync_clear_failed", {
                  botId: targetId,
                  err: String(err),
                })
              }
            }
            const handle = await context.ctx.storage?.get?.<CommunityMachineHandle>(HANDLE_KEY)
            if (handle?.userId) {
              await notifyUserOwnedBotRuntime(context, handle.userId, {
                op: "remove_bot",
                botId: targetId,
              })
            }
          }
        } else {
          context.telemetryCache?.clear()
          await persistTelemetryDedupe(context)
        }
      }
    } catch {
      // Non-JSON /push payload does not affect typing cache invalidation.
    }
    const sent = forwardToCommunityMachine(context, body).sent
    if (sent > 0) await hooks.recordPendingRestarts(body)
    return Response.json({ sent })
  }

  if (url.pathname === "/push-batch" && request.method === "POST") {
    const parsed = await readBoundedJsonRequest(request, PRIVATE_INBOX_PUSH_BATCH_MAX_BYTES)
    const rawCommands = parsed.ok ? parseAgentEventBatchBody(parsed.value) : null
    if (!rawCommands) {
      return Response.json({ error: "invalid push batch" }, { status: 400 })
    }
    const frames = rawCommands.map((cmd) => JSON.stringify(cmd))
    const sent = forwardBatchToCommunityMachine(context, frames).sent
    return Response.json({ sent })
  }

  if (
    request.method === "POST" &&
    (url.pathname === "/push-model-switch" || url.pathname === "/push-provider-switch")
  ) {
    let payload: unknown
    try {
      payload = await request.json()
    } catch {
      return Response.json({ sent: 0 }, { status: 400 })
    }
    if (!payload || typeof payload !== "object") {
      return Response.json({ sent: 0 }, { status: 400 })
    }
    const raw = payload as Record<string, unknown>
    const { agentId, config, launchId, from, to } = raw
    if (
      typeof agentId !== "string" || agentId.length === 0 ||
      typeof launchId !== "string" || launchId.length === 0 ||
      !config || typeof config !== "object"
    ) {
      return Response.json({ sent: 0 }, { status: 400 })
    }
    const providerSwitch = url.pathname === "/push-provider-switch"
    if (
      providerSwitch
        ? typeof from !== "string" || from.length === 0 || typeof to !== "string" || to.length === 0
        : (from !== null && typeof from !== "string") || (to !== null && typeof to !== "string")
    ) {
      return Response.json({ sent: 0 }, { status: 400 })
    }
    const frame = JSON.stringify({
      type: providerSwitch ? "agent:reset" : "agent:model_switch",
      agentId,
      config,
      launchId,
    })
    const sent = forwardToCommunityMachine(context, frame).sent
    await invalidatePersistedAgentDedupe(context, agentId)
    if (sent > 0) {
      const createdAt = Date.now()
      const attribution: RestartAttribution = providerSwitch
        ? { kind: "provider_switch", from: from as string, to: to as string, createdAt }
        : { kind: "model_switch", from: from as string | null, to: to as string | null, createdAt }
      await putPendingRestart(context, launchId, attribution)
    }
    return Response.json({ sent })
  }

  if (url.pathname === "/push-runtime-config-update" && request.method === "POST") {
    let payload: unknown
    try {
      payload = await request.json()
    } catch {
      return Response.json({ sent: 0 }, { status: 400 })
    }
    const raw = payload && typeof payload === "object" ? payload as Record<string, unknown> : null
    if (
      !raw ||
      Object.keys(raw).some((key) => key !== "agentId" && key !== "config") ||
      typeof raw.agentId !== "string" ||
      raw.agentId.length === 0 ||
      !raw.config ||
      typeof raw.config !== "object"
    ) {
      return Response.json({ sent: 0 }, { status: 400 })
    }
    const sent = forwardToCommunityMachine(context, JSON.stringify({
      type: "agent:runtime_config_update",
      agentId: raw.agentId,
      config: raw.config,
    })).sent
    await invalidatePersistedAgentDedupe(context, raw.agentId)
    return Response.json({ sent })
  }

  if (url.pathname === "/forward-agent-wake" && request.method === "POST") {
    const body = await request.text()
    const attempted = forwardToCommunityMachine(context, body).sent
    if (attempted > 0) {
      try { await broadcastWakeTyping(context, [JSON.parse(body)]) } catch { }
    }
    await hooks.clearRuntimeErrorOverlay().catch(() => { })
    return Response.json({ attempted, sent: attempted })
  }

  if (url.pathname === "/forward-agent-wake-batch" && request.method === "POST") {
    const parsed = await readBoundedJsonRequest(request, AGENT_WAKE_BATCH_BODY_MAX_BYTES)
    const commands = parsed.ok ? parseAgentWakeBatchBody(parsed.value) : null
    if (!commands) {
      return Response.json({ error: "invalid agent wake batch" }, { status: 400 })
    }
    const frames = commands.map((command) => JSON.stringify(command))
    const attempted = forwardBatchToCommunityMachine(context, frames).sent
    if (attempted > 0) {
      await broadcastWakeTyping(context, commands).catch(() => { })
    }
    await hooks.clearRuntimeErrorOverlay().catch(() => { })
    return Response.json({ attempted, sent: attempted })
  }

  if (url.pathname === "/register-diagnostic-deadline" && request.method === "POST") {
    let raw: unknown
    try {
      raw = await request.json()
    } catch {
      return Response.json({ registered: false }, { status: 400 })
    }
    const machineId = url.searchParams.get("machineId")
    const record = raw && typeof raw === "object" ? raw as Record<string, unknown> : null
    if (
      !machineId ||
      !record ||
      Object.keys(record).length !== 1 ||
      !Number.isSafeInteger(record.deadlineAt) ||
      (record.deadlineAt as number) < 0
    ) {
      return Response.json({ registered: false }, { status: 400 })
    }
    await registerDiagnosticDeadline(context, machineId, record.deadlineAt as number)
    return Response.json({ registered: true })
  }

  if (url.pathname === "/forward-diagnostics-collect" && request.method === "POST") {
    let raw: unknown
    try {
      raw = await request.json()
    } catch {
      return Response.json({ attempted: 0 }, { status: 400 })
    }
    const command = DiagnosticCollectCommandSchema.safeParse(raw)
    if (!command.success) {
      return Response.json({ attempted: 0 }, { status: 400 })
    }
    const attempted = forwardToCommunityMachine(context, JSON.stringify(command.data)).sent
    return Response.json({ attempted, sent: attempted })
  }

  return null
}

export async function acceptCommunityMachineWebSocket(
  context: WsDurableContext,
  bearer: string,
): Promise<Response> {
  const db = createDb(context.env.DB)
  const hash = await queries.communityMachine.hashCredential(bearer)
  let auth: {
    credentialId: string
    userId: string
    machineId: string
    credentialHash: string
    doName: string
  } | null = null
  try {
    auth = await queries.communityMachine.findCredentialByHash(db, hash)
  } catch (err) {
    context.log.warn("community machine auth lookup threw", { err: String(err) })
    return new Response("auth lookup unavailable", { status: 503 })
  }
  if (!auth) {
    return new Response("credential revoked or unknown", { status: 401 })
  }

  try {
    const machine = await queries.communityMachine.getMachineByIdForUser(db, auth.userId, auth.machineId)
    if (!machine) return new Response("machine not found", { status: 401 })
    if (machine.status !== "online") await queries.productPlan.assertMachineCapacity(db, auth.userId, "online")
  } catch (error) {
    if (error instanceof queries.productPlan.MachineLimitReachedError) return new Response("MACHINE_LIMIT_REACHED", { status: 409 })
    context.log.warn("community machine capacity lookup failed", { err: String(error) })
    return new Response("machine allowance unavailable", { status: 503 })
  }

  const pair = new WebSocketPair()
  const [client, server] = Object.values(pair)
  context.ctx.acceptWebSocket(server)
  // JSON text keepalive lets CF Hibernatable WebSockets reply at the edge (0 DO wakeups)
  // while remaining mixed-version safe against older ws-do builds that JSON.parse all frames.
  context.ctx.setWebSocketAutoResponse(
    new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'),
  )

  server.serializeAttachment({
    type: "community-machine",
    machineId: auth.machineId,
    userId: auth.userId,
    authenticated: true,
    connectedAt: Date.now(),
  } as ConnectionState)

  let evictedExisting = false
  for (const existing of context.ctx.getWebSockets()) {
    if (existing === server) continue
    const prev = existing.deserializeAttachment() as ConnectionState | null | undefined
    if (
      prev?.type !== "community-machine"
      || prev.userId !== auth.userId
      || prev.machineId !== auth.machineId
    ) continue
    evictedExisting = true
    if (context.machineRuntimeSync?.latestReadySocket === existing) {
      context.machineRuntimeSync.latestReadySocket = null
    }
    try { existing.serializeAttachment({ ...prev, authenticated: false }) } catch { /* ok */ }
    safeCloseWebSocket(existing, 1000, "Superseded")
  }
  if (evictedExisting) {
    clearPendingTunnels(context)
    await clearWakeTypingState(context, undefined, { emitStop: true })
  }

  const identity: CommunityMachineIdentity = {
    userId: auth.userId,
    machineId: auth.machineId,
    credentialHash: auth.credentialHash,
  }
  await context.ctx.storage.put(IDENTITY_KEY, identity)
  if (context.machineIdentityCache) context.machineIdentityCache.value = identity
  await context.ctx.storage.put<CommunityMachineHandle>(HANDLE_KEY, {
    userId: auth.userId,
    machineId: auth.machineId,
  })
  await scheduleHeartbeatAlarm(context)

  return new Response(null, { status: 101, webSocket: client })
}

async function forceCloseCommunityMachine(
  context: WsDurableContext,
  fanOutMachineUpdated: (userId: string, machineId: string) => Promise<void>,
  opts?: { reason?: "machine_deleted"; deletedBotIds?: readonly string[] },
): Promise<number> {
  if (context.machineRuntimeSync) {
    context.machineRuntimeSync.forceCloseGen += 1
    context.machineRuntimeSync.latestReadySocket = null
  }
  context.quotaPersistenceCache?.clear()
  context.telemetryCache?.clear()
  await clearPersistedTelemetryDedupe(context)
  const frame = JSON.stringify({
    type: "error",
    code: "AUTH_REJECTED",
    ...(opts?.reason ? { reason: opts.reason } : {}),
    ...(opts?.deletedBotIds && opts.deletedBotIds.length > 0 ? { deletedBotIds: opts.deletedBotIds } : {}),
  })
  let closed = 0
  for (const ws of context.ctx.getWebSockets()) {
    const s = ws.deserializeAttachment() as ConnectionState
    if (s?.type === "community-machine") {
      try {
        ws.serializeAttachment({ ...s, authenticated: false })
      } catch { /* ok */ }
      safeSendWebSocket(ws, frame)
      if (safeCloseWebSocket(ws, 1008, "Revoked")) {
        closed++
      }
    }
  }
  clearPendingTunnels(context)
  const identity = await context.ctx.storage.get<CommunityMachineIdentity>(IDENTITY_KEY)
  await context.ctx.storage.delete(IDENTITY_KEY)
  if (context.machineIdentityCache) context.machineIdentityCache.value = undefined
  await context.ctx.storage.delete(HANDLE_KEY)
  await clearWakeTypingState(context, undefined, { emitStop: true })
  const hadError = (await context.ctx.storage.get(RUNTIME_ERROR_KEY)) !== undefined
  await context.ctx.storage.delete(RUNTIME_ERROR_KEY)
  markRuntimeErrorOverlayPresence(context.ctx, "absent")
  await clearAllPendingRestarts(context)
  await clearMachinePendingSync(context)
  if (identity && hadError) {
    await fanOutMachineUpdated(identity.userId, identity.machineId).catch(() => { })
  }
  return closed
}

type MachineForwardCapability =
  | "modelDiscovery"
  | "runtimeUpdate"
  | "machineStop"
  | "machineRefresh"
  | "pii"
  | "localTriggers"
  | "accounts"
  | "accountsReactive"
  | "imConnector"
  | "emailConnector"
  | "emailOAuth"
  | "remoteComputer"
  | "ownerSig"
  | "ownerSigEnforced"
  | "ownerBotCert"

function stripOwnerAuthForLegacyDaemon(message: string): string {
  if (!message.includes('"ownerAuth"')) return message
  try {
    const parsed = JSON.parse(message) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !("ownerAuth" in parsed)) {
      return message
    }
    const { ownerAuth: _omitted, ...rest } = parsed as Record<string, unknown>
    return JSON.stringify(rest)
  } catch {
    return message
  }
}

function forwardToCommunityMachine(
  context: WsDurableContext,
  message: string,
  capability?: MachineForwardCapability,
  singleSocket = false,
): { sent: number; unsupported: number } {
  let sent = 0
  let unsupported = 0
  const candidates: Array<{ ws: WebSocket; state: CommunityMachineConnectionState }> = []
  for (const ws of context.ctx.getWebSockets()) {
    if (!isWebSocketOpen(ws)) continue
    const state = ws.deserializeAttachment() as ConnectionState
    if (state?.type === "community-machine" && state.authenticated) {
      candidates.push({ ws, state })
    }
  }
  if (singleSocket && candidates.length > 1) {
    const latestReady = context.machineRuntimeSync?.latestReadySocket ?? null
    const recency = (s: CommunityMachineConnectionState) =>
      Math.max(s.lastHeartbeatAckAt ?? 0, s.connectedAt ?? 0)
    candidates.sort((a, b) => {
      if (a.ws === latestReady && b.ws !== latestReady) return -1
      if (b.ws === latestReady && a.ws !== latestReady) return 1
      return recency(b.state) - recency(a.state)
    })
  }
  let strippedMessage: string | undefined
  for (const { ws, state } of candidates) {
    if (capability && !state[capability]) {
      const isPreReady =
        state.controlHeartbeat === undefined && typeof state.connectedAt === "number"
      if (!isPreReady) unsupported++
      continue
    }
    const wireMessage = state.ownerSig !== true
      ? (strippedMessage ??= stripOwnerAuthForLegacyDaemon(message))
      : message
    if (safeSendWebSocket(ws, wireMessage)) {
      sent++
      if (singleSocket) break
    }
  }
  return { sent, unsupported }
}

function forwardBatchToCommunityMachine(context: WsDurableContext, frames: readonly string[]): { sent: number } {
  let sent = 0
  let strippedFrames: string[] | undefined
  for (const ws of context.ctx.getWebSockets()) {
    if (!isWebSocketOpen(ws)) continue
    const state = ws.deserializeAttachment() as ConnectionState
    if (state?.type !== "community-machine" || !state.authenticated) continue
    const wireFrames = state.ownerSig !== true
      ? (strippedFrames ??= frames.map((frame) => stripOwnerAuthForLegacyDaemon(frame)))
      : frames
    let deliveredAll = true
    for (const frame of wireFrames) {
      if (!safeSendWebSocket(ws, frame)) {
        deliveredAll = false
        break
      }
    }
    if (deliveredAll) sent++
  }
  return { sent }
}

const MAX_PENDING_TUNNELS = 64

function tunnelErr(
  requestId: string,
  status: number,
  error: string,
  code: string,
  extra?: { hint?: string },
): MachineTunnelResFrame {
  return {
    type: "machine:tunnel_res",
    requestId,
    status,
    error,
    code,
    ...(extra?.hint ? { hint: extra.hint } : {}),
  }
}

function recordTunnelAnalytics(
  context: WsDurableContext,
  res: MachineTunnelResFrame,
  startedAt: number,
): void {
  const isOk = res.status === 200
  const outcome = isOk ? "ok" : res.code === "TUNNEL_TIMEOUT" ? "timeout" : "error"
  recordWsDoAnalyticsEvent(context.env, {
    kind: "operation",
    name: "machine.tunnel",
    surface: "ws_tunnel",
    outcome,
    ...(!isOk ? { errorCode: sanitizeAnalyticsSlug(res.code, `http_${res.status}`) } : {}),
    durationMs: Date.now() - startedAt,
  })
}

export function clearPendingTunnels(context: WsDurableContext): void {
  failAllMachineRpcWaiters(context, "machine_offline")
  const pending = context.pendingTunnels
  if (!pending) return
  for (const [id, entry] of pending) {
    clearTimeout(entry.timer)
    entry.resolve(tunnelErr(id, 503, "target machine disconnected", "MACHINE_OFFLINE"))
  }
  pending.clear()
}

async function dispatchMachineTunnel(
  context: WsDurableContext,
  frame: MachineTunnelReqFrame,
): Promise<MachineTunnelResFrame> {
  const startedAt = Date.now()
  const res = await dispatchMachineTunnelInner(context, frame)
  recordTunnelAnalytics(context, res, startedAt)
  return res
}

async function dispatchMachineTunnelInner(
  context: WsDurableContext,
  frame: MachineTunnelReqFrame,
): Promise<MachineTunnelResFrame> {
  const pending = context.pendingTunnels
  if (!pending) return tunnelErr(frame.requestId, 503, "tunnel state unavailable", "MACHINE_OFFLINE")
  if (pending.size >= MAX_PENDING_TUNNELS) {
    return tunnelErr(
      frame.requestId,
      503,
      "too many concurrent tunnel requests",
      "TOO_MANY_CONCURRENT_REQUESTS",
    )
  }
  if (pending.has(frame.requestId)) {
    return tunnelErr(frame.requestId, 409, "duplicate tunnel requestId", "DUPLICATE_REQUEST_ID")
  }
  return new Promise((resolve) => {
    const entry = {
      resolve,
      timer: setTimeout(() => {
        if (pending.get(frame.requestId) === entry) {
          pending.delete(frame.requestId)
          resolve(tunnelErr(frame.requestId, 504, "remote tunnel timed out", "TUNNEL_TIMEOUT"))
        }
      }, REMOTE_TUNNEL_TIMEOUT_MS),
    }
    pending.set(frame.requestId, entry)
    const { sent, unsupported } = forwardToCommunityMachine(
      context,
      JSON.stringify(frame),
      "remoteComputer",
    )
    if (sent === 0) {
      pending.delete(frame.requestId)
      clearTimeout(entry.timer)
      resolve(unsupported > 0
        ? tunnelErr(
            frame.requestId,
            409,
            "target machine daemon requires upgrade for remote computer execution",
            "UPGRADE_REQUIRED",
          )
        : tunnelErr(frame.requestId, 503, "target machine is offline", "MACHINE_OFFLINE"))
    }
  })
}

export async function relayTunnelToMachine(
  env: { DB: D1Database; WS_DO: DurableObjectNamespace },
  machineId: string,
  body: string,
): Promise<{ status: number; text: string; parsed: Record<string, unknown> | null }> {
  const doNames = await queries.communityMachine.getActiveDoNamesForMachine(
    createDb(env.DB),
    machineId,
  )
  let unsupported: { status: number; text: string; parsed: Record<string, unknown> | null } | null = null
  for (const doName of doNames) {
    try {
      const stub = env.WS_DO.get(env.WS_DO.idFromName(`community-machine:${doName}`))
      const res = await stub.fetch(
        new Request("http://internal/tunnel", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          signal: AbortSignal.timeout(REMOTE_TUNNEL_TIMEOUT_MS + 2_000),
        }),
      )
      const text = await res.text().catch(() => "")
      let parsed: Record<string, unknown> | null = null
      try {
        const raw = JSON.parse(text) as unknown
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          parsed = raw as Record<string, unknown>
        }
      } catch {}
      const code = typeof parsed?.code === "string" ? parsed.code : undefined
      if (res.status === 409 && code === "UPGRADE_REQUIRED") {
        if (!unsupported) unsupported = { status: res.status, text, parsed }
        continue
      }
      if (res.status === 503 && code === "MACHINE_OFFLINE") {
        continue
      }
      return { status: res.status, text, parsed }
    } catch (err) {
      if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
        const timeoutBody = { error: "remote tunnel timed out", code: "TUNNEL_TIMEOUT" }
        return { status: 504, text: JSON.stringify(timeoutBody), parsed: timeoutBody }
      }
      continue
    }
  }
  if (unsupported) return unsupported
  const fallback = { error: "target machine is offline", code: "MACHINE_OFFLINE" }
  return { status: 503, text: JSON.stringify(fallback), parsed: fallback }
}

export async function handleMachineTunnelUplinkFrame(
  context: WsDurableContext,
  parsed: unknown,
): Promise<void> {
  if (!parsed || typeof parsed !== "object" || (parsed as { type?: unknown }).type !== "machine:tunnel_res") {
    return
  }
  const res = MachineTunnelResFrameSchema.safeParse(parsed)
  if (res.success) {
    const entry = context.pendingTunnels?.get(res.data.requestId)
    if (!entry) return
    context.pendingTunnels?.delete(res.data.requestId)
    clearTimeout(entry.timer)
    entry.resolve(res.data)
    return
  }
  const raw = parsed as { requestId?: unknown; envelope?: { ct?: unknown } }
  const requestId = typeof raw.requestId === "string" ? raw.requestId : ""
  const entry = requestId ? context.pendingTunnels?.get(requestId) : undefined
  if (!entry) return
  context.pendingTunnels?.delete(requestId)
  clearTimeout(entry.timer)
  const oversized = typeof raw.envelope?.ct === "string" && raw.envelope.ct.length > REMOTE_TUNNEL_MAX_BYTES
  entry.resolve(oversized
    ? tunnelErr(requestId, 413, "remote response exceeds tunnel size limit", "PAYLOAD_TOO_LARGE")
    : tunnelErr(requestId, 502, "remote machine returned invalid tunnel frame", "INVALID_UPSTREAM_RESPONSE"))
}
