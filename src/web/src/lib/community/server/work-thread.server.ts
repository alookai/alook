import { getCloudflareContext } from "@opennextjs/cloudflare"
import type { WorkDirEntry, WorkHostCommand, WorkLiveTurnSnapshot } from "@alook/shared"
import { wsDoFetch } from "@/lib/broadcast"

export type WorkCommandDispatchResult = {
  sent: number
  unsupported: number
}

export type WorkCwdCheckResponse = {
  ok: boolean
  exists: boolean
  isGitRepo: boolean
  gitBranch?: string | null
  error?: string
}

export type WorkListDirsResponse = {
  ok: boolean
  baseDir: string
  entries: WorkDirEntry[]
  error?: string
}

export async function dispatchWorkCommand<T = WorkCommandDispatchResult>(
  env: Env,
  machineId: string,
  command: WorkHostCommand,
): Promise<{ ok: true; data: T } | { ok: false; status: number; error: string }> {
  try {
    const res = await wsDoFetch(env, `/community-machine/by-id/${encodeURIComponent(machineId)}/work/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(command),
    })
    if (!res.ok) {
      return { ok: false, status: res.status, error: "Work command dispatch failed" }
    }
    return { ok: true, data: (await res.json()) as T }
  } catch {
    return { ok: false, status: 503, error: "Machine dispatch unavailable" }
  }
}

export async function fetchLiveWorkTurn(
  env: Env,
  machineId: string,
  channelId: string,
): Promise<WorkLiveTurnSnapshot | null> {
  try {
    const res = await wsDoFetch(
      env,
      `/community-machine/by-id/${encodeURIComponent(machineId)}/work/live?channelId=${encodeURIComponent(channelId)}`,
      { method: "GET" },
    )
    if (!res.ok) return null
    const data = (await res.json()) as { live?: WorkLiveTurnSnapshot | null }
    return data.live ?? null
  } catch {
    return null
  }
}

export function scheduleWorkSessionClose(env: Env, machineId: string | null | undefined, channelId: string): void {
  if (!machineId) return
  const task = dispatchWorkCommand(env, machineId, { type: "work:session_close", channelId }).catch(() => {})
  try {
    getCloudflareContext().ctx.waitUntil(task)
  } catch {
    void task
  }
}
