import { CURRENT_COMMUNITY_FIXTURE_HEADERS, communityFixtureFetch, confirmCommunityFixtureApiResponse } from "./_fixtures/business-contract"
import { COMMUNITY_CONTRACT_VERSION, WS_EVENTS } from "@ameyateams/shared"
import { test, expect } from "./_fixtures/case-fixture"
import { captureNotificationRequests, gotoAfterNotificationStartup } from "./_fixtures/community-notification-requests"

import { tid } from "./_fixtures/testids"
import { WEB_URL } from "./_setup/paths"
import type { CaseActors } from "./_fixtures/case-fixture"

async function prepareCase(actors: CaseActors) {
  const { sessionCookie } = actors
  async function mutate(path: string, method: string, body?: unknown) {
    return communityFixtureFetch(`${WEB_URL}${path}`, {
      method,
      headers: { Cookie: sessionCookie("alice"), Origin: WEB_URL, "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
  }
  return { mutate }
}

for (const parentType of ["text", "forum"] as const) {
  for (const privateParent of [false, true]) {
    test(`${privateParent ? "private" : "public"} ${parentType} child separates readable content from participation`, async ({ caseActors }, testInfo) => {
      test.setTimeout(120_000)

      const actors = await caseActors(["alice", "bob"])
      const { asUser, userId } = actors
      const { seedCategory, seedChannel, seedChannelMember, seedForumThread, seedJoinServer, seedMessage, seedServer, seedThread } = actors.seed
      const { mutate } = await prepareCase(actors)

      const serverId = await seedServer("alice", `Realtime ${Date.now()}`)
      const categoryId = privateParent ? await seedCategory("alice", serverId, "Restricted realtime", { private: true }) : undefined
      const parentId = await seedChannel("alice", serverId, "realtime", parentType, categoryId)
      await seedJoinServer("alice", "bob", serverId)
      if (privateParent) await seedChannelMember("alice", parentId, userId("bob"))
      const childId = parentType === "forum"
        ? await seedForumThread("alice", parentId, "Live post", "Initial content")
        : await seedThread("alice", await seedMessage("alice", parentId, "Thread opener"), "Live thread")
      const bob = await asUser("bob")
      const trace = captureNotificationRequests(bob.page)
      const proxy = await gotoAfterNotificationStartup(bob.page, bob.context, trace)
      try {
        trace.phase("content")
        trace.events.length = 0
        trace.requests.length = 0

        const firstId = await seedMessage("alice", childId, "Passive reader receives this")
        await expect.poll(() => trace.events.some((event) => event.type === "community:message.create" && event.message.id === firstId)).toBe(true)
        await bob.page.waitForTimeout(750)
        expect(trace.events.filter((event) => (event.type === "community:unread.bump" || event.type === "community:mention.create") && event.channelId === childId)).toEqual([])
        expect(trace.requests.filter((path) => path === "/api/community/users/me/attention" || path === "/api/community/users/me/dms" || path === `/api/community/channels/${childId}/read`)).toEqual([])

        const connectionBeforeChild = proxy.connectionCount()
        await bob.page.goto(`/c/channels/${serverId}/${childId}`)
        await expect(bob.page.getByTestId(tid.message(firstId))).toBeVisible()
        await expect.poll(() => {
          const current = proxy.connectionCount()
          return current > connectionBeforeChild && proxy.connectionFrames.some((frame) =>
            frame.connectionId === current && frame.direction === "server-to-client"
            && frame.type === "auth.ok" && frame.communityContract === COMMUNITY_CONTRACT_VERSION)
        }).toBe(true)
        const added = await mutate(`/api/community/channels/${childId}/participants`, "POST", { userId: userId("bob") })
        expect(added.status).toBe(201)
        await expect.poll(() => trace.events.some((event) => event.type === WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE && event.relation === "notify" && event.present === true && event.serverId === serverId && event.channelId === childId && event.userId === userId("bob"))).toBe(true)
        const removed = await confirmCommunityFixtureApiResponse(bob.page.request.delete(`/api/community/channels/${childId}/participants/${userId("bob")}`, { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS }))
        expect(removed.status()).toBe(204)
        await expect.poll(() => trace.events.some((event) => event.type === WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE && event.relation === "notify" && event.present === false && event.serverId === serverId && event.channelId === childId && event.userId === userId("bob"))).toBe(true)
        await expect(bob.page.getByTestId(tid.message(firstId))).toBeVisible()
        const secondId = await seedMessage("alice", childId, "Still readable after leaving participation")
        await expect(bob.page.getByTestId(tid.message(secondId))).toBeVisible()

        if (privateParent) {
          const revoked = await mutate(`/api/community/channels/${parentId}/members/${userId("bob")}`, "DELETE")
          expect(revoked.status).toBe(204)
          await expect(bob.page.getByTestId(tid.message(secondId))).toHaveCount(0)
          const denied = await confirmCommunityFixtureApiResponse(bob.page.request.get(`/api/community/channels/${childId}`, { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS }))
          expect([403, 404]).toContain(denied.status())
          const lastId = await seedMessage("alice", childId, "Revoked reader cannot receive this")
          await bob.page.waitForTimeout(750)
          expect(trace.events.some((event) => event.type === "community:message.create" && event.message.id === lastId)).toBe(false)
        }
      } finally {
        await testInfo.attach("community-request-timeline", {
          body: JSON.stringify({ connectionFrames: proxy.connectionFrames, timeline: trace.timeline }, null, 2),
          contentType: "application/json",
        })
      }
    })
  }
}
