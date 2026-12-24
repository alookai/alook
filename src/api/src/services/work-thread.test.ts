import { queries } from "@alook/shared/db"
import { describe, expect, it, vi } from "vitest"
import { createMigratedDb } from "../../../shared/test/helpers/migrated-db"
import {
  dispatchWorkCommand,
  scheduleWorkSessionClose,
} from "./work-thread"
import type { ApiWsDoEnv } from "./ws-do-client"

function makeBodyWithCancelSpy() {
  const cancel = vi.fn(async () => undefined)
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("error body"))
      controller.close()
    },
    cancel,
  })
  return { body, cancel }
}

describe("work-thread service", () => {
  it("dispatches commands via WS_DO_WORKER, cancels unread !res.ok bodies, and maps fetch errors to 503", async () => {
    const fetchMock = vi.fn<NonNullable<ApiWsDoEnv["WS_DO_WORKER"]>["fetch"]>()
    const env: ApiWsDoEnv = { WS_DO_WORKER: { fetch: fetchMock } }

    fetchMock.mockResolvedValueOnce(
      Response.json({ ok: true, exists: true, isGitRepo: true, gitBranch: "main" }),
    )
    const okRes = await dispatchWorkCommand<{ ok: boolean; exists: boolean; isGitRepo: boolean; gitBranch?: string }>(env, "mach/1", {
      type: "work:check_cwd",
      requestId: "req_1",
      cwd: "/repo",
    })
    expect(okRes).toEqual({
      ok: true,
      data: { ok: true, exists: true, isGitRepo: true, gitBranch: "main" },
    })
    expect(fetchMock).toHaveBeenCalledWith(
      "http://internal/community-machine/by-id/mach%2F1/work/command",
      expect.objectContaining({ method: "POST" }),
    )

    const { body, cancel } = makeBodyWithCancelSpy()
    fetchMock.mockResolvedValueOnce(new Response(body, { status: 502 }))
    const failRes = await dispatchWorkCommand(env, "mach-1", {
      type: "work:stop",
      channelId: "wt-1",
      turnId: "turn-1",
    })
    expect(failRes).toEqual({ ok: false, status: 502, error: "Work command dispatch failed" })
    expect(cancel).toHaveBeenCalledOnce()

    fetchMock.mockRejectedValueOnce(new Error("network down"))
    const errRes = await dispatchWorkCommand(env, "mach-1", {
      type: "work:stop",
      channelId: "wt-1",
      turnId: "turn-1",
    })
    expect(errRes).toEqual({ ok: false, status: 503, error: "Machine dispatch unavailable" })
  })

  it("schedules work:session_close via executionCtx.waitUntil and skips empty machineId", async () => {
    const fetchMock = vi.fn<NonNullable<ApiWsDoEnv["WS_DO_WORKER"]>["fetch"]>(async () =>
      Response.json({ sent: 1, unsupported: 0 }),
    )
    const env: ApiWsDoEnv = { WS_DO_WORKER: { fetch: fetchMock } }
    const pending: Promise<unknown>[] = []

    scheduleWorkSessionClose(env, { waitUntil: (p) => pending.push(p) }, null, "wt-1")
    expect(pending).toHaveLength(0)
    expect(fetchMock).not.toHaveBeenCalled()

    scheduleWorkSessionClose(env, { waitUntil: (p) => pending.push(p) }, "mach-1", "wt-1")
    expect(pending).toHaveLength(1)
    await Promise.all(pending)
    expect(fetchMock).toHaveBeenCalledWith(
      "http://internal/community-machine/by-id/mach-1/work/command",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ type: "work:session_close", channelId: "wt-1" }),
      }),
    )

    scheduleWorkSessionClose(env, undefined, "mach-1", "wt-2")
    await Promise.resolve()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("executes remaining shared read-state and work-thread queries against migrated SQLite", async () => {
    const handle = createMigratedDb()
    try {
      expect(await queries.communityReadState.getReadState(handle.db, { userId: "u_1", channelId: "ch_1" })).toBeNull()
      expect(await queries.communityWorkThread.listWorkThreadAllNotifyBotIds(handle.db, "ch_1", "u_1")).toEqual([])
      expect(await queries.communityWorkThread.getWorkThreadForOwnerWithMachine(handle.db, "u_1", "ch_1")).toBeNull()
    } finally {
      handle.sqlite.close()
    }
  })
})
