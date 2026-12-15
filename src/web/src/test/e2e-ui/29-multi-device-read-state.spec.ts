import { CURRENT_COMMUNITY_FIXTURE_HEADERS, confirmCommunityFixtureApiResponse } from "./_fixtures/business-contract"
import type { Route } from "@playwright/test"
import { test, expect } from "./_fixtures/case-fixture"
import { gotoAfterUserWsAuth } from "./_fixtures/actions"
import { tid } from "./_fixtures/testids"

import {
  communityFrameEvents,
  proxyCommunityWebSockets,
} from "./_fixtures/community-ws-proxy"

import { inboxChangedEventsSince, readStateEventsSince, unreadBumpsSince } from "./_fixtures/multi-device-read-state"

test("one human account converges read state across two browser profiles", async ({ caseActors, caseResources }) => {
  test.setTimeout(180_000)

  const actors = await caseActors(["alice", "bob"])
  const { asUser, userId } = actors
  const { seedChannel, seedDm, seedDmMessage, seedJoinServer, seedMessage, seedServer } = actors.seed

  const stamp = Date.now()
  const serverId = await seedServer("alice", `Multi-device ${stamp}`)
  const channelName = `read-sync-${stamp}`
  const channelId = await seedChannel("alice", serverId, channelName)
  const siblingId = await seedChannel("alice", serverId, `sync-sibling-${stamp}`)
  await seedJoinServer("alice", "bob", serverId)
  await seedMessage("alice", channelId, `channel unread ${stamp}`)
  const dmId = await seedDm("alice", userId("bob"))
  await seedDmMessage("alice", dmId, `dm unread ${stamp}`)

  const deviceA = await asUser("bob")
  const deviceB = await asUser("bob")
  const proxyA = await proxyCommunityWebSockets(deviceA.context)
  const proxyB = await proxyCommunityWebSockets(deviceB.context)
  await gotoAfterUserWsAuth(deviceA.page, "/c/me")
  await gotoAfterUserWsAuth(deviceB.page, `/c/channels/${serverId}/${siblingId}`)

  await deviceB.page.getByRole("button", { name: "Inbox" }).click()
  await expect(deviceB.page.getByTestId(tid.inboxUnreadDm(dmId))).toBeVisible({ timeout: 20_000 })
  await expect(deviceB.page.getByTestId(tid.inboxUnreadChannel(channelId))).toBeVisible({ timeout: 20_000 })

  const expectJourneyUnreadsCleared = async () => {
    await expect(deviceB.page.getByTestId(tid.inboxUnreadChannel(channelId))).toHaveCount(0)
    await expect(deviceB.page.getByTestId(tid.inboxUnreadDm(dmId))).toHaveCount(0)
  }

  const accountSnapshot = async () => await (await confirmCommunityFixtureApiResponse(deviceB.page.request.get(
    "/api/community/users/me/read-state", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS },
  ))).json() as {
    revision: number
    readStates: Array<{ channelId: string; lastReadSeq: number }>
  }
  const channelResponses: number[] = []
  const trackChannelResponse = (response: {
    request: () => { method: () => string }
    url: () => string
    status: () => number
  }) => {
    if (
      response.request().method() === "PUT"
      && new URL(response.url()).pathname === `/api/community/channels/${channelId}/read`
    ) channelResponses.push(response.status())
  }
  const beforeChannelRead = await accountSnapshot()
  deviceA.page.on("response", trackChannelResponse)

  const channelRead = deviceA.page.waitForResponse((response) =>
    response.request().method() === "PUT"
    && new URL(response.url()).pathname === `/api/community/channels/${channelId}/read`,
  )
  const channelRepair = deviceB.page.waitForResponse((response) =>
    response.request().method() === "GET"
    && new URL(response.url()).pathname === "/api/community/users/me/read-state",
  )
  const channelFrameStart = proxyB.frames.length
  await gotoAfterUserWsAuth(deviceA.page, `/c/channels/${serverId}/${channelId}`)
  expect((await channelRead).status()).toBe(200)
  await expect.poll(() => readStateEventsSince(proxyB.frames, channelFrameStart).length,
    { timeout: 20_000 }).toBeGreaterThan(0)
  expect((await channelRepair).status()).toBe(200)
  await expect(deviceB.page.getByTestId(tid.inboxUnreadChannel(channelId))).toHaveCount(0)
  await expect(deviceB.page.getByTestId(tid.inboxUnreadDm(dmId))).toBeVisible()
  await deviceA.page.waitForTimeout(1_200) // duplicate channel-read repair exclusion window
  expect(channelResponses).toEqual([200])
  const afterChannelRead = await accountSnapshot()
  expect(afterChannelRead.revision).toBe(beforeChannelRead.revision + 1)
  expect(afterChannelRead.readStates.find((row) => row.channelId === channelId)?.lastReadSeq)
    .toBeGreaterThan(0)
  deviceA.page.off("response", trackChannelResponse)

  const dmResponses: number[] = []
  const trackDmResponse = (response: {
    request: () => { method: () => string }
    url: () => string
    status: () => number
  }) => {
    if (
      response.request().method() === "PUT"
      && new URL(response.url()).pathname === `/api/community/channels/${dmId}/read`
    ) dmResponses.push(response.status())
  }
  const beforeDmRead = await accountSnapshot()
  deviceA.page.on("response", trackDmResponse)

  const dmRead = deviceA.page.waitForResponse((response) =>
    response.request().method() === "PUT"
    && new URL(response.url()).pathname === `/api/community/channels/${dmId}/read`,
  )
  const dmRepair = deviceB.page.waitForResponse((response) =>
    response.request().method() === "GET"
    && new URL(response.url()).pathname === "/api/community/users/me/read-state",
  )
  const dmFrameStart = proxyB.frames.length
  await gotoAfterUserWsAuth(deviceA.page, `/c/me/${dmId}`)
  expect((await dmRead).status()).toBe(200)
  await expect.poll(() => readStateEventsSince(proxyB.frames, dmFrameStart).length,
    { timeout: 20_000 }).toBeGreaterThan(0)
  expect((await dmRepair).status()).toBe(200)
  await expectJourneyUnreadsCleared()
  await deviceA.page.waitForTimeout(1_200) // duplicate DM-read repair exclusion window
  expect(dmResponses).toEqual([200])
  const afterDmRead = await accountSnapshot()
  expect(afterDmRead.revision).toBe(beforeDmRead.revision + 1)
  expect(afterDmRead.readStates.find((row) => row.channelId === dmId)?.lastReadSeq)
    .toBeGreaterThan(0)
  deviceA.page.off("response", trackDmResponse)

  const orderedReadFrames = proxyB.frames.filter((frame) =>
    communityFrameEvents(frame).some((event) => event.type === "community:read_state.advanced"))
  const firstReadFrame = orderedReadFrames[0]
  expect(firstReadFrame).toBeTruthy()
  proxyB.replay(firstReadFrame!)
  await expectJourneyUnreadsCleared()

  await gotoAfterUserWsAuth(deviceA.page, "/c/me/friends")
  await seedMessage("alice", channelId, `offline channel ${stamp}`)
  await seedDmMessage("alice", dmId, `offline dm ${stamp}`)
  await expect(deviceB.page.getByTestId(tid.inboxUnreadChannel(channelId))).toBeVisible({ timeout: 20_000 })
  await expect(deviceB.page.getByTestId(tid.inboxUnreadDm(dmId))).toBeVisible({ timeout: 20_000 })

  await deviceB.context.setOffline(true)
  await proxyB.disconnect()
  const offlineChannelRead = deviceA.page.waitForResponse((response) =>
    response.request().method() === "PUT"
    && new URL(response.url()).pathname === `/api/community/channels/${channelId}/read`,
  )
  await gotoAfterUserWsAuth(deviceA.page, `/c/channels/${serverId}/${channelId}`)
  expect((await offlineChannelRead).status()).toBe(200)
  const offlineDmRead = deviceA.page.waitForResponse((response) =>
    response.request().method() === "PUT"
    && new URL(response.url()).pathname === `/api/community/channels/${dmId}/read`,
  )
  await gotoAfterUserWsAuth(deviceA.page, `/c/me/${dmId}`)
  expect((await offlineDmRead).status()).toBe(200)
  const snapshotResponse = deviceB.page.waitForResponse((response) =>
    response.request().method() === "GET"
    && new URL(response.url()).pathname === "/api/community/users/me/read-state",
  )
  await deviceB.context.setOffline(false)
  expect((await snapshotResponse).status()).toBe(200)
  await expect(deviceB.page.getByTestId(tid.inboxUnreadChannel(channelId))).toHaveCount(0)
  await expect(deviceB.page.getByTestId(tid.inboxUnreadDm(dmId))).toHaveCount(0)

  await gotoAfterUserWsAuth(deviceA.page, "/c/me/friends")
  await gotoAfterUserWsAuth(deviceB.page, "/c/me/friends")
  await seedMessage("alice", channelId, `read-all channel ${stamp}`)
  await seedDmMessage("alice", dmId, `read-all dm ${stamp}`)
  await deviceA.page.getByRole("button", { name: "Inbox" }).click()
  await deviceB.page.getByRole("button", { name: "Inbox" }).click()
  await expect(deviceA.page.getByRole("button", { name: "Mark all read" })).toBeEnabled()
  await expect(deviceB.page.getByRole("button", { name: "Mark all read" })).toBeEnabled()
  const readAllFrameStarts = [proxyA.frames.length, proxyB.frames.length]

  // Keep the first profile's read-all response from clearing the second
  // profile's button before Playwright can dispatch both concurrent clicks.
  // The mutation launches all three domains in parallel, so release only once
  // both profiles have put every request on the wire.
  const readAllPattern = "**/api/community/users/me/inbox/**/read-all"
  let interceptedReadAllRequests = 0
  let releaseReadAllRequests!: () => void
  const readAllRequestGate = new Promise<void>((resolve) => {
    releaseReadAllRequests = resolve
  })
  caseResources.own(releaseReadAllRequests, async (captured) => { captured() })
  const holdReadAllRequests = async (route: Route) => {
    if (route.request().method() !== "POST") {
      await route.continue()
      return
    }
    interceptedReadAllRequests += 1
    await readAllRequestGate
    await route.continue()
  }
  await Promise.all([
    deviceA.page.route(readAllPattern, holdReadAllRequests),
    deviceB.page.route(readAllPattern, holdReadAllRequests),
  ])

  const readAllResponses = [deviceA.page, deviceB.page].flatMap((page) => [
    page.waitForResponse((response) => response.request().method() === "POST"
      && new URL(response.url()).pathname === "/api/community/users/me/inbox/unreads/read-all"),
    page.waitForResponse((response) => response.request().method() === "POST"
      && new URL(response.url()).pathname === "/api/community/users/me/inbox/dms/read-all"),
  ])
  const markAllClicks = Promise.all([
    deviceA.page.getByRole("button", { name: "Mark all read" }).click(),
    deviceB.page.getByRole("button", { name: "Mark all read" }).click(),
  ])
  await expect.poll(() => interceptedReadAllRequests, { timeout: 20_000 }).toBe(6)
  releaseReadAllRequests()
  await markAllClicks
  const completedReadAllResponses = await Promise.all(readAllResponses)
  await Promise.all([
    deviceA.page.unroute(readAllPattern, holdReadAllRequests),
    deviceB.page.unroute(readAllPattern, holdReadAllRequests),
  ])
  expect(completedReadAllResponses.every((response) => response.status() === 200)).toBe(true)
  const readAllResults = await Promise.all(completedReadAllResponses.map(async (response) => ({
    path: new URL(response.url()).pathname,
    ...await response.json() as { changed: boolean; revision: number },
  })))
  const changedReadAllResults = readAllResults.filter((result) => result.changed)
  // Channel and DM read-all are deliberately separate routes. Each domain has
  // one winner across the two concurrent profiles; requiring one winner total
  // made the assertion depend on request scheduling rather than idempotency.
  for (const path of [
    "/api/community/users/me/inbox/unreads/read-all",
    "/api/community/users/me/inbox/dms/read-all",
  ]) {
    expect(changedReadAllResults.filter((result) => result.path === path)).toHaveLength(1)
  }
  const changedRevisions = changedReadAllResults.map((result) => result.revision).sort((a, b) => a - b)
  expect(new Set(changedRevisions).size).toBe(2)
  await expect(deviceA.page.getByText("Caught up", { exact: true })).toBeVisible({ timeout: 20_000 })
  await expect(deviceB.page.getByText("Caught up", { exact: true })).toBeVisible({ timeout: 20_000 })

  const readAllEvents = (frames: typeof proxyA.frames, start: number) =>
    inboxChangedEventsSince(frames, start).filter((event) => event.reason === "read_all")
  await expect.poll(() => readAllEvents(proxyA.frames, readAllFrameStarts[0]!).length, {
    timeout: 20_000,
  }).toBe(changedReadAllResults.length)
  await expect.poll(() => readAllEvents(proxyB.frames, readAllFrameStarts[1]!).length, {
    timeout: 20_000,
  }).toBe(changedReadAllResults.length)
  for (const events of [
    readAllEvents(proxyA.frames, readAllFrameStarts[0]!),
    readAllEvents(proxyB.frames, readAllFrameStarts[1]!),
  ]) {
    expect(events.map((event) => event.revision).sort((a, b) => a - b)).toEqual(changedRevisions)
    expect(events.every((event) => event.inboxChanged && !("readStates" in event))).toBe(true)
  }

  const snapshot = await (await confirmCommunityFixtureApiResponse(deviceB.page.request.get(
    "/api/community/users/me/read-state", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS },
  ))).json() as {
    revision: number
    readStates: Array<{ channelId: string; lastReadSeq: number }>
  }
  const scoped = snapshot.readStates.filter((row) => row.channelId === channelId || row.channelId === dmId)
  expect(snapshot.revision).toBeGreaterThanOrEqual(5)
  expect(scoped).toHaveLength(2)
  expect(new Set(scoped.map((row) => row.channelId)).size).toBe(2)
  expect(scoped.every((row) => row.lastReadSeq > 0)).toBe(true)
})

