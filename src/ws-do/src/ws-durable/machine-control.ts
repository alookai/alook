import { waitForModelDiscovery } from "./model-discovery-wait"
import { getCachedImQrStatus, waitForImQrStart } from "./machine-im"
import { readBoundedJsonRequest } from "../community-browser-event-ingress"
import {
  AGENT_WAKE_BATCH_BODY_MAX_BYTES,
  AGENT_WAKE_BATCH_MAX_COMMANDS,
  ImCommandSchema,
  MachineRefreshCommandSchema,
  createDb,
  PII_REQUEST_MAX_BYTES,
  PiiCommandSchema,
  DiagnosticCollectCommandSchema,
  RuntimeModelDiscoveryCommandSchema,
  RUNTIME_MODEL_CATALOG_FINGERPRINT_HEADER,
  queries,
} from "@alook/shared"
import {
  HANDLE_KEY,
  IDENTITY_KEY,
  RUNTIME_ERROR_KEY,
  restartPendingKey,
} from "./internal"
import type {
  CommunityMachineHandle,
  CommunityMachineIdentity,
  ConnectionState,
  RestartAttribution,
  WsDurableContext,
} from "./internal"
import { registerDiagnosticDeadline, scheduleHeartbeatAlarm } from "./machine-lifecycle"
import { clearAllPendingRestarts } from "./machine-restart"

export type MachineControlHooks = Readonly<{
  recordPendingRestarts: (body: string) => Promise<void>
  clearRuntimeErrorOverlay: () => Promise<void>
  fanOutMachineUpdated: (userId: string, machineId: string) => Promise<void>
}>

