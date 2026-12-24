import type { WorkHostCommand } from "@alook/shared"
import type { ApiExecutionContextLike } from "./broadcast"
import { wsDoFetch, type ApiWsDoEnv } from "./ws-do-client"

export type ApiWorkCommandDispatchResult = {
  sent: number
  unsupported: number
}

export async function dispatchWorkCommand<T = ApiWorkCommandDispatchResult>(
  env: ApiWsDoEnv,
  machineId: string,
  command: WorkHostCommand,
): Promise<{ ok: true; data: T } | { ok: false; status: number; error: string }> {
  try {
    const res = await wsDoFetch(
      env,
      `/community-machine/by-id/${encodeURIComponent(machineId)}/work/command`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(command),
      },
      { label: "work-command", type: command.type },
    )
    if (!res.ok) {
      void res.body?.cancel()?.catch(() => undefined)
      return { ok: false, status: res.status, error: "Work command dispatch failed" }
    }
    return { ok: true, data: (await res.json()) as T }
  } catch {
    return { ok: false, status: 503, error: "Machine dispatch unavailable" }
  }
}

export function scheduleWorkSessionClose(
  env: ApiWsDoEnv,
  executionCtx: ApiExecutionContextLike | undefined,
  machineId: string | null | undefined,
  channelId: string,
  opts?: { cleanupScratch?: boolean },
): void {
  if (!machineId) return
  const task = dispatchWorkCommand(env, machineId, {
    type: "work:session_close",
    channelId,
    ...(opts?.cleanupScratch ? { cleanupScratch: true } : {}),
  }).catch(() => undefined)
  if (executionCtx) {
    try {
      executionCtx.waitUntil(task)
      return
    } catch {
      // Non-CF test context without waitUntil
    }
  }
  void task
}
