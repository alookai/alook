import { beforeEach, describe, expect, it, vi } from "vitest"
import { createRouterTestContext, getSharedMocks, loadRouter } from "./test-harness"

const mocks = getSharedMocks()
const command = {
  type: "accounts:manage",
  requestId: "req_1",
  operation: { type: "login_submit_code", poolId: "claude", flowId: "flow_1", code: "oauth-code" },
}
const makeReq = (body: unknown = command) =>
  new Request("http://localhost/community-machine/by-id/machine/accounts", {
    method: "POST",
    body: JSON.stringify(body),
  })

describe("machine accounts control routing", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getActiveDoNamesForMachine.mockResolvedValue(["cred_1"])
  })

  it("forwards validated accounts:manage commands to /accounts on the machine DO", async () => {
    const { env, doMock } = createRouterTestContext()
    doMock.stubFetch.mockResolvedValue(Response.json({ sent: 1, unsupported: 0 }))
    const response = await (await loadRouter()).fetch(makeReq(), { ...env, DB: {} as D1Database })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ sent: 1, unsupported: 0 })
    expect(doMock.idFromName).toHaveBeenCalledWith("community-machine:cred_1")
    const forwarded = doMock.stubFetch.mock.calls[0]![0] as Request
    expect(new URL(forwarded.url).pathname).toBe("/accounts")
    expect(await forwarded.json()).toEqual(command)
  })

  it("stops after the first DO delivers (singleSocket) so OAuth codes never reach multiple sockets", async () => {
    mocks.getActiveDoNamesForMachine.mockResolvedValue(["cred_1", "cred_2"])
    const { env, doMock } = createRouterTestContext()
    doMock.stubFetch.mockResolvedValueOnce(Response.json({ sent: 1, unsupported: 0 }))
    const response = await (await loadRouter()).fetch(makeReq(), { ...env, DB: {} as D1Database })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ sent: 1, unsupported: 0 })
    expect(doMock.stubFetch).toHaveBeenCalledTimes(1)
  })

  it("continues across DOs if the first DO has no capable socket and aggregates unsupported count", async () => {
    mocks.getActiveDoNamesForMachine.mockResolvedValue(["cred_legacy", "cred_new"])
    const { env, doMock } = createRouterTestContext()
    doMock.stubFetch
      .mockResolvedValueOnce(Response.json({ sent: 0, unsupported: 1 }))
      .mockResolvedValueOnce(Response.json({ sent: 1, unsupported: 0 }))
    const response = await (await loadRouter()).fetch(makeReq(), { ...env, DB: {} as D1Database })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ sent: 1, unsupported: 1 })
    expect(doMock.stubFetch).toHaveBeenCalledTimes(2)
  })

  it("rejects invalid payloads with 400 and corrupt receipts or lookup errors with 503", async () => {
    const { env, doMock } = createRouterTestContext()
    const bad = await (await loadRouter()).fetch(
      makeReq({ ...command, extra: "bad" }),
      { ...env, DB: {} as D1Database },
    )
    expect(bad.status).toBe(400)
    expect(doMock.stubFetch).not.toHaveBeenCalled()

    doMock.stubFetch.mockResolvedValueOnce(Response.json({ sent: "1", unsupported: 0 }))
    const corrupt = await (await loadRouter()).fetch(makeReq(), { ...env, DB: {} as D1Database })
    expect(corrupt.status).toBe(503)

    mocks.getActiveDoNamesForMachine.mockRejectedValueOnce(new Error("db down"))
    const dbErr = await (await loadRouter()).fetch(makeReq(), { ...env, DB: {} as D1Database })
    expect(dbErr.status).toBe(503)
  })
})
