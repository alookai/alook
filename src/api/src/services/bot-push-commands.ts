import {
  createLogger,
  parseAttemptedCountReceipt,
  type DiagnosticCollectPayload,
  type RuntimeConfig,
} from "@alook/shared"
import { postMachinePath } from "./bot-push"
import type { ApiWsDoEnv } from "./ws-do-client"

export { broadcastBotAuditEvent } from "./daemon-im-audit"

const log = createLogger({ service: "api-community-bot-push-commands" })

export type ApiDiagnosticDeliveryOutcome =
  | { kind: "attempted"; attempted: number }
  | { kind: "offline" }
  | { kind: "ambiguous" }

async function pushAgentCommand(
  env: ApiWsDoEnv,
  machineId: string,
  suffix: string,
  type: string,
  payload: unknown,
  warnNonOk = true,
): Promise<{ sent: number; deliveryError: boolean }> {
  try {
    const res = await postMachinePath(env, machineId, suffix, type, payload)
    if (!res.ok) {
      void res.body?.cancel()
      if (warnNonOk) log.warn(`${type} push non-ok`, { machineId, status: res.status })
      return { sent: 0, deliveryError: true }
    }
    const data = (await res.json()) as { sent?: number }
    return { sent: data.sent ?? 0, deliveryError: false }
  } catch (err) {
    log.warn(`${type} push threw`, { machineId, err: String(err) })
    return { sent: 0, deliveryError: true }
  }
}

export async function pushAgentResetToMachine(
  env: ApiWsDoEnv,
  machineId: string,
  args: { agentId: string; config: RuntimeConfig; launchId: string },
): Promise<{ sent: number }> {
  const { sent } = await pushAgentCommand(env, machineId, "forward-agent-reset", "agent:reset", {
    agentId: args.agentId,
    config: args.config,
    launchId: args.launchId,
  })
  return { sent }
}

export async function pushAgentNapToMachine(
  env: ApiWsDoEnv,
  machineId: string,
  args: { agentId: string; config: RuntimeConfig; launchId: string; handoff?: string },
): Promise<{ sent: number }> {
  const { sent } = await pushAgentCommand(env, machineId, "forward-agent-nap", "agent:nap", {
    agentId: args.agentId,
    config: args.config,
    launchId: args.launchId,
    handoff: args.handoff,
  })
  return { sent }
}

export function pushAgentModelSwitchToMachine(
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
  return pushAgentCommand(env, machineId, "forward-agent-model-switch", "agent:model_switch", {
    agentId: args.agentId,
    config: args.config,
    launchId: args.launchId,
    from: args.from,
    to: args.to,
  })
}

export function pushAgentRuntimeConfigUpdateToMachine(
  env: ApiWsDoEnv,
  machineId: string,
  args: { agentId: string; config: RuntimeConfig },
): Promise<{ sent: number; deliveryError: boolean }> {
  return pushAgentCommand(
    env,
    machineId,
    "forward-agent-runtime-config-update",
    "agent:runtime_config_update",
    args,
    false,
  )
}

export function pushAgentProviderSwitchToMachine(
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
  return pushAgentCommand(
    env,
    machineId,
    "forward-agent-provider-switch",
    "agent:provider_switch",
    args,
  )
}

export const diagOwnerAuthKvKey = (reportId: string): string => `diag:owner_auth:${reportId}`

export async function pushDiagnosticReportToMachine(
  env: ApiWsDoEnv,
  machineId: string,
  payload: DiagnosticCollectPayload,
): Promise<ApiDiagnosticDeliveryOutcome> {
  try {
    const response = await postMachinePath(
      env,
      machineId,
      "forward-diagnostics-collect",
      "diagnostics:collect",
      payload,
    )
    if (!response.ok) {
      void response.body?.cancel()
      return { kind: "ambiguous" }
    }
    const attempted = parseAttemptedCountReceipt(await response.json(), {
      allowLegacySentOnly: false,
    })
    return attempted === 0 ? { kind: "offline" } : { kind: "attempted", attempted }
  } catch {
    return { kind: "ambiguous" }
  }
}
