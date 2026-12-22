import { isDesktop, isTauri, tauriInvoke } from "@alook/shared/mode"
import {
  LocalBridgeWorkFrameSchema,
  LocalBridgeWorkSnapshotResponseSchema,
  type LocalBridgeWorkAckSyncRequest,
  type LocalBridgeWorkCancelUnsyncedRequest,
  type LocalBridgeWorkCheckCwdRequest,
  type LocalBridgeWorkFrame,
  type LocalBridgeWorkRespondRequest,
  type LocalBridgeWorkSendRequest,
  type LocalBridgeWorkSnapshotResponse,
  type LocalBridgeWorkSteerRequest,
  type LocalBridgeWorkStopRequest,
} from "@alook/shared"
import { isOutdatedNativeError } from "../native-error"
import type { LocalBridgeStatus } from "./desktop-local-bridge"

export type LocalBridgeWorkCommandResult<T = unknown> = {
  ok: boolean
  status: number
  body: T | null
}

export type LocalWorkBridgeState = {
  connected: boolean
}

export type LocalWorkBridgeChannelEvent =
  | { type: "frame"; frame: unknown }
  | { type: "state"; connected: boolean }

type TauriChannel<T = unknown> = {
  onmessage: (payload: T) => void
}

type TauriCoreWindow = Window & {
  __TAURI__?: {
    core?: {
      Channel?: new <T = unknown>() => TauriChannel<T>
    }
  }
}

let workBridgeOutdated = false
let pickDirectoryUnsupported = false
let activeRefCount = 0
let subscriptionGeneration = 0
let bridgeEpoch = 0
let activeRegistrationId: number | null = null
let activeChannel: TauriChannel<LocalWorkBridgeChannelEvent> | null = null

const frameListeners = new Set<(frame: LocalBridgeWorkFrame) => void>()
const stateListeners = new Set<(state: LocalWorkBridgeState) => void>()
const pickDirectorySupportListeners = new Set<() => void>()

function isDesktopBridgeRuntime(): boolean {
  return isTauri() && isDesktop()
}

export function isLocalWorkThread(
  bridge: LocalBridgeStatus | null | undefined,
  threadMachineId: string | null | undefined,
  currentUserId: string | null | undefined,
): boolean {
  const bridgeOwner = typeof bridge?.ownerUserId === "string" ? bridge.ownerUserId.trim() : ""
  const currentOwner = typeof currentUserId === "string" ? currentUserId.trim() : ""
  return Boolean(
    isDesktopBridgeRuntime()
    && !workBridgeOutdated
    && bridge?.available
    && threadMachineId
    && bridge.machineId === threadMachineId
    && bridgeOwner.length > 0
    && currentOwner.length > 0
    && bridgeOwner === currentOwner,
  )
}

