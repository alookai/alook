import { describe, expect, it, vi } from "vitest"
import {
  dispatchWorkCommand,
  fetchLiveWorkTurn,
  scheduleWorkSessionClose,
  type ApiWorkCwdCheckResponse,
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
    const okRes = await dispatchWorkCommand<ApiWorkCwdCheckResponse>(env, "mach/1", {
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

  it("fetches live work turns, cancels unread !res.ok bodies, and returns null on failure", async () => {
    const fetchMock = vi.fn<NonNullable<ApiWsDoEnv["WS_DO_WORKER"]>["fetch"]>()
    const env: ApiWsDoEnv = { WS_DO_WORKER: { fetch: fetchMock } }

    fetchMock.mockResolvedValueOnce(
      Response.json({
        live: {
          channelId: "wt-1",
          turnId: "turn-1",
          runtime: "claude",
          streamSeq: 3,
          blocks: [{ kind: "text", text: "running" }],
          startedAt: "2026-01-01T00:00:00.000Z",
        },
      }),
    )
    const live = await fetchLiveWorkTurn(env, "mach-1", "wt/1")
    expect(live).toMatchObject({ channelId: "wt-1", turnId: "turn-1", streamSeq: 3 })
    expect(fetchMock).toHaveBeenCalledWith(
      "http://internal/community-machine/by-id/mach-1/work/live?channelId=wt%2F1",
      expect.objectContaining({ method: "GET" }),
    )

    fetchMock.mockResolvedValueOnce(Response.json({}))
    expect(await fetchLiveWorkTurn(env, "mach-1", "wt-1")).toBeNull()

    const { body, cancel } = makeBodyWithCancelSpy()
    fetchMock.mockResolvedValueOnce(new Response(body, { status: 500 }))
    expect(await fetchLiveWorkTurn(env, "mach-1", "wt-1")).toBeNull()
    expect(cancel).toHaveBeenCalledOnce()

    fetchMock.mockRejectedValueOnce(new Error("boom"))
    expect(await fetchLiveWorkTurn(env, "mach-1", "wt-1")).toBeNull()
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
})
