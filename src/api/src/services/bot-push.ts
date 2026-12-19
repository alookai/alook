import {
  createLogger,
  type BotAddedFrame,
  type BotRemovedFrame,
  type BotUpdatedFrame,
  type HostCommand,
  type RuntimeConfig,
} from "@alook/shared"
import { wsDoFetch, type ApiWsDoEnv } from "./ws-do-client"

const log = createLogger({ service: "api-community-bot-push" })

export type ApiBotEventFrame =
  | BotAddedFrame
  | BotUpdatedFrame
  | BotRemovedFrame
  | Extract<HostCommand, { type: "agent:event" }>

export type ApiMachineUpdatePushResult =
  | { sent: number; deliveryError: false }
  | { sent: 0; deliveryError: true }

export type ApiMachineLifecyclePushResult =
  | { sent: number; unsupported: number; deliveryError: false }
  | { sent: 0; unsupported: 0; deliveryError: true }

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

export function postMachinePath(
  env: ApiWsDoEnv,
  machineId: string,
  suffix: string,
  type: string,
  payload?: unknown,
): Promise<Response> {
  const init: RequestInit =
    payload === undefined
      ? { method: "POST", headers: { "Content-Type": "application/json" } }
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }
  return wsDoFetch(
    env,
    `/community-machine/by-id/${encodeURIComponent(machineId)}/${suffix}`,
    init,
    { label: machineId, type },
  )
}

async function pushMachineLifecycle(
  env: ApiWsDoEnv,
  machineId: string,
  suffix: string,
  type: string,
  payload?: unknown,
): Promise<ApiMachineLifecyclePushResult> {
  try {
    const response = await postMachinePath(env, machineId, suffix, type, payload)
    if (!response.ok) {
      void response.body?.cancel()
      return { sent: 0, unsupported: 0, deliveryError: true }
    }
    const data: unknown = await response.json()
    if (
      typeof data !== "object"
      || data === null
      || !("sent" in data)
      || !("unsupported" in data)
      || !isNonNegativeSafeInt(data.sent)
      || !isNonNegativeSafeInt(data.unsupported)
    ) {
      return { sent: 0, unsupported: 0, deliveryError: true }
    }
    return { sent: data.sent, unsupported: data.unsupported, deliveryError: false }
  } catch (err) {
    log.warn(`${type} push failed`, { machineId, err: String(err) })
    return { sent: 0, unsupported: 0, deliveryError: true }
  }
}

async function pushMachineSentOnly(
  env: ApiWsDoEnv,
  machineId: string,
  suffix: string,
  type: string,
  payload: unknown,
  logPrefix: string,
  extraLog?: Record<string, unknown>,
): Promise<{ sent: number }> {
  try {
    const res = await postMachinePath(env, machineId, suffix, type, payload)
    if (!res.ok) {
      void res.body?.cancel()
      log.warn(`${logPrefix} push non-ok`, { machineId, ...extraLog, status: res.status })
      return { sent: 0 }
    }
    const data = (await res.json()) as { sent?: unknown }
    return isNonNegativeSafeInt(data.sent) ? { sent: data.sent } : { sent: 0 }
  } catch (err) {
    log.warn(`${logPrefix} push threw`, { machineId, ...extraLog, err: String(err) })
    return { sent: 0 }
  }
}

export function pushMachineStop(
  env: ApiWsDoEnv,
  machineId: string,
): Promise<ApiMachineLifecyclePushResult> {
  return pushMachineLifecycle(env, machineId, "forward-stop", "machine:stop")
}

export function pushMachineRefresh(
  env: ApiWsDoEnv,
  machineId: string,
): Promise<ApiMachineLifecyclePushResult> {
  return pushMachineLifecycle(env, machineId, "forward-refresh", "machine:refresh")
}

export function pushMachineRuntimeUpdate(
  env: ApiWsDoEnv,
  machineId: string,
  runtimeId: string,
): Promise<ApiMachineLifecyclePushResult> {
  return pushMachineLifecycle(env, machineId, "forward-runtime-update", "machine:update_runtime", {
    runtimeId,
  })
}

export async function pushMachineUpdate(
  env: ApiWsDoEnv,
  machineId: string,
): Promise<ApiMachineUpdatePushResult> {
  try {
    const response = await postMachinePath(env, machineId, "forward-update", "machine:update")
    if (!response.ok) {
      void response.body?.cancel()
      log.warn("machine:update push non-ok", { machineId, status: response.status })
      return { sent: 0, deliveryError: true }
    }
    const data = (await response.json()) as { sent?: unknown }
    if (!isNonNegativeSafeInt(data.sent)) {
      log.warn("machine:update push malformed", { machineId })
      return { sent: 0, deliveryError: true }
    }
    return { sent: data.sent, deliveryError: false }
  } catch (err) {
    log.warn("machine:update push threw", { machineId, err: String(err) })
    return { sent: 0, deliveryError: true }
  }
}

export function pushBatchResetToMachine(
  env: ApiWsDoEnv,
  machineId: string,
  resets: Array<{ agentId: string; config: RuntimeConfig; launchId: string }>,
): Promise<{ sent: number }> {
  return pushMachineSentOnly(
    env,
    machineId,
    "forward-batch-reset",
    "machine:reset_all",
    {
      resets: resets.map((r) => ({
        agentId: r.agentId,
        config: r.config,
        launchId: r.launchId,
      })),
    },
    "machine:reset_all",
  )
}

export function pushBotEventToMachine(
  env: ApiWsDoEnv,
  machineId: string,
  event: ApiBotEventFrame,
): Promise<{ sent: number }> {
  return pushMachineSentOnly(env, machineId, "push", event.type, event, "bot event", {
    type: event.type,
  })
}
