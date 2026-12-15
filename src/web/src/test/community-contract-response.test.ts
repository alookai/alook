import { describe, expect, it } from "vitest"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { isCommunityMediaReadRequest, protectCommunityJsonResponse, rejectUnknownCommunityContract } from "./community-contract-response"

describe("protected community JSON policy", () => {
  it.each([200, 400, 401, 403, 404, 409, 429, 500, 503])("protects status %s and preserves cookies and vary", async (status) => {
    const request = new Request("https://alook.test/api/community/channels/c/messages", { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) } })
    const response = await protectCommunityJsonResponse(request, Response.json(status === 200 ? { value: 1 } : { error: "blocked" }, { status,
      headers: { "Vary": "Origin, cookie", "Cache-Control": "public, max-age=600", "ETag": "old", "Last-Modified": "old", "Set-Cookie": "session=refreshed; HttpOnly" } }))
    expect(response.headers.get("Cache-Control")).toBe("private, no-store, max-age=0")
    expect(response.headers.get("Vary")).toBe("Origin, cookie, X-Alook-Community-Contract, Authorization, X-Alook-Bot-Id")
    expect(response.headers.get("ETag")).toBeNull()
    expect(response.headers.get("Last-Modified")).toBeNull()
    expect(response.headers.get("Set-Cookie")).toBe("session=refreshed; HttpOnly")
    expect(response.headers.get(COMMUNITY_CONTRACT_HEADER)).toBe(String(BUSINESS_SCHEMA_VERSION))
    if (status !== 200) expect(await response.json()).toMatchObject({ contractVersion: BUSINESS_SCHEMA_VERSION, error: { message: "blocked", retryable: status >= 500 || status === 429 } })
  })
  it("preserves the independent media policy and rejects unknown versions", async () => {
    const request = new Request("https://alook.test/api/community/channels/c/icon", { headers: { [COMMUNITY_CONTRACT_HEADER]: "4" } })
    const image = new Response("image", { headers: { "Content-Type": "image/png", "Cache-Control": "private, max-age=86400", "ETag": "asset" } })
    expect(await protectCommunityJsonResponse(request, image)).toBe(image)
    expect(rejectUnknownCommunityContract(request)?.status).toBe(400)
    expect(rejectUnknownCommunityContract(new Request("https://alook.test/api/community/pages/page_1/cover?sourceMessageId=m1"))).toBeNull()
    expect(rejectUnknownCommunityContract(new Request("https://alook.test/api/community/pages/page_1/cover", { method: "PUT" }))?.status).toBe(400)
    expect(rejectUnknownCommunityContract(new Request("https://alook.test/api/calendar", { headers: { [COMMUNITY_CONTRACT_HEADER]: "4" } }))).toBeNull()
  })

  it("classifies read-only community media GET/HEAD requests separately from JSON and mutations", () => {
    for (const method of ["GET", "HEAD"]) {
      for (const path of [
        "/api/community/users/u1/avatar",
        "/api/community/bots/b1/avatar?v=2",
        "/api/community/servers/s1/icon?v=key",
        "/api/community/share-image/avatar/u1",
        "/api/community/pages/p1/cover",
        "/api/community/channels/c1/attachments/a1",
        "/api/community/channels/c1/attachments/a1/thumbnail",
      ]) {
        expect(isCommunityMediaReadRequest(new Request(`https://alook.test${path}`, { method })), `${method} ${path}`).toBe(true)
      }
    }
    expect(isCommunityMediaReadRequest(new Request("https://alook.test/api/community/users/u1/avatar", { method: "POST" }))).toBe(false)
    expect(isCommunityMediaReadRequest(new Request("https://alook.test/api/community/users/me/profile"))).toBe(false)
    expect(isCommunityMediaReadRequest(new Request("https://alook.test/api/users/u1/avatar"))).toBe(false)
  })
})
