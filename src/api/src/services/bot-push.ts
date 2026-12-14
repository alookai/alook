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

async function readMachineLifecycleDelivery(
  response: Response,
): Promise<ApiMachineLifecyclePushResult> {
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
    || typeof data.sent !== "number"
    || !Number.isSafeInteger(data.sent)
    || data.sent < 0
    || typeof data.unsupported !== "number"
    || !Number.isSafeInteger(data.unsupported)
    || data.unsupported < 0
  ) {
    return { sent: 0, unsupported: 0, deliveryError: true }
  }
  return { sent: data.sent, unsupported: data.unsupported, deliveryError: false }
}

export async function pushMachineStop(
  env: ApiWsDoEnv,
  machineId: string,
): Promise<ApiMachineLifecyclePushResult> {
  try {
    const response = await wsDoFetch(
      env,
      `/community-machine/by-id/${encodeURIComponent(machineId)}/forward-stop`,
      { method: "POST" },
      { label: machineId, type: "machine:stop" },
    )
    return await readMachineLifecycleDelivery(response)
  } catch (err) {
    log.warn("machine:stop push failed", { machineId, err: String(err) })
    return { sent: 0, unsupported: 0, deliveryError: true }
  }
}

export async function pushMachineRefresh(
  env: ApiWsDoEnv,
  machineId: string,
): Promise<ApiMachineLifecyclePushResult> {
  try {
    const response = await wsDoFetch(
      env,
      `/community-machine/by-id/${encodeURIComponent(machineId)}/forward-refresh`,
      { method: "POST" },
      { label: machineId, type: "machine:refresh" },
    )
    return await readMachineLifecycleDelivery(response)
  } catch {
    log.warn("machine:refresh push failed", { machineId })
    return { sent: 0, unsupported: 0, deliveryError: true }
  }
}

export async function pushMachineRuntimeUpdate(
  env: ApiWsDoEnv,
  machineId: string,
  args: { requestId: string; runtimeId: string },
): Promise<ApiMachineLifecyclePushResult> {
  try {
    const response = await wsDoFetch(
      env,
      `/community-machine/by-id/${encodeURIComponent(machineId)}/forward-runtime-update`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requestId: args.requestId, runtimeId: args.runtimeId }),
      },
      { label: machineId, type: "machine:update_runtime" },
    )
    return await readMachineLifecycleDelivery(response)
  } catch (err) {
    log.warn("machine:update_runtime push failed", { machineId, err: String(err) })
    return { sent: 0, unsupported: 0, deliveryError: true }
  }
}

export async function pushMachineUpdate(
  env: ApiWsDoEnv,
  machineId: string,
): Promise<ApiMachineUpdatePushResult> {
  const path = `/community-machine/by-id/${encodeURIComponent(machineId)}/forward-update`
  try {
    const response = await wsDoFetch(
      env,
      path,
      { method: "POST" },
      { label: machineId, type: "machine:update" },
    )
    if (!response.ok) {
      void response.body?.cancel()
      log.warn("machine:update push non-ok", { machineId, status: response.status })
      return { sent: 0, deliveryError: true }
    }
    const data = (await response.json()) as { sent?: unknown }
    if (typeof data.sent !== "number" || !Number.isSafeInteger(data.sent) || data.sent < 0) {
      log.warn("machine:update push malformed", { machineId })
      return { sent: 0, deliveryError: true }
    }
    return { sent: data.sent, deliveryError: false }
  } catch (err) {
    log.warn("machine:update push threw", { machineId, err: String(err) })
    return { sent: 0, deliveryError: true }
  }
}

export async function pushBatchResetToMachine(
  env: ApiWsDoEnv,
  machineId: string,
  resets: Array<{ agentId: string; config: RuntimeConfig; launchId: string }>,
): Promise<{ sent: number }> {
  const path = `/community-machine/by-id/${encodeURIComponent(machineId)}/forward-batch-reset`
  const body = JSON.stringify({
    resets: resets.map((r) => ({
      agentId: r.agentId,
      config: r.config,
      launchId: r.launchId,
    })),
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
      { label: machineId, type: "machine:reset_all" },
    )
    if (!res.ok) {
      void res.body?.cancel()
      log.warn("machine:reset_all push non-ok", { machineId, status: res.status })
      return { sent: 0 }
    }
    const data = (await res.json()) as { sent?: unknown }
    return typeof data.sent === "number" && Number.isSafeInteger(data.sent) && data.sent >= 0
      ? { sent: data.sent }
      : { sent: 0 }
  } catch (err) {
    log.warn("machine:reset_all push threw", { machineId, err: String(err) })
    return { sent: 0 }
  }
}

export async function pushBotEventToMachine(
  env: ApiWsDoEnv,
  machineId: string,
  event: ApiBotEventFrame,
): Promise<{ sent: number }> {
  const path = `/community-machine/by-id/${encodeURIComponent(machineId)}/push`
  try {
    const res = await wsDoFetch(
      env,
      path,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(event),
      },
      { label: machineId, type: event.type },
    )
    if (!res.ok) {
      void res.body?.cancel()
      log.warn("bot event push non-ok", {
        machineId,
        type: event.type,
        status: res.status,
      })
      return { sent: 0 }
    }
    const data = (await res.json()) as { sent?: unknown }
    return typeof data.sent === "number" && Number.isSafeInteger(data.sent) && data.sent >= 0
      ? { sent: data.sent }
      : { sent: 0 }
  } catch (err) {
    log.warn("bot event push threw", {
      machineId,
      type: event.type,
      err: String(err),
    })
    return { sent: 0 }
  }
}
