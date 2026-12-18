import React from "react"
import { describe, expect, it } from "vitest"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { renderHook } from "@/test/react-dom-harness"
import { communityCollectionQuery } from "./queries"
import { useServerMemberProjection } from "./projections"

describe("communityCollectionQuery caching & projections", () => {
  it("keeps distinct cache entries for delimiter/null/undefined/all filterKey collisions and configures finite gcTime", async () => {
    const { registry } = await createCommunityQueryOwner()
    const q1 = communityCollectionQuery(registry, "channels", undefined, true, ["a", "b\0c"])
    const q2 = communityCollectionQuery(registry, "channels", undefined, true, ["a\0b", "c"])
    const qNull = communityCollectionQuery(registry, "channels", undefined, true, [null])
    const qNullStr = communityCollectionQuery(registry, "channels", undefined, true, ["null"])
    const qUndef = communityCollectionQuery(registry, "channels", undefined, true, [undefined])
    const qAll = communityCollectionQuery(registry, "channels", undefined, true, undefined)
    const qAllLiteral = communityCollectionQuery(registry, "channels", undefined, true, ["__all__"])

    const distinct = new Set([q1, q2, qNull, qNullStr, qUndef, qAll, qAllLiteral])
    expect(distinct.size).toBe(7)
    expect(communityCollectionQuery(registry, "channels", undefined, true, ["a", "b\0c"])).toBe(q1)
    expect((q1 as unknown as { config?: { gcTime?: number } }).config?.gcTime).toBeGreaterThan(0)
  })

  it("preserves empty-array data contract for useServerMemberProjection(serverId, [])", async () => {
    const owner = await createCommunityQueryOwner()
    const { result } = renderHook(() => useServerMemberProjection("srv-1", []), {
      wrapper: ({ children }: React.PropsWithChildren) => (
        <CommunityTestProvider client={owner.client} registry={owner.registry}>{children}</CommunityTestProvider>
      ),
    })
    expect(result.current.isReady).toBe(true)
    expect(result.current.isEnabled).toBe(true)
    expect(result.current.data).toEqual([])
  })
})