test("hidden eager channel and DM mounts defer cross-device reads until visible", async ({ caseActors }) => {
  test.setTimeout(180_000)

  const actors = await caseActors(["alice", "bob"])
  const { asUser, userId } = actors
  const { seedChannel, seedDm, seedDmMessage, seedJoinServer, seedMessage, seedServer } = actors.seed

  const stamp = Date.now()
  const serverId = await seedServer("alice", `Hidden eager sync ${stamp}`)
  const channelId = await seedChannel("alice", serverId, `hidden-eager-${stamp}`)
  await seedJoinServer("alice", "bob", serverId)
  const channelBody = `hidden eager channel ${stamp}`
  const channelMessageId = await seedMessage("alice", channelId, channelBody)
  const dmId = await seedDm("alice", userId("bob"))
  const dmBody = `hidden eager dm ${stamp}`
  const dmMessageId = await seedDmMessage("alice", dmId, dmBody)

  const deviceA = await asUser("bob")
  const deviceB = await asUser("bob")
  const expectHiddenTarget = async (messageId: string, body: string, targetId: string) => {
    const row = deviceA.page.getByTestId(tid.message(messageId))
    const root = row.locator(`xpath=ancestor::*[@data-testid="${tid.messageScroller}"][1]`)
    const content = root.locator("[data-message-list-content]")
    const skeleton = root.locator("xpath=..").locator("[data-message-positioning-skeleton]")
    await expect(row).toHaveCount(1)
    await expect(row.getByText(body, { exact: true })).toHaveCount(1)
    await expect(root).toBeVisible()
    await expect(content).toHaveAttribute("data-initial-position-phase", "revealed")
    await expect(content).toHaveAttribute("data-read-position-ready", "false")
    await expect(content).toHaveAttribute("aria-hidden", "false")
    await expect(skeleton).toHaveCount(0)
    expect(await row.evaluate((node, scrollerId) => {
      const root = node.closest<HTMLElement>(`[data-testid="${scrollerId}"]`)!
      const content = root.querySelector("[data-message-list-content]")!
      const rects = [root, content, node].map(element => element.getBoundingClientRect())
      return { positiveLayout: rects.every(rect => rect.width > 0 && rect.height > 0), targetId: root.closest<HTMLElement>('[data-slot="community-conversation-surface"]')?.dataset.channelId }
    }, tid.messageScroller)).toEqual({ positiveLayout: true, targetId })
    return { row, root, content, skeleton }
  }
  const expectRestoredTarget = async (held: Awaited<ReturnType<typeof expectHiddenTarget>>) => {
    await expect(held.row).toBeVisible()
    await expect(held.content).toHaveAttribute("data-initial-position-phase", "revealed")
    await expect(held.content).toHaveAttribute("data-read-position-ready", "true")
    await expect(held.skeleton).toHaveCount(0)
    expect(await held.row.evaluate((node, scrollerId) => {
      const root = node.closest<HTMLElement>(`[data-testid="${scrollerId}"]`)!
      const viewport = root.getBoundingClientRect()
      const rect = node.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0 && rect.top >= viewport.top && rect.bottom <= viewport.bottom
    }, tid.messageScroller)).toBe(true)
  }
  await gotoAfterUserWsAuth(deviceA.page, "/c/me")
  await gotoAfterUserWsAuth(deviceB.page, "/c/me")
  await deviceA.page.evaluate(() => {
    let qaVisibility: DocumentVisibilityState = "visible"
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => qaVisibility,
    })
    Object.defineProperty(window, "__alookQaSetVisibility", {
      configurable: true,
      value: (next: DocumentVisibilityState) => {
        qaVisibility = next
        document.dispatchEvent(new Event("visibilitychange"))
      },
    })
  })
  const setDeviceAVisibility = async (state: "hidden" | "visible") => {
    await deviceA.page.evaluate((nextState) => {
      const setter = (window as Window & {
        __alookQaSetVisibility?: (state: DocumentVisibilityState) => void
      }).__alookQaSetVisibility
      if (!setter) throw new Error("QA visibility setter missing")
      setter(nextState)
    }, state)
    await expect.poll(() => deviceA.page.evaluate(() => document.visibilityState))
      .toBe(state)
  }
  const accountSnapshot = async () => await (await confirmCommunityFixtureApiResponse(deviceB.page.request.get(
    "/api/community/users/me/read-state", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS },
  ))).json() as {
    revision: number
    readStates: Array<{ channelId: string; lastReadSeq: number }>
  }
  const scopedSeq = (
    snapshot: Awaited<ReturnType<typeof accountSnapshot>>,
    targetChannelId: string,
  ) => snapshot.readStates.find((row) => row.channelId === targetChannelId)?.lastReadSeq ?? 0

  await deviceB.page.getByRole("button", { name: "Inbox" }).click()
  await expect(deviceB.page.getByTestId(tid.inboxUnreadChannel(channelId))).toBeVisible()
  await expect(deviceB.page.getByTestId(tid.inboxUnreadDm(dmId))).toBeVisible()

  const beforeChannel = await accountSnapshot()
  const channelReadResponses: number[] = []
  const trackChannelReads = (response: { request: () => { method: () => string }; url: () => string; status: () => number }) => {
    if (
      response.request().method() === "PUT"
      && new URL(response.url()).pathname === `/api/community/channels/${channelId}/read`
    ) channelReadResponses.push(response.status())
  }
  deviceA.page.on("response", trackChannelReads)
  await setDeviceAVisibility("hidden")
  await deviceA.page.getByTestId(tid.serverIcon(serverId)).click()
  await expect(deviceA.page.getByTestId(tid.channelRow(channelId))).toBeVisible()
  await deviceA.page.getByTestId(tid.channelRow(channelId)).evaluate((element) => {
    ;(element as HTMLElement).click()
  })
  await expect.poll(() => new URL(deviceA.page.url()).pathname, { timeout: 20_000 })
    .toBe(`/c/channels/${serverId}/${channelId}`)
  await expect.poll(() => deviceA.page.evaluate(() => document.visibilityState)).toBe("hidden")
  const hiddenChannelTarget = await expectHiddenTarget(channelMessageId, channelBody, channelId)
  await deviceA.page.waitForTimeout(1_000) // hidden-tab channel-read exclusion window
  expect(channelReadResponses).toEqual([])
  const hiddenChannel = await accountSnapshot()
  expect(hiddenChannel.revision).toBe(beforeChannel.revision)
  expect(scopedSeq(hiddenChannel, channelId)).toBe(scopedSeq(beforeChannel, channelId))
  await expect(deviceB.page.getByTestId(tid.inboxUnreadChannel(channelId))).toBeVisible()

  const visibleChannelRead = deviceA.page.waitForResponse((response) =>
    response.request().method() === "PUT"
    && new URL(response.url()).pathname === `/api/community/channels/${channelId}/read`,
  )
  await setDeviceAVisibility("visible")
  await expectRestoredTarget(hiddenChannelTarget)
  expect((await visibleChannelRead).status()).toBe(200)
  await expect(deviceB.page.getByTestId(tid.inboxUnreadChannel(channelId))).toHaveCount(0)
  deviceA.page.off("response", trackChannelReads)

  await deviceA.page.getByTestId(tid.homeButton).click()
  await expect.poll(() => new URL(deviceA.page.url()).pathname).toMatch(/^\/c\/me(?:\/|$)/)
  await expect(deviceA.page.getByTestId(tid.dmRow(dmId))).toBeVisible()
  const beforeDm = await accountSnapshot()
  const dmReadResponses: number[] = []
  const trackDmReads = (response: { request: () => { method: () => string }; url: () => string; status: () => number }) => {
    if (
      response.request().method() === "PUT"
      && new URL(response.url()).pathname === `/api/community/channels/${dmId}/read`
    ) dmReadResponses.push(response.status())
  }
  deviceA.page.on("response", trackDmReads)
  await setDeviceAVisibility("hidden")
  await deviceA.page.getByTestId(tid.dmRow(dmId)).click()
  await expect.poll(() => new URL(deviceA.page.url()).pathname, { timeout: 20_000 })
    .toBe(`/c/me/${dmId}`)
  await expect.poll(() => deviceA.page.evaluate(() => document.visibilityState)).toBe("hidden")
  const hiddenDmTarget = await expectHiddenTarget(dmMessageId, dmBody, dmId)
  await deviceA.page.waitForTimeout(1_000) // hidden-tab DM-read exclusion window
  expect(dmReadResponses).toEqual([])
  const hiddenDm = await accountSnapshot()
  expect(hiddenDm.revision).toBe(beforeDm.revision)
  expect(scopedSeq(hiddenDm, dmId)).toBe(scopedSeq(beforeDm, dmId))
  await expect(deviceB.page.getByTestId(tid.inboxUnreadDm(dmId))).toBeVisible()

  const visibleDmRead = deviceA.page.waitForResponse((response) =>
    response.request().method() === "PUT"
    && new URL(response.url()).pathname === `/api/community/channels/${dmId}/read`,
  )
  await setDeviceAVisibility("visible")
  await expectRestoredTarget(hiddenDmTarget)
  expect((await visibleDmRead).status()).toBe(200)
  await expect(deviceB.page.getByTestId(tid.inboxUnreadDm(dmId))).toHaveCount(0)
  deviceA.page.off("response", trackDmReads)
})

