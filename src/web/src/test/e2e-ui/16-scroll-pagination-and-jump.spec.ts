import { CommunityConversationEntryReadSchema, CommunityMessagesReadSchema } from "@alook/shared"
import { communityFixtureFetch, confirmCommunityFixtureApiResponse } from "./_fixtures/business-contract"
import { test, expect } from "./_fixtures/case-fixture"
import { composerEditable, gotoAfterUserWsAuth } from "./_fixtures/actions"
import { proxyCommunityWebSockets } from "./_fixtures/community-ws-proxy"
import {
  VIEWPORT,
  establishExactPinnedPrecondition,
  messageCreateCount,
  waitForCommittedGeometry,
  waitForStableTail,
} from "./_fixtures/message-scroll-characterization"
import { tid } from "./_fixtures/testids"
import { WEB_URL } from "./_setup/paths"

import { holdNextPage, prepareCase, readGeometry, waitForStableGeometry } from "./16-scroll-pagination.helpers"

test("anchored channel jumps to the newest tail with one request and follows the next peer message", async ({ caseActors }) => {
  test.setTimeout(120_000)

  const actors = await caseActors(["alice", "bob", "carol"])
  const { asUser, sessionCookie } = actors
  const { seedChannel, seedJoinServer, seedMessage, seedServer } = actors.seed

  const serverId = await seedServer("alice", `Jump Present ${Date.now()}`)
  await seedJoinServer("alice", "bob", serverId)
  await seedJoinServer("alice", "carol", serverId)
  const channelId = await seedChannel("alice", serverId, `jump-present-${Date.now()}`)
  const anchorId = await seedMessage("alice", channelId, "jump anchor")
  let latestId = ""
  for (let index = 1; index <= 120; index++) {
    latestId = await seedMessage(index % 2 === 0 ? "bob" : "carol", channelId, `newer message ${index}`)
  }
  const readResponse = await communityFixtureFetch(`${WEB_URL}/api/community/channels/${channelId}/read`, {
    method: "PUT",
    headers: {
      Cookie: sessionCookie("alice"),
      "Content-Type": "application/json",
      Origin: WEB_URL,
    },
    body: JSON.stringify({ lastReadMessageId: anchorId }),
  })
  expect(readResponse.ok).toBe(true)

  const { page, context } = await asUser("alice")
  const proxy = await proxyCommunityWebSockets(context)
  const endpoint = `/api/community/channels/${channelId}/messages`
  const entryResponse = confirmCommunityFixtureApiResponse(page.waitForResponse(response => response.request().method() === "GET"
    && new URL(response.url()).pathname === endpoint && new URL(response.url()).searchParams.get("entry") === "1"))
  const neighborResponse = confirmCommunityFixtureApiResponse(page.waitForResponse(response => response.request().method() === "GET"
    && new URL(response.url()).pathname === endpoint && new URL(response.url()).searchParams.has("since")))
  void entryResponse.catch(() => undefined)
  void neighborResponse.catch(() => undefined)
  await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}?seq=1`)
  await expect(page.getByTestId(tid.message(anchorId))).toBeVisible({ timeout: 30_000 })
  const entryRead = await entryResponse
  expect(entryRead.status()).toBe(200)
  const entry = CommunityConversationEntryReadSchema.parse(await entryRead.json())
  expect(entry.selection.anchorMessageId).toBe(anchorId)
  expect(entry.page.hasMoreNewer).toBe(true)
  const neighborRead = await neighborResponse
  expect(neighborRead.status()).toBe(200)
  expect(new URL(neighborRead.url()).searchParams.get("since")).toBe(entry.page.newerCursor)
  const neighbor = CommunityMessagesReadSchema.parse(await neighborRead.json())
  expect(neighbor.page.hasMoreNewer).toBe(true)
  expect([...entry.messages, ...neighbor.messages].map(message => message.id)).not.toContain(latestId)
  const jumpButton = page.getByRole("button", { name: "Jump to present", exact: true })
  await expect(jumpButton).toBeVisible({ timeout: 20_000 })
  await expect(jumpButton).toHaveText("")

  let newestGets = 0
  let anchorGets = 0
  const isNewestMessagesUrl = (url: URL) =>
    !url.searchParams.has("entry") && !url.searchParams.has("cursor") && !url.searchParams.has("since") && !url.searchParams.has("anchor") && !url.searchParams.has("anchorSeq")
  page.on("request", (request) => {
    if (request.method() !== "GET") return
    const url = new URL(request.url())
    if (url.pathname !== `/api/community/channels/${channelId}/messages`) return
    if (isNewestMessagesUrl(url)) newestGets += 1
    if (url.searchParams.has("anchor") || url.searchParams.has("anchorSeq")) anchorGets += 1
  })

  const editable = composerEditable(page)
  await editable.fill("retained while returning to present")
  await editable.click()
  const root = page.getByTestId(tid.messageScroller)
  const beforeViewport = await waitForCommittedGeometry(root)
  const viewport = page.viewportSize()!
  await page.setViewportSize({ ...viewport, height: viewport.height - 180 })
  await expect.poll(() => root.evaluate(element => element.clientHeight)).toBeLessThan(beforeViewport.clientHeight)
  await jumpButton.click()
  await expect(page.getByTestId(tid.message(latestId))).toBeVisible({ timeout: 30_000 })
  await expect(jumpButton).toBeHidden()
  await waitForStableTail(root, "requested-present-reduced-viewport")
  await expect(editable).toHaveText("retained while returning to present")
  await expect(page.getByTestId(tid.scrollToPresent)).toBeHidden()
  await page.setViewportSize(viewport)
  await waitForStableTail(root, "requested-present-restored-viewport")
  await expect(page.getByText("Loading newer messages…", { exact: true })).toHaveCount(0)
  await expect.poll(() => newestGets).toBe(1)
  await page.waitForTimeout(1_000) // duplicate newest-fetch exclusion window
  expect(newestGets).toBe(1)
  expect(anchorGets).toBe(0)

  await establishExactPinnedPrecondition(root, "remote-pinned", 0)
  const pinnedBody = `remote pinned ${Date.now()}`
  const pinnedId = await seedMessage("bob", channelId, pinnedBody)
  await expect.poll(() => messageCreateCount(proxy.frames, channelId, pinnedBody)).toBe(1)
  await expect(page.getByTestId(tid.message(pinnedId))).toBeVisible({ timeout: 20_000 })
  await expect.poll(() => root.evaluate((element) =>
    Math.max(0, element.scrollHeight - element.clientHeight - element.scrollTop))).toBeLessThanOrEqual(1)
})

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
    await expect(page.getByRole("dialog")).toHaveCount(0)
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
    const dialog = page.getByRole("dialog")
    await expect(dialog).toBeVisible()
    await expect(dialog.getByText("Old target", { exact: true })).toBeVisible()
    context.release()
    await expect(dialog.locator('[data-anchor-row="1"]')).toBeVisible()
    await expect(scroller.getByTestId(tid.message(olderId))).toHaveCount(0)
    expect(await scroller.getByTestId(tid.newDivider).count()).toBe(newCount)
    const after = await readGeometry(page)
    expect(after.firstVisibleId).toBe(before.firstVisibleId)
    expect(Math.abs(after.scrollTop - before.scrollTop)).toBeLessThanOrEqual(1)
    const contextRequests = requests.slice(start)
    expect(contextRequests.filter(request => new URL(request.url).pathname.includes("/messages/seq/"))).toEqual([])
    expect(contextRequests.filter(request => request.method === "PUT" && new URL(request.url).pathname.endsWith("/read"))).toEqual([])
    expect(contextRequests.filter(request => new URL(request.url).searchParams.get("anchorSeq") === String(olderSeq))).toHaveLength(1)
    await context.dispose()
    await testInfo.attach("reply-context-window.json", { body: Buffer.from(JSON.stringify({ kind, channelId, olderId, nearbyId, oldReplyId, rootIds, relatedIds, olderCursorRequested: olderPage.wasMatched(), olderCursorHeldThroughAssertions: true, before, after, newCount, contextRequests }, null, 2)), contentType: "application/json" })
    await olderPage.dispose()
  })
}

test("under-1-screen channel shows top welcome hero immediately in newest and anchor modes without overlap", async ({ caseActors }) => {
  test.setTimeout(90_000)

  const actors = await caseActors(["alice", "bob"])
  const { asUser } = actors
  const { seedChannel, seedJoinServer, seedMessage, seedServer } = actors.seed

  const serverId = await seedServer("alice", `Short Hero ${Date.now()}`)
  await seedJoinServer("alice", "bob", serverId)
  const channelId = await seedChannel("alice", serverId, `short-hero-${Date.now()}`)
  const ids: string[] = []
  for (let i = 1; i <= 4; i += 1) {
    ids.push(await seedMessage(i % 2 === 0 ? "bob" : "alice", channelId, `short message ${i}`))
  }

  const { page } = await asUser("alice")
  await page.setViewportSize(VIEWPORT)

  for (const url of [
    `/c/channels/${serverId}/${channelId}`,
    `/c/channels/${serverId}/${channelId}?seq=4`,
  ]) {
    await gotoAfterUserWsAuth(page, url)
    const scroller = page.getByTestId(tid.messageScroller)
    await expect(scroller.getByTestId(tid.message(ids[3]!))).toBeVisible({ timeout: 30_000 })
    const hero = scroller.getByText(/Beginning of the channel/)
    await expect(hero).toBeInViewport({ timeout: 15_000 })
    const layout = await scroller.evaluate((root, firstId) => {
      const heroEl = root.querySelector<HTMLElement>('[data-message-row-key="rail:leading"]')
      const firstMsg = root.querySelector<HTMLElement>(`[data-msg-id="${firstId}"]`)
      const heroRect = heroEl?.getBoundingClientRect() ?? null
      const msgRect = firstMsg?.getBoundingClientRect() ?? null
      return {
        scrollHeight: root.scrollHeight,
        clientHeight: root.clientHeight,
        heroHeight: heroRect?.height ?? 0,
        heroBottom: heroRect?.bottom ?? 0,
        firstMsgTop: msgRect?.top ?? 0,
      }
    }, ids[0]!)
    expect(layout.scrollHeight).toBeLessThanOrEqual(layout.clientHeight + 2)
    expect(layout.heroHeight).toBeGreaterThan(80)
    expect(layout.heroBottom).toBeLessThanOrEqual(layout.firstMsgTop + 2)
  }
})

test("scrolling past window cap then returning to physical bottom with tall messages loads newest without stalling", async ({ caseActors }) => {
  test.setTimeout(180_000)

  const actors = await caseActors(["alice", "bob"])
  const { asUser } = actors
  const { seedChannel, seedJoinServer, seedServer } = actors.seed

  const serverId = await seedServer("alice", `Deep Scroll Newer ${Date.now()}`)
  await seedJoinServer("alice", "bob", serverId)
  const channelId = await seedChannel("alice", serverId, `deep-scroll-newer-${Date.now()}`)
  const ids = await actors.seedHistory(
    channelId,
    Array.from({ length: 460 }, (_, index) => ({
      author: index % 2 === 0 ? "alice" : "bob",
      content: index >= 360 && index <= 420 && index % 4 === 0
        ? Array.from({ length: 24 }, (_, line) => `tall block ${index} line ${line} ${"w".repeat(20)}`).join("\n")
        : `history item ${index + 1}`,
    })),
  )
  const latestId = ids.at(-1)!

  const { page } = await asUser("alice")
  await page.setViewportSize(VIEWPORT)
  const endpoint = `/api/community/channels/${channelId}/messages`
  let olderFetches = 0
  let newerFetches = 0
  page.on("request", (request) => {
    if (request.method() !== "GET") return
    const url = new URL(request.url())
    if (url.pathname !== endpoint) return
    if (url.searchParams.has("cursor")) olderFetches += 1
    if (url.searchParams.has("since")) newerFetches += 1
  })

  await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)
  const scroller = page.getByTestId(tid.messageScroller)
  await expect(scroller.getByTestId(tid.message(latestId))).toBeVisible({ timeout: 30_000 })
  await waitForCommittedGeometry(scroller)

  // Scroll upward past MAX_MESSAGE_WINDOW_PAGES (8) until the newest page is evicted and Jump to present appears.
  const jumpButton = page.getByRole("button", { name: "Jump to present", exact: true })
  await scroller.hover()
  for (let step = 0; step < 30; step += 1) {
    if (await jumpButton.isVisible().catch(() => false)) break
    await scroller.evaluate((el) => {
      el.scrollTop = Math.max(0, el.scrollTop - el.clientHeight * 3)
      el.dispatchEvent(new Event("scroll"))
    })
    await page.waitForTimeout(250)
  }
  await expect(jumpButton).toBeVisible({ timeout: 20_000 })
  expect(olderFetches).toBeGreaterThanOrEqual(8)

  // Scroll directly back down to the physical bottom without clicking Jump to present.
  // Bidirectional edge + bottom-visible triggers must load newer pages all the way to latestId.
  for (let step = 0; step < 25; step += 1) {
    if (await scroller.getByTestId(tid.message(latestId)).isVisible().catch(() => false)) break
    await scroller.evaluate((el) => {
      el.scrollTop = el.scrollHeight
      el.dispatchEvent(new Event("scroll"))
    })
    await page.waitForTimeout(300)
  }
  await expect(scroller.getByTestId(tid.message(latestId))).toBeVisible({ timeout: 30_000 })
  await expect(jumpButton).toBeHidden({ timeout: 15_000 })
  expect(newerFetches).toBeGreaterThanOrEqual(1)
  await expect(page.getByText("Loading newer messages…", { exact: true })).toHaveCount(0)
})
