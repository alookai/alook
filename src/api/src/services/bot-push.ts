import {
  createLogger,
  LocalTriggerResultFrameSchema,
  type BotAddedFrame,
  type BotRemovedFrame,
  type BotUpdatedFrame,
  type HostCommand,
  type LocalClonesTeardownRemoteCommand,
  type LocalTriggerCommand,
  type LocalTriggerResultFrame,
  type RuntimeConfig,
  type SidechatDeletedFrame,
  type SidechatRenamedFrame,
} from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import type {
  OwnerAuthEnvelope,
  OwnerRevocationList,
  OwnerRevocationListHostCommand,
} from "@alook/shared/owner-auth"
import { wsDoFetch, type ApiWsDoEnv } from "./ws-do-client"

const log = createLogger({ service: "api-community-bot-push" })

export type ApiBotEventFrame =
  | BotAddedFrame
  | BotUpdatedFrame
  | BotRemovedFrame
  | SidechatDeletedFrame
  | SidechatRenamedFrame
  | LocalClonesTeardownRemoteCommand
  | OwnerRevocationListHostCommand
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
  allowMissingUnsupported = false,
): Promise<ApiMachineLifecyclePushResult> {
  try {
    const response = await postMachinePath(env, machineId, suffix, type, payload)
    if (!response.ok) {
      void response.body?.cancel()
      return { sent: 0, unsupported: 0, deliveryError: true }
    }
    const data: unknown = await response.json()
    if (typeof data !== "object" || data === null || !("sent" in data)) {
      return { sent: 0, unsupported: 0, deliveryError: true }
    }
    const rawUnsupported =
      "unsupported" in data ? data.unsupported : allowMissingUnsupported ? 0 : undefined
    if (!isNonNegativeSafeInt(data.sent) || !isNonNegativeSafeInt(rawUnsupported)) {
      return { sent: 0, unsupported: 0, deliveryError: true }
    }
    return { sent: data.sent, unsupported: rawUnsupported, deliveryError: false }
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

export function pushMachineManageCommand(
  env: ApiWsDoEnv,
  machineId: string,
  suffix: string,
  type: string,
  payload: unknown,
): Promise<ApiMachineLifecyclePushResult> {
  return pushMachineLifecycle(env, machineId, suffix, type, payload, true)
}

export type MachineLocalTriggersWaitResult =
  | { ok: true; frame: LocalTriggerResultFrame }
  | { ok: false; code: "machine_offline" | "unsupported" | "timeout" | "unavailable" }

export async function waitForLocalTriggersOnMachine(
  env: ApiWsDoEnv,
  machineId: string,
  command: LocalTriggerCommand,
): Promise<MachineLocalTriggersWaitResult> {
  try {
    const response = await postMachinePath(
      env,
      machineId,
      "local-triggers",
      "local_triggers:manage",
      command,
    )
    const data = (await response.json().catch(() => null)) as {
      ok?: boolean
      code?: "machine_offline" | "unsupported" | "timeout"
      frame?: unknown
    } | null
    if (response.ok && data?.ok) {
      const parsedFrame = LocalTriggerResultFrameSchema.safeParse(data.frame)
      if (parsedFrame.success) return { ok: true, frame: parsedFrame.data }
      return { ok: false, code: "unavailable" }
    }
    return { ok: false, code: data?.code ?? "unavailable" }
  } catch {
    log.warn("local_triggers:manage push failed", { machineId })
    return { ok: false, code: "unavailable" }
  }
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
  ownerAuth?: OwnerAuthEnvelope,
): Promise<ApiMachineLifecyclePushResult> {
  return pushMachineLifecycle(env, machineId, "forward-runtime-update", "machine:update_runtime", {
    runtimeId,
    ...(ownerAuth !== undefined ? { ownerAuth } : {}),
  })
}

export function pushOwnerRevocationListToMachine(
  env: ApiWsDoEnv,
  machineId: string,
  revocationList: OwnerRevocationList,
): Promise<ApiMachineLifecyclePushResult> {
  return pushMachineLifecycle(
    env,
    machineId,
    "forward-owner-revocation-list",
    "owner:revocation_list",
    { revocationList },
    true,
  )
}

export async function pushMachineUpdate(
  env: ApiWsDoEnv,
  machineId: string,
  ownerAuth?: OwnerAuthEnvelope,
): Promise<ApiMachineUpdatePushResult> {
  try {
    const response = await postMachinePath(
      env,
      machineId,
      "forward-update",
      "machine:update",
      ownerAuth !== undefined ? { ownerAuth } : undefined,
    )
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

export async function pushBotEventsBatchToMachine(
  env: ApiWsDoEnv,
  machineId: string,
  commands: ReadonlyArray<Extract<HostCommand, { type: "agent:event" }>>,
): Promise<{ sent: number; unsupported?: boolean }> {
  if (commands.length === 0) return { sent: 0 }
  if (commands.length === 1) return pushBotEventToMachine(env, machineId, commands[0]!)
  try {
    const res = await postMachinePath(env, machineId, "push-batch", "agent:event", { commands })
    if (res.status === 404 || res.status === 405) {
      // Rolling-upgrade signal when alook-api deploys before alook-ws-do (unmatched POST -> 405).
      void res.body?.cancel()
      return { sent: 0, unsupported: true }
    }
    if (!res.ok) {
      void res.body?.cancel()
      log.warn("bot event batch push non-ok", {
        machineId,
        count: commands.length,
        status: res.status,
      })
      return { sent: 0 }
    }
    const data = (await res.json()) as { sent?: unknown }
    return isNonNegativeSafeInt(data.sent) ? { sent: data.sent } : { sent: 0 }
  } catch (err) {
    log.warn("bot event batch push threw", { machineId, count: commands.length, err: String(err) })
    return { sent: 0 }
  }
}

export async function fanOutRemoteLocalClonesTeardown(
  env: ApiWsDoEnv,
  db: Database,
  ownerUserId: string,
  agentId: string,
  hostMachineId: string | null,
  options: { includeHostMachine: boolean; ownerAuth?: OwnerAuthEnvelope },
): Promise<void> {
  try {
    const machines = await queries.communityMachine.listMachinesForUser(db, ownerUserId)
    const targets = new Set(
      machines
        .filter((m) => m.status === "online" && (options.includeHostMachine || m.id !== hostMachineId))
        .map((m) => m.id),
    )
    if (options.includeHostMachine && hostMachineId) {
      targets.add(hostMachineId)
    }
    const event: LocalClonesTeardownRemoteCommand = {
      type: "local_clones:teardown_remote",
      agentId,
      issuedAt: Date.now(),
      ...(options.ownerAuth ? { ownerAuth: options.ownerAuth } : {}),
    }
    await Promise.allSettled(
      [...targets].map((machineId) => pushBotEventToMachine(env, machineId, event)),
    )
  } catch (err) {
    log.warn("remote local clones teardown fanout failed", { agentId, err: String(err) })
  }
}