export function generateLocalWorkId(prefix: "wt" | "ws" = "wt"): string {
  const raw = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().replace(/-/g, "").slice(0, 24)
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 16)}`.slice(0, 24)
  return `${prefix}_${raw}`
}

export async function invokeLocalWorkCommand<T = unknown>({
  path,
  method = "POST",
  body,
}: {
  path: string
  method?: "GET" | "POST"
  body?: unknown
}): Promise<LocalBridgeWorkCommandResult<T>> {
  if (!isDesktopBridgeRuntime() || workBridgeOutdated) {
    return { ok: false, status: 0, body: null }
  }
  try {
    const res = await tauriInvoke<{ ok?: unknown; status?: unknown; body?: unknown }>(
      "daemon_local_bridge_work_command",
      {
        path,
        method,
        ...(body !== undefined ? { body } : {}),
      },
    )
    const status = typeof res?.status === "number" && Number.isFinite(res.status) ? res.status : 0
    const ok = res?.ok === true && status >= 200 && status < 300
    return {
      ok,
      status,
      body: (res?.body ?? null) as T | null,
    }
  } catch (error) {
    if (isOutdatedNativeError(error)) {
      workBridgeOutdated = true
    }
    return { ok: false, status: 0, body: null }
  }
}

export type PickWorkDirectoryOptions = {
  defaultPath?: string
  title?: string
}

export function isPickWorkDirectorySupported(): boolean {
  return isDesktopBridgeRuntime() && !pickDirectoryUnsupported
}

export function subscribePickWorkDirectorySupport(listener: () => void): () => void {
  pickDirectorySupportListeners.add(listener)
  return () => {
    pickDirectorySupportListeners.delete(listener)
  }
}

function markPickDirectoryUnsupported(): void {
  if (pickDirectoryUnsupported) return
  pickDirectoryUnsupported = true
  for (const listener of pickDirectorySupportListeners) {
    listener()
  }
}

export async function pickWorkDirectory(
  options?: PickWorkDirectoryOptions,
): Promise<string | null> {
  if (!isDesktopBridgeRuntime() || pickDirectoryUnsupported) {
    return null
  }
  const args: { defaultPath?: string; title?: string } = {}
  const defaultPath = options?.defaultPath?.trim()
  if (defaultPath) args.defaultPath = defaultPath
  const title = options?.title?.trim()
  if (title) args.title = title
  try {
    const selected = await tauriInvoke<string | null>("pick_work_directory", args)
    if (typeof selected === "string" && selected.trim().length > 0) {
      return selected.trim()
    }
    return null
  } catch (error) {
    if (isOutdatedNativeError(error)) {
      markPickDirectoryUnsupported()
    }
    return null
  }
}

export function localWorkSend(body: LocalBridgeWorkSendRequest): Promise<LocalBridgeWorkCommandResult> {
  return invokeLocalWorkCommand({ path: "/v1/work/send", method: "POST", body })
}

export function localWorkSteer(body: LocalBridgeWorkSteerRequest): Promise<LocalBridgeWorkCommandResult> {
  return invokeLocalWorkCommand({ path: "/v1/work/steer", method: "POST", body })
}

export function localWorkRespond(body: LocalBridgeWorkRespondRequest): Promise<LocalBridgeWorkCommandResult> {
  return invokeLocalWorkCommand({ path: "/v1/work/respond", method: "POST", body })
}

export function localWorkStop(body: LocalBridgeWorkStopRequest): Promise<LocalBridgeWorkCommandResult> {
  return invokeLocalWorkCommand({ path: "/v1/work/stop", method: "POST", body })
}

export type LocalWorkCheckCwdBody = {
  ok?: boolean
  exists: boolean
  isGitRepo: boolean
  gitBranch?: string | null
  error?: string
}

export function localWorkCheckCwd(
  body: LocalBridgeWorkCheckCwdRequest,
): Promise<LocalBridgeWorkCommandResult<LocalWorkCheckCwdBody>> {
  return invokeLocalWorkCommand<LocalWorkCheckCwdBody>({ path: "/v1/work/check-cwd", method: "POST", body })
}

export function localWorkAckSync(body: LocalBridgeWorkAckSyncRequest): Promise<LocalBridgeWorkCommandResult> {
  return invokeLocalWorkCommand({ path: "/v1/work/ack-sync", method: "POST", body })
}

export function localWorkCancelUnsynced(
  body: LocalBridgeWorkCancelUnsyncedRequest,
): Promise<LocalBridgeWorkCommandResult> {
  return invokeLocalWorkCommand({ path: "/v1/work/cancel-unsynced", method: "POST", body })
}

export async function localWorkSnapshot(
  channelId: string,
  machineId: string,
): Promise<LocalBridgeWorkSnapshotResponse | null> {
  const path = `/v1/work/snapshot?channelId=${encodeURIComponent(channelId)}&machineId=${encodeURIComponent(machineId)}`
  const res = await invokeLocalWorkCommand({ path, method: "GET" })
  if (!res.ok || !res.body) return null
  const parsed = LocalBridgeWorkSnapshotResponseSchema.safeParse(res.body)
  return parsed.success ? parsed.data : null
}

function detachChannel(channel: TauriChannel<LocalWorkBridgeChannelEvent> | null | undefined): void {
  if (!channel) return
  channel.onmessage = () => {}
}

function handleChannelMessage(gen: number, epoch: number, payload: unknown): void {
  if (epoch !== bridgeEpoch || subscriptionGeneration !== gen || activeRefCount === 0) return
  if (!payload || typeof payload !== "object") return
  const event = payload as { type?: unknown; frame?: unknown; connected?: unknown }
  if (event.type === "frame") {
    const parsed = LocalBridgeWorkFrameSchema.safeParse(event.frame)
    if (!parsed.success) return
    for (const listener of frameListeners) {
      listener(parsed.data)
    }
    return
  }
  if (event.type === "state" && typeof event.connected === "boolean") {
    const nextState: LocalWorkBridgeState = { connected: event.connected }
    for (const listener of stateListeners) {
      listener(nextState)
    }
  }
}

async function startNativeWorkSubscription(gen: number, epoch: number): Promise<void> {
  if (typeof window === "undefined" || !isDesktopBridgeRuntime() || workBridgeOutdated) return
  const ChannelCtor = (window as TauriCoreWindow).__TAURI__?.core?.Channel
  if (typeof ChannelCtor !== "function") return

  const channel = new ChannelCtor<LocalWorkBridgeChannelEvent>()
  channel.onmessage = (payload) => {
    handleChannelMessage(gen, epoch, payload)
  }
  activeChannel = channel

  try {
    const registrationId = await tauriInvoke<number>("daemon_local_bridge_work_subscribe", { channel })
    if (epoch !== bridgeEpoch) {
      detachChannel(channel)
      return
    }
    const validId = typeof registrationId === "number" && Number.isFinite(registrationId) ? registrationId : null
    if (subscriptionGeneration !== gen || activeRefCount === 0) {
      detachChannel(channel)
      if (activeChannel === channel) activeChannel = null
      if (validId !== null) {
        void tauriInvoke("daemon_local_bridge_work_unsubscribe", { registrationId: validId }).catch(() => undefined)
      }
      return
    }
    activeRegistrationId = validId
  } catch (error) {
    detachChannel(channel)
    if (epoch !== bridgeEpoch) return
    if (isOutdatedNativeError(error)) {
      workBridgeOutdated = true
    }
    if (subscriptionGeneration === gen) {
      if (activeChannel === channel) activeChannel = null
      activeRegistrationId = null
    }
  }
}

export function subscribeLocalWorkEvents(handlers: {
  onFrame?: (frame: LocalBridgeWorkFrame) => void
  onStateChange?: (state: LocalWorkBridgeState) => void
}): () => void {
  if (!isDesktopBridgeRuntime() || workBridgeOutdated) {
    return () => {}
  }
  if (handlers.onFrame) frameListeners.add(handlers.onFrame)
  if (handlers.onStateChange) stateListeners.add(handlers.onStateChange)
  activeRefCount += 1
  if (activeRefCount === 1) {
    const gen = ++subscriptionGeneration
    void startNativeWorkSubscription(gen, bridgeEpoch)
  }

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    if (handlers.onFrame) frameListeners.delete(handlers.onFrame)
    if (handlers.onStateChange) stateListeners.delete(handlers.onStateChange)
    activeRefCount = Math.max(0, activeRefCount - 1)
    if (activeRefCount === 0) {
      subscriptionGeneration += 1
      detachChannel(activeChannel)
      activeChannel = null
      const registrationId = activeRegistrationId
      activeRegistrationId = null
      if (registrationId !== null) {
        void tauriInvoke("daemon_local_bridge_work_unsubscribe", { registrationId }).catch(() => undefined)
      }
    }
  }
}

export function resetDesktopLocalWorkBridgeForTest(): void {
  bridgeEpoch += 1
  subscriptionGeneration += 1
  activeRefCount = 0
  activeRegistrationId = null
  workBridgeOutdated = false
  pickDirectoryUnsupported = false
  detachChannel(activeChannel)
  activeChannel = null
  frameListeners.clear()
  stateListeners.clear()
  pickDirectorySupportListeners.clear()
}