test("a visible live tail clears both devices while an unseen tail stays unread", async ({ caseActors }) => {
  test.setTimeout(180_000)

  const actors = await caseActors(["alice", "bob"])
  const { asUser } = actors
  const { seedChannel, seedJoinServer, seedMessage, seedServer } = actors.seed

  const stamp = Date.now()
  const serverId = await seedServer("alice", `Visible read sync ${stamp}`)
  const channelId = await seedChannel("alice", serverId, `visible-sync-${stamp}`)
  const siblingId = await seedChannel("alice", serverId, `visible-sibling-${stamp}`)
  await seedJoinServer("alice", "bob", serverId)
  for (let index = 0; index < 28; index += 1) {
    await seedMessage("alice", channelId, `visible baseline ${index} ${stamp}`)
  }

  const deviceA = await asUser("bob")
  const deviceB = await asUser("bob")
  const proxyA = await proxyCommunityWebSockets(deviceA.context)
  const proxyB = await proxyCommunityWebSockets(deviceB.context)
  await gotoAfterUserWsAuth(deviceA.page, `/c/channels/${serverId}/${channelId}?seq=1`)
  await gotoAfterUserWsAuth(deviceB.page, `/c/channels/${serverId}/${siblingId}`)
  await deviceB.page.getByRole("button", { name: "Inbox" }).click()
  await expect(deviceB.page.getByTestId(tid.inboxUnreadChannel(channelId))).toBeVisible()

  const scroller = deviceA.page.getByTestId(tid.messageScroller)
  await expect(deviceA.page.getByTestId(tid.scrollToPresent)).toBeVisible()
  const baselineRead = deviceA.page.waitForResponse((response) =>
    response.request().method() === "PUT"
    && new URL(response.url()).pathname === `/api/community/channels/${channelId}/read`,
  )
  await deviceA.page.getByTestId(tid.scrollToPresent).click()
  await expect(deviceA.page.getByTestId(tid.scrollToPresent)).toHaveCount(0)
  expect((await baselineRead).status()).toBe(200)
  await expect(deviceB.page.getByTestId(tid.inboxUnreadChannel(channelId))).toHaveCount(0)

  const visibleStarts = [proxyA.frames.length, proxyB.frames.length]
  const visibleRead = deviceA.page.waitForResponse((response) =>
    response.request().method() === "PUT"
    && new URL(response.url()).pathname === `/api/community/channels/${channelId}/read`,
  )
  const visibleBody = `visible live tail ${stamp}`
  await seedMessage("alice", channelId, visibleBody)
  await expect(deviceA.page.getByText(visibleBody, { exact: true })).toBeVisible()
  for (const [proxy, start] of [[proxyA, visibleStarts[0]], [proxyB, visibleStarts[1]]] as const) {
    await expect.poll(() => unreadBumpsSince(proxy.frames, start!, channelId).length, {
      timeout: 20_000,
    }).toBeGreaterThan(0)
  }
  expect((await visibleRead).status()).toBe(200)
  await expect.poll(() => readStateEventsSince(proxyB.frames, visibleStarts[1]!).length, {
    timeout: 20_000,
  }).toBeGreaterThan(0)
  await expect(deviceB.page.getByTestId(tid.inboxUnreadChannel(channelId))).toHaveCount(0)

  const setDeviceAVisibility = async (state: "hidden" | "visible") => {
    await deviceA.page.evaluate((nextState) => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => nextState,
      })
      document.dispatchEvent(new Event("visibilitychange"))
    }, state)
    await expect.poll(() => deviceA.page.evaluate(() => document.visibilityState))
      .toBe(state)
  }
  const beforeHidden = await (await confirmCommunityFixtureApiResponse(deviceA.page.request.get(
    "/api/community/users/me/read-state", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS },
  ))).json() as {
    revision: number
    readStates: Array<{ channelId: string; lastReadSeq: number }>
  }
  const beforeHiddenSeq = beforeHidden.readStates
    .find((row) => row.channelId === channelId)?.lastReadSeq
  expect(beforeHiddenSeq).toBeGreaterThan(0)

  const hiddenReadResponses: number[] = []
  const trackHiddenReads = (response: { request: () => { method: () => string }; url: () => string; status: () => number }) => {
    if (
      response.request().method() === "PUT"
      && new URL(response.url()).pathname === `/api/community/channels/${channelId}/read`
    ) hiddenReadResponses.push(response.status())
  }
  deviceA.page.on("response", trackHiddenReads)
  await setDeviceAVisibility("hidden")
  const hiddenStarts = [proxyA.frames.length, proxyB.frames.length]
  const hiddenBody = `hidden live tail ${stamp}`
  await seedMessage("alice", channelId, hiddenBody)
  await expect(deviceA.page.getByText(hiddenBody, { exact: true })).toBeVisible()
  for (const [proxy, start] of [[proxyA, hiddenStarts[0]], [proxyB, hiddenStarts[1]]] as const) {
    await expect.poll(() => unreadBumpsSince(proxy.frames, start!, channelId).length, {
      timeout: 20_000,
    }).toBeGreaterThan(0)
  }
  await expect(deviceB.page.getByTestId(tid.inboxUnreadChannel(channelId))).toBeVisible()
  await deviceA.page.waitForTimeout(1_000) // hidden active-profile read exclusion window
  expect(hiddenReadResponses).toEqual([])
  const afterHidden = await (await confirmCommunityFixtureApiResponse(deviceA.page.request.get(
    "/api/community/users/me/read-state", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS },
  ))).json() as {
    revision: number
    readStates: Array<{ channelId: string; lastReadSeq: number }>
  }
  expect(afterHidden.revision).toBe(beforeHidden.revision)
  expect(afterHidden.readStates.find((row) => row.channelId === channelId)?.lastReadSeq)
    .toBe(beforeHiddenSeq)

  const foregroundRead = deviceA.page.waitForResponse((response) =>
    response.request().method() === "PUT"
    && new URL(response.url()).pathname === `/api/community/channels/${channelId}/read`,
  )
  await setDeviceAVisibility("visible")
  expect((await foregroundRead).status()).toBe(200)
  await expect(deviceB.page.getByTestId(tid.inboxUnreadChannel(channelId))).toHaveCount(0)
  deviceA.page.off("response", trackHiddenReads)

  const beforeUnseen = await (await confirmCommunityFixtureApiResponse(deviceA.page.request.get(
    "/api/community/users/me/read-state", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS },
  ))).json() as {
    revision: number
    readStates: Array<{ channelId: string; lastReadSeq: number }>
  }
  const beforeUnseenSeq = beforeUnseen.readStates.find((row) => row.channelId === channelId)?.lastReadSeq
  expect(beforeUnseenSeq).toBeGreaterThan(0)

  await scroller.evaluate((element) => {
    element.scrollTop = 0
    element.dispatchEvent(new Event("scroll"))
  })
  await expect(deviceA.page.getByTestId(tid.scrollToPresent)).toBeVisible()
  const unseenReadResponses: number[] = []
  const trackUnseenReads = (response: { request: () => { method: () => string }; url: () => string; status: () => number }) => {
    if (
      response.request().method() === "PUT"
      && new URL(response.url()).pathname === `/api/community/channels/${channelId}/read`
    ) unseenReadResponses.push(response.status())
  }
  deviceA.page.on("response", trackUnseenReads)
  const unseenStarts = [proxyA.frames.length, proxyB.frames.length]
  const unseenBody = `unseen live tail ${stamp}`
  await seedMessage("alice", channelId, unseenBody)
  for (const [proxy, start] of [[proxyA, unseenStarts[0]], [proxyB, unseenStarts[1]]] as const) {
    await expect.poll(() => unreadBumpsSince(proxy.frames, start!, channelId).length, {
      timeout: 20_000,
    }).toBeGreaterThan(0)
  }
  await expect(deviceB.page.getByTestId(tid.inboxUnreadChannel(channelId))).toBeVisible()
  await deviceA.page.waitForTimeout(1_000) // unseen-tail read exclusion window
  expect(unseenReadResponses).toEqual([])
  const afterUnseen = await (await confirmCommunityFixtureApiResponse(deviceA.page.request.get(
    "/api/community/users/me/read-state", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS },
  ))).json() as {
    revision: number
    readStates: Array<{ channelId: string; lastReadSeq: number }>
  }
  expect(afterUnseen.revision).toBe(beforeUnseen.revision)
  expect(afterUnseen.readStates.find((row) => row.channelId === channelId)?.lastReadSeq)
    .toBe(beforeUnseenSeq)

  const catchUpRead = deviceA.page.waitForResponse((response) =>
    response.request().method() === "PUT"
    && new URL(response.url()).pathname === `/api/community/channels/${channelId}/read`,
  )
  await deviceA.page.getByTestId(tid.scrollToPresent).click()
  expect((await catchUpRead).status()).toBe(200)
  await expect(deviceB.page.getByTestId(tid.inboxUnreadChannel(channelId))).toHaveCount(0)
  deviceA.page.off("response", trackUnseenReads)
})
