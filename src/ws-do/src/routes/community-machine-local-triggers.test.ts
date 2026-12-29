import { beforeEach, describe, expect, it, vi } from "vitest"
import { createRouterTestContext, getSharedMocks, loadRouter } from "./test-harness"

const mocks = getSharedMocks()
const command = {
  type: "local_triggers:manage",
  requestId: "lt_req_1",
  botId: "bot-1",
  operation: { action: "list" },
}
const makeRequest = (body: unknown = command, path = "/community-machine/by-id/machine-1/local-triggers") =>
  new Request(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body) })

describe("local triggers control routing", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getActiveDoNamesForMachine.mockResolvedValue(["cred-1"])
  })

  it("forwards validated commands to machine DO and returns the synchronous frame", async () => {
    const { env, doMock } = createRouterTestContext()
    const frame = {
      type: "local_triggers_result",
      botId: "bot-1",
      requestId: "lt_req_1",
      result: { status: "complete", triggers: [] },
    }
    doMock.stubFetch.mockResolvedValue(Response.json({ ok: true, frame }))

    const response = await (await loadRouter()).fetch(makeRequest(), { ...env, DB: {} as D1Database })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, frame })
    expect(doMock.idFromName).toHaveBeenCalledWith("community-machine:cred-1")
    const forwarded = doMock.stubFetch.mock.calls[0]![0] as Request
    expect(new URL(forwarded.url).pathname).toBe("/local-triggers")
    expect(await forwarded.json()).toEqual(command)
  })

  it("rejects malformed payloads and invalid machineId with 400", async () => {
    const { env, doMock } = createRouterTestContext()
    const badBody = await (await loadRouter()).fetch(
      makeRequest({ ...command, extra: "nope" }),
      { ...env, DB: {} as D1Database },
    )
    expect(badBody.status).toBe(400)
    const badPath = await (await loadRouter()).fetch(
      makeRequest(command, "/community-machine/by-id/%E0%A4%A/local-triggers"),
      { ...env, DB: {} as D1Database },
    )
    expect(badPath.status).toBe(400)
    expect(doMock.stubFetch).not.toHaveBeenCalled()
  })

  it("maps unsupported (409), offline (409), timeout (504), and dispatch errors (503)", async () => {
    const { env, doMock } = createRouterTestContext()

    doMock.stubFetch.mockResolvedValueOnce(Response.json({ ok: false, code: "unsupported" }))
    const unsupported = await (await loadRouter()).fetch(makeRequest(), { ...env, DB: {} as D1Database })
    expect(unsupported.status).toBe(409)
    expect(await unsupported.json()).toEqual({ ok: false, code: "unsupported" })

    doMock.stubFetch.mockResolvedValueOnce(Response.json({ ok: false, code: "machine_offline" }))
    const offline = await (await loadRouter()).fetch(makeRequest(), { ...env, DB: {} as D1Database })
    expect(offline.status).toBe(409)
    expect(await offline.json()).toEqual({ ok: false, code: "machine_offline" })

    doMock.stubFetch.mockResolvedValueOnce(Response.json({ ok: false, code: "timeout" }))
    const timedOut = await (await loadRouter()).fetch(makeRequest(), { ...env, DB: {} as D1Database })
    expect(timedOut.status).toBe(504)
    expect(await timedOut.json()).toEqual({ ok: false, code: "timeout" })

    doMock.stubFetch.mockResolvedValueOnce(new Response("boom", { status: 500 }))
    const doError = await (await loadRouter()).fetch(makeRequest(), { ...env, DB: {} as D1Database })
    expect(doError.status).toBe(503)
    expect(await doError.json()).toEqual({ ok: false, code: "unavailable" })

    mocks.getActiveDoNamesForMachine.mockRejectedValueOnce(new Error("db down"))
    const unavailable = await (await loadRouter()).fetch(makeRequest(), { ...env, DB: {} as D1Database })
    expect(unavailable.status).toBe(503)
  })

  it("fans out synchronous IM wait requests via shared fanOutSyncMachineRpc", async () => {
    const { env, doMock } = createRouterTestContext()
    doMock.stubFetch.mockResolvedValueOnce(Response.json({ ok: true, frame: { type: "im_status" } }))
    const req = new Request("http://localhost/community-machine/by-id/machine-1/im?wait=1", {
      method: "POST",
      body: JSON.stringify({
        type: "im:qr_start",
        requestId: "req-1",
        triggerId: "trg-1",
        botId: "bot-1",
        provider: "wechat",
      }),
    })
    const res = await (await loadRouter()).fetch(req, { ...env, DB: {} as D1Database })
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ ok: true, frame: { type: "im_status" } })
  })
})
