import { CURRENT_COMMUNITY_FIXTURE_HEADERS, confirmCommunityFixtureApiResponse } from "./_fixtures/business-contract"
import { COMMUNITY_CONTRACT_VERSION } from "@alook/shared"
import { test, expect } from "./_fixtures/case-fixture"
import { gotoAfterUserWsAuth } from "./_fixtures/actions"
import { tid } from "./_fixtures/testids"

import {
  proxyCommunityWebSockets,
} from "./_fixtures/community-ws-proxy"

import { readStateEventsSince, unreadBumpsSince } from "./_fixtures/multi-device-read-state"

test("forum cards use the ordinary parent cursor while child cursors stay independent", async ({ caseActors, caseResources }) => {
  test.setTimeout(180_000)

  const actors = await caseActors(["alice", "bob"])
  const { asUser } = actors
  const { seedChannel, seedJoinServer, seedServer } = actors.seed

  const stamp = Date.now()
  const serverId = await seedServer("alice", `Unified forum sync ${stamp}`)
  const forumId = await seedChannel("alice", serverId, `unified-forum-${stamp}`, "forum")
  await seedJoinServer("alice", "bob", serverId)

  const alice = await asUser("alice")
  const createEmptyPost = async (label: string) => {
    const response = await confirmCommunityFixtureApiResponse(alice.page.request.post(
      `/api/community/channels/${forumId}/messages`,
      { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS, data: { content: label, nonce: `e2e:${crypto.randomUUID()}:opener` } },
    ))
    expect(response.status()).toBe(201)
    return await response.json() as { threadId: string }
  }
  const first = await createEmptyPost(`Unified first ${stamp}`)
  const second = await createEmptyPost(`Unified second ${stamp}`)

  const deviceA = await asUser("bob")
  const deviceB = await asUser("bob")
  const proxyA = await proxyCommunityWebSockets(deviceA.context)
  const proxyB = await proxyCommunityWebSockets(deviceB.context)
  await gotoAfterUserWsAuth(deviceB.page, "/c/me")

  const threadsResponse = await confirmCommunityFixtureApiResponse(deviceA.page.request.get(
    `/api/community/channels/${forumId}/threads?order=createdAt&limit=50`, { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS },
  ))
  expect(threadsResponse.status()).toBe(200)
  const threads = await threadsResponse.json() as {
    threads: Array<{ id: string; parentMessageId: string | null }>
  }
  const firstOpener = threads.threads.find((thread) => thread.id === first.threadId)?.parentMessageId
  const secondOpener = threads.threads.find((thread) => thread.id === second.threadId)?.parentMessageId
  expect(firstOpener).toBeTruthy()
  expect(secondOpener).toBeTruthy()

  const accountSnapshot = async () => await (await confirmCommunityFixtureApiResponse(deviceA.page.request.get(
    "/api/community/users/me/read-state", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS },
  ))).json() as {
    revision: number
    readStates: Array<{ channelId: string; lastReadSeq: number }>
  }
  const forumResponses: Array<{ target: string; status: number }> = []
  const trackForumResponse = (response: {
    request: () => { method: () => string }
    url: () => string
    status: () => number
  }) => {
    const url = new URL(response.url())
    if (
      response.request().method() === "PUT"
      && url.pathname === `/api/community/channels/${forumId}/read`
    ) {
      const body = (response.request() as unknown as { postDataJSON: () => { lastReadMessageId: string } })
        .postDataJSON()
      forumResponses.push({ target: body.lastReadMessageId, status: response.status() })
    }
  }
  deviceA.page.on("response", trackForumResponse)

  const beforeVisible = await accountSnapshot()
  let releaseForumRead!: () => void
  const forumReadGate = new Promise<void>(resolve => { releaseForumRead = resolve })
  caseResources.own(releaseForumRead, async release => { release() })
  const forumReadPath = `/api/community/channels/${forumId}/read`
  const forumReadPattern = (url: URL) => url.pathname === forumReadPath
  await deviceA.page.route(forumReadPattern, async route => {
    if (route.request().method() === "PUT") await forumReadGate
    await route.continue()
  })
  const previousConnection = proxyA.connectionCount()
  const frameStarts = [proxyA.frames.length, proxyB.frames.length]
  await gotoAfterUserWsAuth(deviceA.page, `/c/channels/${serverId}/${forumId}`)
  await expect.poll(() => {
    const current = proxyA.connectionCount()
    return current > previousConnection && proxyA.connectionFrames.some(frame =>
      frame.connectionId === current && frame.direction === "server-to-client"
      && frame.type === "auth.ok" && frame.communityContract === COMMUNITY_CONTRACT_VERSION)
  }).toBe(true)
  releaseForumRead()
  await expect(deviceA.page.getByTestId(tid.forumThreadCard(first.threadId))).toBeVisible()
  await expect(deviceA.page.getByTestId(tid.forumThreadCard(second.threadId))).toBeVisible()
  await expect.poll(() => forumResponses.length, {
    timeout: 20_000,
  }).toBe(1)
  await deviceA.page.unroute(forumReadPattern)
  await deviceA.page.waitForTimeout(1_200) // duplicate forum-parent read exclusion window
  expect(forumResponses).toEqual([
    { target: secondOpener!, status: 200 },
  ])
  const afterVisible = await accountSnapshot()
  expect(afterVisible.revision).toBe(beforeVisible.revision + 1)
  expect(afterVisible.readStates.find((row) => row.channelId === forumId)?.lastReadSeq)
    .toBeGreaterThanOrEqual(2)
  expect(afterVisible.readStates.some((row) => row.channelId === first.threadId)).toBe(false)
  expect(afterVisible.readStates.some((row) => row.channelId === second.threadId)).toBe(false)
  for (const [proxy, start] of [[proxyA, frameStarts[0]], [proxyB, frameStarts[1]]] as const) {
    await expect.poll(() => readStateEventsSince(proxy.frames, start!).filter(
      (event) => event.revision === afterVisible.revision,
    ).length, { timeout: 20_000 }).toBe(1)
  }

  const beforeNavigationWrites = forumResponses.length
  await gotoAfterUserWsAuth(deviceA.page, `/c/channels/${serverId}/${first.threadId}`)
  await deviceA.page.waitForTimeout(1_200) // child-navigation parent-read exclusion window
  expect(forumResponses).toHaveLength(beforeNavigationWrites)
  expect((await accountSnapshot()).revision).toBe(afterVisible.revision)

  const directForumRead = await confirmCommunityFixtureApiResponse(deviceA.page.request.put(
    `/api/community/channels/${forumId}/read`,
    { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS, data: { lastReadMessageId: firstOpener } },
  ))
  expect(directForumRead.status()).toBe(200)
  expect(await directForumRead.json()).toMatchObject({ changed: false, revision: afterVisible.revision })

  await gotoAfterUserWsAuth(deviceA.page, `/c/channels/${serverId}/${forumId}`)
  const setDeviceAVisibility = async (state: "hidden" | "visible") => {
    await deviceA.page.evaluate((next) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: next })
      document.dispatchEvent(new Event("visibilitychange"))
    }, state)
    await expect.poll(() => deviceA.page.evaluate(() => document.visibilityState)).toBe(state)
  }
  await setDeviceAVisibility("hidden")
  await deviceB.page.getByRole("button", { name: "Inbox" }).click()
  const third = await createEmptyPost(`Unified third ${stamp}`)
  await expect(deviceB.page.getByTestId(tid.inboxUnreadChannel(forumId))).toBeVisible()
  await deviceA.page.waitForTimeout(1_200) // hidden-device forum-child read exclusion window
  expect(forumResponses).toHaveLength(1)
  expect((await accountSnapshot()).revision).toBe(afterVisible.revision)
  await setDeviceAVisibility("visible")
  await expect(deviceA.page.getByTestId(tid.forumThreadCard(third.threadId))).toBeVisible()
  await expect.poll(() => forumResponses.length, { timeout: 20_000 }).toBe(2)
  const afterThird = await accountSnapshot()
  expect(afterThird.revision).toBe(afterVisible.revision + 1)
  expect(afterThird.readStates.find((row) => row.channelId === forumId)?.lastReadSeq).toBe(3)
  await expect(deviceB.page.getByTestId(tid.inboxUnreadChannel(forumId))).toHaveCount(0)
  deviceA.page.off("response", trackForumResponse)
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