export async function handleMachineControlFetch(
  context: WsDurableContext,
  request: Request,
  url: URL,
  hooks: MachineControlHooks,
): Promise<Response | null> {
  if (url.pathname === "/force-close" && request.method === "POST") {
    const closed = await forceCloseCommunityMachine(context, hooks.fanOutMachineUpdated)
    return new Response(JSON.stringify({ closed }), {
      headers: { "Content-Type": "application/json" },
    })
  }

  if (url.pathname === "/discover-models" && request.method === "POST") {
    const input = await readBoundedJsonRequest(request, 4096)
    const command = RuntimeModelDiscoveryCommandSchema.safeParse(input.ok ? input.value : null)
    if (!command.success) return new Response(JSON.stringify({ error: "invalid request" }), { status: 400, headers: { "Content-Type": "application/json" } })
    const dispatch = () => forwardToCommunityMachine(context, JSON.stringify(command.data), "modelDiscovery")
    if (url.searchParams.get("wait") === "1") {
      try { return Response.json(await waitForModelDiscovery(context, command.data, dispatch, { useCache: url.searchParams.get("cache") === "1", catalogFingerprint: request.headers.get(RUNTIME_MODEL_CATALOG_FINGERPRINT_HEADER) ?? undefined })) }
      catch { return Response.json({ error: "model discovery unavailable" }, { status: 503 }) }
    }
    return new Response(JSON.stringify(dispatch()), { headers: { "Content-Type": "application/json" } })
  }

  if (url.pathname === "/pii" && request.method === "POST") {
    const input = await readBoundedJsonRequest(request, PII_REQUEST_MAX_BYTES)
    const command = PiiCommandSchema.safeParse(input.ok ? input.value : null)
    if (!command.success) return new Response(JSON.stringify({ error: "invalid request" }), { status: 400, headers: { "Content-Type": "application/json" } })
    return new Response(JSON.stringify(forwardToCommunityMachine(context, JSON.stringify(command.data), "pii")), { headers: { "Content-Type": "application/json" } })
  }

  if (url.pathname === "/im" && request.method === "POST") {
    const input = await readBoundedJsonRequest(request, 16 * 1024)
    const command = ImCommandSchema.safeParse(input.ok ? input.value : null)
    if (!command.success) return new Response(JSON.stringify({ error: "invalid request" }), { status: 400, headers: { "Content-Type": "application/json" } })
    const dispatch = () => forwardToCommunityMachine(context, JSON.stringify(command.data), "imConnector")
    if (url.searchParams.get("wait") === "1" && command.data.type === "im:qr_start") {
      const result = await waitForImQrStart(context, command.data, dispatch)
      return Response.json(result)
    }
    return new Response(JSON.stringify(dispatch()), { headers: { "Content-Type": "application/json" } })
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

  if (url.pathname === "/stop" && request.method === "POST") {
    const result = forwardToCommunityMachine(context, JSON.stringify({ type: "machine:stop" }), "machineStop")
    return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } })
  }

  if (url.pathname === "/push" && request.method === "POST") {
    const body = await request.text()
    try {
      const parsed = JSON.parse(body) as { type?: unknown; agentId?: unknown; botId?: unknown }
      if (parsed?.type === "bot:removed" || parsed?.type === "bot:updated") {
        const targetId = typeof parsed.agentId === "string" && parsed.agentId.length > 0
          ? parsed.agentId
          : typeof parsed.botId === "string" && parsed.botId.length > 0
            ? parsed.botId
            : null
        if (targetId) {
          context.botTypingAuthCache?.invalidateAgent(targetId)
          context.telemetryCache?.invalidateAgent(targetId)
        } else {
          context.botTypingAuthCache?.clear()
          context.telemetryCache?.clear()
        }
      }
    } catch {
      // Non-JSON /push payload does not affect typing cache invalidation.
    }
    const sent = forwardToCommunityMachine(context, body).sent
    if (sent > 0) await hooks.recordPendingRestarts(body)
    return new Response(JSON.stringify({ sent }), {
      headers: { "Content-Type": "application/json" },
    })
  }

  if (
    request.method === "POST" &&
    (url.pathname === "/push-model-switch" || url.pathname === "/push-provider-switch")
  ) {
    let payload: unknown
    try {
      payload = await request.json()
    } catch {
      return new Response(JSON.stringify({ sent: 0 }), { status: 400 })
    }
    if (!payload || typeof payload !== "object") {
      return new Response(JSON.stringify({ sent: 0 }), { status: 400 })
    }
    const raw = payload as Record<string, unknown>
    const { agentId, config, launchId, from, to } = raw
    if (
      typeof agentId !== "string" || agentId.length === 0 ||
      typeof launchId !== "string" || launchId.length === 0 ||
      !config || typeof config !== "object"
    ) {
      return new Response(JSON.stringify({ sent: 0 }), { status: 400 })
    }
    const providerSwitch = url.pathname === "/push-provider-switch"
    if (
      providerSwitch
        ? typeof from !== "string" || from.length === 0 || typeof to !== "string" || to.length === 0
        : (from !== null && typeof from !== "string") || (to !== null && typeof to !== "string")
    ) {
      return new Response(JSON.stringify({ sent: 0 }), { status: 400 })
    }
    const frame = JSON.stringify({
      type: providerSwitch ? "agent:reset" : "agent:model_switch",
      agentId,
      config,
      launchId,
    })
    const sent = forwardToCommunityMachine(context, frame).sent
    context.telemetryCache?.invalidateAgent(agentId)
    if (sent > 0) {
      const createdAt = Date.now()
      const attribution: RestartAttribution = providerSwitch
        ? { kind: "provider_switch", from: from as string, to: to as string, createdAt }
        : { kind: "model_switch", from: from as string | null, to: to as string | null, createdAt }
      await context.ctx.storage.put<RestartAttribution>(restartPendingKey(launchId), attribution)
    }
    return new Response(JSON.stringify({ sent }), {
      headers: { "Content-Type": "application/json" },
    })
  }

  if (url.pathname === "/push-runtime-config-update" && request.method === "POST") {
    let payload: unknown
    try {
      payload = await request.json()
    } catch {
      return new Response(JSON.stringify({ sent: 0 }), { status: 400 })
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
      return new Response(JSON.stringify({ sent: 0 }), { status: 400 })
    }
    const sent = forwardToCommunityMachine(context, JSON.stringify({
      type: "agent:runtime_config_update",
      agentId: raw.agentId,
      config: raw.config,
    })).sent
    context.telemetryCache?.invalidateAgent(raw.agentId)
    return new Response(JSON.stringify({ sent }), {
      headers: { "Content-Type": "application/json" },
    })
  }

  if (url.pathname === "/forward-agent-wake" && request.method === "POST") {
    const body = await request.text()
    const attempted = forwardToCommunityMachine(context, body).sent
    await hooks.clearRuntimeErrorOverlay().catch(() => { })
    return new Response(JSON.stringify({ attempted, sent: attempted }), {
      headers: { "Content-Type": "application/json" },
    })
  }

  if (url.pathname === "/forward-agent-wake-batch" && request.method === "POST") {
    const parsed = await readBoundedJsonRequest(request, AGENT_WAKE_BATCH_BODY_MAX_BYTES)
    const raw = parsed.ok && typeof parsed.value === "object" && parsed.value !== null && !Array.isArray(parsed.value)
      ? parsed.value as Record<string, unknown>
      : null
    const commands = raw && Object.keys(raw).every((key) => key === "commands") && Array.isArray(raw.commands)
      ? raw.commands
      : null
    if (
      !commands
      || commands.length === 0
      || commands.length > AGENT_WAKE_BATCH_MAX_COMMANDS
      || commands.some((command) => (
        typeof command !== "object"
        || command === null
        || Array.isArray(command)
        || (command as { type?: unknown }).type !== "agent:wake"
      ))
    ) {
      return new Response(JSON.stringify({ error: "invalid agent wake batch" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      })
    }
    const frames = commands.map((command) => JSON.stringify(command))
    const attempted = forwardBatchToCommunityMachine(context, frames).sent
    await hooks.clearRuntimeErrorOverlay().catch(() => { })
    return new Response(JSON.stringify({ attempted, sent: attempted }), {
      headers: { "Content-Type": "application/json" },
    })
  }

  if (url.pathname === "/register-diagnostic-deadline" && request.method === "POST") {
    let raw: unknown
    try {
      raw = await request.json()
    } catch {
      return new Response(JSON.stringify({ registered: false }), { status: 400 })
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
      return new Response(JSON.stringify({ registered: false }), { status: 400 })
    }
    await registerDiagnosticDeadline(context, machineId, record.deadlineAt as number)
    return new Response(JSON.stringify({ registered: true }), {
      headers: { "Content-Type": "application/json" },
    })
  }

  if (url.pathname === "/forward-diagnostics-collect" && request.method === "POST") {
    let raw: unknown
    try {
      raw = await request.json()
    } catch {
      return new Response(JSON.stringify({ attempted: 0 }), { status: 400 })
    }
    const command = DiagnosticCollectCommandSchema.safeParse(raw)
    if (!command.success) {
      return new Response(JSON.stringify({ attempted: 0 }), { status: 400 })
    }
    const attempted = forwardToCommunityMachine(context, JSON.stringify(command.data)).sent
    return new Response(JSON.stringify({ attempted, sent: attempted }), {
      headers: { "Content-Type": "application/json" },
    })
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

  server.serializeAttachment({
    type: "community-machine",
    machineId: auth.machineId,
    userId: auth.userId,
    authenticated: true,
    connectedAt: Date.now(),
  } as ConnectionState)

  const identity: CommunityMachineIdentity = {
    userId: auth.userId,
    machineId: auth.machineId,
    credentialHash: auth.credentialHash,
  }
  await context.ctx.storage.put(IDENTITY_KEY, identity)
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
): Promise<number> {
  const identity = await context.ctx.storage.get<CommunityMachineIdentity>(IDENTITY_KEY)
  let closed = 0
  for (const ws of context.ctx.getWebSockets()) {
    const s = ws.deserializeAttachment() as ConnectionState
    if (s?.type === "community-machine") {
      try {
        ws.send(JSON.stringify({ type: "error", code: "AUTH_REJECTED" }))
        ws.close(1008, "Revoked")
        closed++
      } catch { /* ok */ }
    }
  }
  await context.ctx.storage.delete(IDENTITY_KEY)
  await context.ctx.storage.delete(HANDLE_KEY)
  const hadError = (await context.ctx.storage.get(RUNTIME_ERROR_KEY)) !== undefined
  await context.ctx.storage.delete(RUNTIME_ERROR_KEY)
  await clearAllPendingRestarts(context)
  if (identity && hadError) {
    await fanOutMachineUpdated(identity.userId, identity.machineId).catch(() => { })
  }
  return closed
}

function forwardToCommunityMachine(context: WsDurableContext, message: string, capability?: "modelDiscovery" | "machineStop" | "machineRefresh" | "pii" | "imConnector"): { sent: number; unsupported: number } {
  let sent = 0
  let unsupported = 0
  for (const ws of context.ctx.getWebSockets()) {
    const state = ws.deserializeAttachment() as ConnectionState
    if (state?.type === "community-machine" && state.authenticated) {
      if (capability && !state[capability]) { unsupported++; continue }
      try {
        ws.send(message)
        sent++
      } catch { /* ok */ }
    }
  }
  return { sent, unsupported }
}

function forwardBatchToCommunityMachine(context: WsDurableContext, frames: readonly string[]): { sent: number } {
  let sent = 0
  for (const ws of context.ctx.getWebSockets()) {
    const state = ws.deserializeAttachment() as ConnectionState
    if (state?.type !== "community-machine" || !state.authenticated) continue
    let deliveredAll = true
    for (const frame of frames) {
      try {
        ws.send(frame)
      } catch {
        deliveredAll = false
        break
      }
    }
    if (deliveredAll) sent++
  }
  return { sent }
}
