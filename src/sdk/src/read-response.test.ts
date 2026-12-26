import { describe, expect, it } from "vitest"
import { BUSINESS_SCHEMA_VERSION as V } from "@alook/shared/business-schema-version"
import { COMMUNITY_CONTRACT_HEADER } from "@alook/shared/community-contract"
import { AlookSchemaMismatchError } from "./errors"
import { decodeCommunityReadResponse } from "./read-response"
import { communityReadTarget } from "./read-target"

const ok = () => new Response(null, { headers: { [COMMUNITY_CONTRACT_HEADER]: String(V) } })
const dec = (p: string, m: string, v: unknown, res = ok(), req: number = V) =>
  decodeCommunityReadResponse(p, m, res, v, req)

describe("communityReadTarget & decodeCommunityReadResponse", () => {
  it("matches target routes, throws AlookSchemaMismatchError when ahead, and validates read scopes", () => {
    expect(communityReadTarget("/api/community/channels/ch%2F1/messages", "post"))
      .toEqual({ channelId: "ch/1", resource: "posted" })
    expect(communityReadTarget("/api/community/channels/ch1/read", "put"))
      .toEqual({ channelId: "ch1", resource: "read" })
    expect(communityReadTarget("/api/community/messages/m1", "GET"))
      .toEqual({ channelId: "", messageId: "m1", resource: "message" })
    expect(communityReadTarget("/api/community/messages/search", "GET")).toBeNull()
    expect(communityReadTarget("/api/community/channels/ch1/messages?entry=1", "GET"))
      .toEqual({ channelId: "ch1", resource: "entry" })
    expect(communityReadTarget("/api/community/channels/ch1", "GET"))
      .toEqual({ channelId: "ch1", resource: "metadata" })
    expect(communityReadTarget("/api/community/channels/ch1/threads", "GET"))
      .toEqual({ channelId: "ch1", resource: "threads" })
    expect(communityReadTarget("/api/community/channels/ch1/members?relation=notify", "GET"))
      .toEqual({ channelId: "ch1", resource: "members" })
    expect(communityReadTarget("/api/community/bots", "GET")).toBeNull()
    expect(communityReadTarget("/api/community/channels/ch1", "DELETE")).toBeNull()
    expect(dec("/api/community/bots", "GET", { ok: 1 })).toEqual({ ok: 1 })
    expect(() => dec("/api/community/channels/ch1/read", "PUT", { contractVersion: V + 1 }))
      .toThrow(AlookSchemaMismatchError)
    expect(() => dec("/api/community/channels/ch1/messages?entry=0", "GET", {})).toThrow()
    expect(() => dec("/api/community/channels/ch1/read", "PUT", { contractVersion: V }, new Response())).toThrow()
    expect(() => dec("/api/community/channels/ch1/read", "PUT", { contractVersion: V }, ok(), V - 1)).toThrow()

    const read = { contractVersion: V, channelId: "ch1", changed: true, targetSeq: 5, revision: 2 }
    expect(dec("/api/community/channels/ch1/read", "PUT", read))
      .toEqual({ changed: true, targetSeq: 5, revision: 2 })
    expect(() => dec("/api/community/channels/bad/read", "PUT", read)).toThrow()
  })
})