test("forum delete broadcasts replacement and removal to both active profiles", async ({ caseActors }) => {
  test.setTimeout(150_000)

  const actors = await caseActors(["alice", "bob"])
  const { asUser } = actors
  const { seedChannel, seedForumThread, seedJoinServer, seedServer } = actors.seed

  const stamp = Date.now()
  const serverId = await seedServer("alice", `Forum read sync ${stamp}`)
  const forumId = await seedChannel("alice", serverId, `forum-read-sync-${stamp}`, "forum")
  await seedJoinServer("alice", "bob", serverId)
  const priorChildId = await seedForumThread("alice", forumId, "Prior post", "prior body")
  const deletedChildId = await seedForumThread("bob", forumId, "Delete my post", "delete body")

  const deviceA = await asUser("bob")
  const deviceB = await asUser("bob")
  const proxyA = await proxyCommunityWebSockets(deviceA.context)
  const proxyB = await proxyCommunityWebSockets(deviceB.context)
  await gotoAfterUserWsAuth(deviceA.page, `/c/channels/${serverId}/${deletedChildId}`)
  await gotoAfterUserWsAuth(deviceB.page, `/c/channels/${serverId}/${forumId}`)
  await expect(deviceB.page.getByTestId(tid.forumThreadCard(deletedChildId))).toBeVisible()

  const threadsResponse = await confirmCommunityFixtureApiResponse(deviceB.page.request.get(
    `/api/community/channels/${forumId}/threads?order=createdAt&limit=50`, { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS },
  ))
  expect(threadsResponse.status()).toBe(200)
  const threads = (await threadsResponse.json()) as {
    threads: Array<{ id: string; parentMessageId: string | null }>
  }
  const priorOpenerId = threads.threads.find((thread) => thread.id === priorChildId)?.parentMessageId
  const deletedOpenerId = threads.threads.find((thread) => thread.id === deletedChildId)?.parentMessageId
  expect(priorOpenerId).toBeTruthy()
  expect(deletedOpenerId).toBeTruthy()

  const beforeDeleteSnapshot = await (await confirmCommunityFixtureApiResponse(deviceB.page.request.get(
    "/api/community/users/me/read-state", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS },
  ))).json() as { revision: number }

  const starts = [proxyA.frames.length, proxyB.frames.length]
  const deleteStatus = await deviceA.page.evaluate(async ({ value: messageId, businessHeaders }) => {
    const response = await fetch(`/api/community/messages/${messageId}`, { headers: businessHeaders, method: "DELETE" }).then(response => { if (response.ok && response.headers.get("X-Alook-Community-Contract") !== businessHeaders["X-Alook-Community-Contract"]) throw new Error("Fixture browser response did not confirm current business version"); return response })
    return response.status
  }, { value: deletedOpenerId!, businessHeaders: CURRENT_COMMUNITY_FIXTURE_HEADERS })
  expect(deleteStatus).toBe(204)

  for (const [proxy, start] of [[proxyA, starts[0]], [proxyB, starts[1]]] as const) {
    await expect.poll(() => readStateEventsSince(proxy.frames, start!)
      .filter((event) => event.revision > beforeDeleteSnapshot.revision).length, {
      timeout: 20_000,
    }).toBeGreaterThan(0)
  }
  const eventsByProfile = [
    readStateEventsSince(proxyA.frames, starts[0]!)
      .filter((event) => event.revision > beforeDeleteSnapshot.revision),
    readStateEventsSince(proxyB.frames, starts[1]!)
      .filter((event) => event.revision > beforeDeleteSnapshot.revision),
  ]
  expect(eventsByProfile.flat().every((event) => !("readStates" in event))).toBe(true)
  const profileBRevisions = new Set(eventsByProfile[1].map((event) => event.revision))
  expect(eventsByProfile[0].some((event) => profileBRevisions.has(event.revision))).toBe(true)
  const deletedSnapshot = await (await confirmCommunityFixtureApiResponse(deviceB.page.request.get(
    "/api/community/users/me/read-state", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS },
  ))).json() as {
    revision: number
    readStates: Array<{ channelId: string; lastReadMessageId: string | null }>
  }
  expect(deletedSnapshot.revision).toBeGreaterThan(beforeDeleteSnapshot.revision)
  await expect.poll(() => [proxyA, proxyB].every((proxy, index) =>
    readStateEventsSince(proxy.frames, starts[index]!)
      .some((event) => event.revision === deletedSnapshot.revision)), {
    timeout: 20_000,
  }).toBe(true)
  expect(deletedSnapshot.readStates.some((state) => state.channelId === deletedChildId)).toBe(false)
  expect(deletedSnapshot.readStates.find((state) => state.channelId === forumId)?.lastReadMessageId)
    .toBe(priorOpenerId)
  await expect(deviceB.page.getByTestId(tid.forumThreadCard(deletedChildId))).toHaveCount(0)
})
