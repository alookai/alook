import { createLogger, parseAttemptedCountReceipt, WS_EVENTS, type DiagnosticCollectPayload, type RuntimeConfig } from "@alook/shared"
import type { BotAuditWakeBroadcastEvent } from "@alook/shared/bot-private-inbox-dispatch"
import { wsDoFetch, type ApiWsDoEnv } from "./ws-do-client"

const log = createLogger({ service: "api-community-bot-push-commands" })

export type ApiDiagnosticDeliveryOutcome =
  | { kind: "attempted"; attempted: number }
  | { kind: "offline" }
  | { kind: "ambiguous" }

export async function pushAgentResetToMachine(
  env: ApiWsDoEnv,
  machineId: string,
  args: { agentId: string; config: RuntimeConfig; launchId: string },
): Promise<{ sent: number }> {
  const path = `/community-machine/by-id/${encodeURIComponent(machineId)}/forward-agent-reset`
  const body = JSON.stringify({
    agentId: args.agentId,
    config: args.config,
    launchId: args.launchId,
  })
  try {
    const res = await wsDoFetch(
      env,
      path,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      },
      { label: machineId, type: "agent:reset" },
    )
    if (!res.ok) {
      log.warn("agent:reset push non-ok", { machineId, status: res.status })
      return { sent: 0 }
    }
    const data = (await res.json()) as { sent?: number }
    return { sent: data.sent ?? 0 }
  } catch (err) {
    log.warn("agent:reset push threw", { machineId, err: String(err) })
    return { sent: 0 }
  }
}

export async function pushAgentNapToMachine(
  env: ApiWsDoEnv,
  machineId: string,
  args: { agentId: string; config: RuntimeConfig; launchId: string; handoff?: string },
): Promise<{ sent: number }> {
  const path = `/community-machine/by-id/${encodeURIComponent(machineId)}/forward-agent-nap`
  const body = JSON.stringify({
    agentId: args.agentId,
    config: args.config,
    launchId: args.launchId,
    handoff: args.handoff,
  })
  try {
    const res = await wsDoFetch(
      env,
      path,
      { method: "POST", headers: { "Content-Type": "application/json" }, body },
      { label: machineId, type: "agent:nap" },
    )
    if (!res.ok) {
      log.warn("agent:nap push non-ok", { machineId, status: res.status })
      return { sent: 0 }
    }
    const data = (await res.json()) as { sent?: number }
    return { sent: data.sent ?? 0 }
  } catch (err) {
    log.warn("agent:nap push threw", { machineId, err: String(err) })
    return { sent: 0 }
  }
}

export async function pushAgentModelSwitchToMachine(
  env: ApiWsDoEnv,
  machineId: string,
  args: {
    agentId: string
    config: RuntimeConfig
    launchId: string
    from: string | null
    to: string | null
  },
): Promise<{ sent: number; deliveryError: boolean }> {
  const path = `/community-machine/by-id/${encodeURIComponent(machineId)}/forward-agent-model-switch`
  const body = JSON.stringify({
    agentId: args.agentId,
    config: args.config,
    launchId: args.launchId,
    from: args.from,
    to: args.to,
  })
  try {
    const res = await wsDoFetch(
      env,
      path,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      },
      { label: machineId, type: "agent:model_switch" },
    )
    if (!res.ok) {
      log.warn("agent:model_switch push non-ok", { machineId, status: res.status })
      return { sent: 0, deliveryError: true }
    }
    const data = (await res.json()) as { sent?: number }
    return { sent: data.sent ?? 0, deliveryError: false }
  } catch (err) {
    log.warn("agent:model_switch push threw", { machineId, err: String(err) })
    return { sent: 0, deliveryError: true }
  }
}

export async function pushAgentRuntimeConfigUpdateToMachine(
  env: ApiWsDoEnv,
  machineId: string,
  args: { agentId: string; config: RuntimeConfig },
): Promise<{ sent: number; deliveryError: boolean }> {
  const path = `/community-machine/by-id/${encodeURIComponent(machineId)}/forward-agent-runtime-config-update`
  try {
    const res = await wsDoFetch(
      env,
      path,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(args),
      },
      { label: machineId, type: "agent:runtime_config_update" },
    )
    if (!res.ok) return { sent: 0, deliveryError: true }
    const data = (await res.json()) as { sent?: number }
    return { sent: data.sent ?? 0, deliveryError: false }
  } catch (err) {
    log.warn("agent:runtime_config_update push threw", { machineId, err: String(err) })
    return { sent: 0, deliveryError: true }
  }
}

export async function pushAgentProviderSwitchToMachine(
  env: ApiWsDoEnv,
  machineId: string,
  args: {
    agentId: string
    config: RuntimeConfig
    launchId: string
    from: string
    to: string
  },
): Promise<{ sent: number; deliveryError: boolean }> {
  const path = `/community-machine/by-id/${encodeURIComponent(machineId)}/forward-agent-provider-switch`
  try {
    const res = await wsDoFetch(
      env,
      path,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(args),
      },
      { label: machineId, type: "agent:provider_switch" },
    )
    if (!res.ok) {
      log.warn("agent:provider_switch push non-ok", { machineId, status: res.status })
      return { sent: 0, deliveryError: true }
    }
    const data = (await res.json()) as { sent?: number }
    return { sent: data.sent ?? 0, deliveryError: false }
  } catch (err) {
    log.warn("agent:provider_switch push threw", { machineId, err: String(err) })
    return { sent: 0, deliveryError: true }
  }
}

export async function pushDiagnosticReportToMachine(
  env: ApiWsDoEnv,
  machineId: string,
  payload: DiagnosticCollectPayload,
): Promise<ApiDiagnosticDeliveryOutcome> {
  const path = `/community-machine/by-id/${encodeURIComponent(machineId)}/forward-diagnostics-collect`
  try {
    const response = await wsDoFetch(
      env,
      path,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      { label: machineId, type: "diagnostics:collect" },
    )
    if (!response.ok) return { kind: "ambiguous" }
    const attempted = parseAttemptedCountReceipt(await response.json(), {
      allowLegacySentOnly: false,
    })
    return attempted === 0
      ? { kind: "offline" }
      : { kind: "attempted", attempted }
  } catch {
    return { kind: "ambiguous" }
  }
}

export async function broadcastBotAuditEvent(
  env: ApiWsDoEnv,
  event: BotAuditWakeBroadcastEvent,
): Promise<void> {
  const res = await wsDoFetch(
    env,
    "/internal/broadcast-bot-audit-event",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    },
    { label: event.ownerUserId, type: WS_EVENTS.BOT_AUDIT_EVENT },
  )
  await res.body?.cancel().catch(() => undefined)
  if (!res.ok) {
    throw new Error(`audit broadcast failed: ${res.status}`)
  }
}
