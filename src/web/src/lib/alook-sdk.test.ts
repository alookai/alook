import { afterEach, describe, expect, it, vi } from "vitest"
import { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } from "@alook/shared/community-contract"
import { webSdk } from "./alook-sdk"

const okHeaders = { [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION) }

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("webSdk thin adapter", () => {
  it("delegates GET/POST/PUT/PATCH/DELETE and query params through web transport", async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true }, { headers: okHeaders }))
    vi.stubGlobal("fetch", fetchMock)

    await webSdk.me.getProfile()
    await webSdk.me.updateProfile({ name: "Ada" })
    await webSdk.me.setDmPin("dm1", true)
    await webSdk.me.setDmPin("dm1", false)
    await webSdk.me.getReadState({ sinceRevision: 3 })
    const form = new FormData()
    await webSdk.me.uploadAvatar(form)
    const raw = await webSdk.me.requestAccountDeletionCodeRaw()
    expect(raw.status).toBe(200)
    await webSdk.transport.put("/api/community/custom", "raw-text")
    const rawResp = await webSdk.transport.fetchResponse("/api/community/bots")
    expect(rawResp.status).toBe(200)
    await webSdk.transport.request("/api/community/bots")

    expect(fetchMock).toHaveBeenCalledTimes(10)
    expect(fetchMock.mock.calls[4]?.[0]).toBe("/api/community/users/me/read-state?sinceRevision=3")
  })
})
