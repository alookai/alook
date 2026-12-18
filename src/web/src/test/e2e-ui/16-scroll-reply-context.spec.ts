import { CommunityConversationEntryReadSchema } from "@alook/shared"
import { test, expect } from "./_fixtures/case-fixture"
import { gotoAfterUserWsAuth } from "./_fixtures/actions"
import {
  VIEWPORT,
} from "./_fixtures/message-scroll-characterization"
import { tid } from "./_fixtures/testids"

import { holdNextPage, prepareCase, readGeometry, waitForStableGeometry } from "./16-scroll-pagination.helpers"

for (const kind of ["channel", "dm"] as const) {
  test(`${kind} reply uses the current window or an independent ID context`, async ({ caseActors, caseResources }, testInfo) => {
    const actors = await caseActors(["alice", "bob"])
    const { seedServer, seedChannel, seedJoinServer, seedDm, seedMessage } = actors.seed
    let serverId: string | undefined
    let channelId: string
    if (kind === "channel") {
      serverId = await seedServer("alice", `Reply context ${Date.now()}`)
      await seedJoinServer("alice", "bob", serverId)
      channelId = await seedChannel("alice", serverId, "reply-context")
    } else channelId = await seedDm("alice", actors.userId("bob"))
    const olderId = await seedMessage("bob", channelId, "**Old target** ||hidden preview|| `file_name.ts`")
    let nearbyId = ""
    for (let index = 0; index < 51; index++) {
      const id = await seedMessage("bob", channelId, `context filler ${index}`)
      if (index === 28) nearbyId = id
    }
    const oldReplyId = await seedMessage("bob", channelId, "Reply to old target", { replyToId: olderId })
    const nearbyReplyId = await seedMessage("bob", channelId, "Reply to nearby target", { replyToId: nearbyId })
    await (await prepareCase(actors)).setReadCheckpoint(channelId, nearbyReplyId)
    const { page } = await actors.asUser("alice")
    await page.setViewportSize(VIEWPORT)
    const requests: Array<{ url: string; method: string }> = []
    page.on("request", request => requests.push({ url: request.url(), method: request.method() }))
    const olderPage = await holdNextPage(page, channelId, "cursor", caseResources)
    const entryResponsePromise = page.waitForResponse(response => {
      const url = new URL(response.url())
      return response.request().method() === "GET"
        && url.pathname === `/api/community/channels/${channelId}/messages`
        && url.searchParams.get("entry") === "1"
    })
    await gotoAfterUserWsAuth(page, kind === "dm" ? `/c/me/${channelId}` : `/c/channels/${serverId}/${channelId}`)
    const entryResponse = await entryResponsePromise
    expect(entryResponse.ok()).toBe(true)
    const entry = CommunityConversationEntryReadSchema.parse(await entryResponse.json())
    const rootIds = entry.messages.map(message => message.id)
    const relatedIds = (entry.relatedMessages ?? []).map(message => message.id)
    const olderSeq = (entry.relatedMessages ?? []).find(message => message.id === olderId)?.seq ?? 1
    expect(rootIds).toEqual(expect.arrayContaining([nearbyId, oldReplyId, nearbyReplyId]))
    expect(rootIds).not.toContain(olderId)
    expect(relatedIds).toContain(olderId)
    const scroller = page.getByTestId(tid.messageScroller)
    const nearReply = scroller.getByTestId(tid.message(nearbyReplyId))
    await expect(nearReply).toBeVisible()
    await nearReply.getByRole("button", { name: "Show original message" }).click()
    await expect(scroller.getByTestId(tid.message(nearbyId))).toBeInViewport()
    await waitForStableGeometry(page)
    await expect(page.locator('[role="dialog"], [data-desktop-side-pane]')).toHaveCount(0)
    expect(requests.filter(request => new URL(request.url).searchParams.has("anchor") || new URL(request.url).searchParams.has("anchorSeq"))).toEqual([])
    await scroller.evaluate(element => { element.scrollTop = element.scrollHeight })
    const oldReply = scroller.getByTestId(tid.message(oldReplyId))
    await expect(oldReply).toBeVisible()
    const originalButton = oldReply.getByRole("button", { name: "Show original message" })
    await expect(originalButton).toBeInViewport()
    await expect(originalButton).toContainText("Old target [Spoiler] file_name.ts")
    await expect(originalButton).not.toContainText("hidden preview")
    await expect(scroller.getByTestId(tid.message(olderId))).toHaveCount(0)
    const before = await waitForStableGeometry(page)
    const newCount = await scroller.getByTestId(tid.newDivider).count()
    const context = await holdNextPage(page, channelId, "anchorSeq", caseResources)
    const start = requests.length
    await originalButton.click()
    await context.matched
    const contextSurface = page.locator('[role="dialog"], [data-desktop-side-pane]')
    await expect(contextSurface).toBeVisible()
    await expect(contextSurface.getByText("Old target", { exact: true })).toBeVisible()
    context.release()
    await expect(contextSurface.locator('[data-anchor-row="1"]')).toBeVisible()
    await expect(scroller.getByTestId(tid.message(olderId))).toHaveCount(0)
    expect(await scroller.getByTestId(tid.newDivider).count()).toBe(newCount)
    const after = await readGeometry(page)
    expect(after.firstVisibleId).toBe(before.firstVisibleId)
    if (await page.locator("[data-desktop-side-pane]").isVisible()) {
      await contextSurface.getByRole("button", { name: "Collapse panel" }).click()
      await expect(contextSurface).toBeHidden()
      const afterClose = await waitForStableGeometry(page)
      expect(afterClose.firstVisibleId).toBe(before.firstVisibleId)
      expect(Math.abs(afterClose.scrollTop - before.scrollTop)).toBeLessThanOrEqual(1)
    } else {
      expect(Math.abs(after.scrollTop - before.scrollTop)).toBeLessThanOrEqual(1)
    }
    const contextRequests = requests.slice(start)
    expect(contextRequests.filter(request => new URL(request.url).pathname.includes("/messages/seq/"))).toEqual([])
    expect(contextRequests.filter(request => request.method === "PUT" && new URL(request.url).pathname.endsWith("/read"))).toEqual([])
    expect(contextRequests.filter(request => new URL(request.url).searchParams.get("anchorSeq") === String(olderSeq))).toHaveLength(1)
    await context.dispose()
    await testInfo.attach("reply-context-window.json", { body: Buffer.from(JSON.stringify({ kind, channelId, olderId, nearbyId, oldReplyId, rootIds, relatedIds, olderCursorRequested: olderPage.wasMatched(), olderCursorHeldThroughAssertions: true, before, after, newCount, contextRequests }, null, 2)), contentType: "application/json" })
    await olderPage.dispose()
  })
}
