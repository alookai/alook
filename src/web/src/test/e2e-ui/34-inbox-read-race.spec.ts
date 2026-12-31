import { CURRENT_COMMUNITY_FIXTURE_HEADERS, confirmCommunityFixtureApiResponse, currentCommunityFixtureError } from "./_fixtures/business-contract"
import { expect, test } from "./_fixtures/case-fixture"
import { gotoAfterUserWsAuth } from "./_fixtures/actions"
import { focusInboxDeckCard } from "./_fixtures/inbox-divider"
import { tid } from "./_fixtures/testids"
import {
  communityFrameEvents,
  isCommunityBatchFrame,
  proxyCommunityWebSockets,
} from "./_fixtures/community-ws-proxy"

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

async function installReadObserverGate(
  page: Parameters<typeof gotoAfterUserWsAuth>[0],
) {
  await page.addInitScript(() => {
    const NativeIntersectionObserver = window.IntersectionObserver
    const queued: Array<() => void> = []
    let blocked = false
    class GatedIntersectionObserver implements IntersectionObserver {
      readonly root: Element | Document | null
      readonly rootMargin: string
      readonly scrollMargin: string
      readonly thresholds: readonly number[]
      private readonly observer: IntersectionObserver

      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        this.observer = new NativeIntersectionObserver((entries) => {
          const deliver = () => callback(entries, this)
          if (blocked && entries.some((entry) => (
            (entry.target as HTMLElement).hasAttribute("data-msg-id")
          ))) {
            queued.push(deliver)
            return
          }
          deliver()
        }, options)
        this.root = this.observer.root
        this.rootMargin = this.observer.rootMargin
        this.scrollMargin = this.observer.scrollMargin
        this.thresholds = this.observer.thresholds
      }

      disconnect() { this.observer.disconnect() }
      observe(target: Element) { this.observer.observe(target) }
      takeRecords() { return this.observer.takeRecords() }
      unobserve(target: Element) { this.observer.unobserve(target) }
    }
    window.IntersectionObserver = GatedIntersectionObserver
    ;(window as unknown as Record<string, unknown>).__inboxReadObserverGate = {
      block: () => { blocked = true },
      pending: () => queued.length,
      release: () => {
        blocked = false
        for (const deliver of queued.splice(0)) deliver()
      },
    }
  })
  const invoke = async (method: "block" | "pending" | "release") => page.evaluate((name) => {
    const gate = (window as unknown as Record<string, {
      block: () => void
      pending: () => number
      release: () => void
    }>).__inboxReadObserverGate
    return gate[name]()
  }, method)
  return {
    block: () => invoke("block"),
    pending: () => invoke("pending") as Promise<number>,
    release: () => invoke("release"),
  }
}

async function watchInboxRow(page: Parameters<typeof gotoAfterUserWsAuth>[0], testId: string) {
  const key = `__inboxRace_${testId}`
  await page.evaluate(({ key, testId }) => {
    const target = window as unknown as Record<
      string,
      { seen: boolean; observer: MutationObserver }
    >
    const record = {
      seen: false,
      observer: new MutationObserver(() => {
        if (document.querySelector(`[data-testid="${testId}"]`)) record.seen = true
      }),
    }
    if (document.querySelector(`[data-testid="${testId}"]`)) record.seen = true
    record.observer.observe(document.documentElement, { childList: true, subtree: true })
    target[key] = record
  }, { key, testId })
  return async () => await page.evaluate((key) => {
    const target = window as unknown as Record<
      string,
      { seen: boolean; observer: MutationObserver }
    >
    const seen = target[key]?.seen ?? false
    target[key]?.observer.disconnect()
    delete target[key]
    return seen
  }, key)
}

test.describe("Inbox/read refresh ownership", () => {
  test.setTimeout(180_000)

  test("the channel check rolls back and retries its original unread range", async ({ caseActors }) => {
    const { asUser, onCleanup, seed } = await caseActors(["alice", "bob"])
    const stamp = Date.now()
    const serverId = await seed.seedServer("alice", `Inbox channel check ${stamp}`)
    const channelId = await seed.seedChannel("alice", serverId, `check-${stamp}`)
    const siblingId = await seed.seedChannel("alice", serverId, `other-${stamp}`)
    await seed.seedJoinServer("alice", "bob", serverId)
    const original = await seed.seedMessage("alice", channelId, `Original ${stamp}`)
    await seed.seedMessage("alice", siblingId, `Other ${stamp}`)

    const { page } = await asUser("bob")
    const fail = deferred()
    const previewGate = deferred()
    onCleanup(async () => {
      fail.resolve()
      previewGate.resolve()
    })
    const previewPattern = (url: URL) => url.pathname === `/api/community/channels/${channelId}/messages`
    await page.route(previewPattern, async route => {
      if (route.request().method() === "GET") await previewGate.promise
      await route.continue()
    })
    await gotoAfterUserWsAuth(page, "/c/me/friends")
    const sentIds: string[] = []
    const routePattern = `**/api/community/channels/${channelId}/read`
    await page.route(routePattern, async (route) => {
      if (route.request().method() !== "PUT") return route.continue()
      const body = route.request().postDataJSON() as { lastReadMessageId: string }
      sentIds.push(body.lastReadMessageId)
      if (sentIds.length !== 1) return route.continue()
      await fail.promise
      await route.fulfill(currentCommunityFixtureError("retry", 503))
    })
    const trigger = page.getByTestId(tid.inboxTrigger)
    const count = trigger.locator('[data-slot="inbox-unread-indicator"]')
    await trigger.click()
    const card = page.getByTestId(tid.inboxUnreadCard(channelId))
    const sibling = page.getByTestId(tid.inboxUnreadCard(siblingId))
    await expect(sibling).toBeVisible()
    await expect(count).toHaveAttribute("data-count", "2")
    try {
      await focusInboxDeckCard(page, tid.inboxUnreadCard(channelId))
      await expect(card.getByLabel("1 unread message")).toBeVisible()
      await card.getByTestId(tid.inboxMarkChannelRead(channelId)).click()
      await expect(card).toHaveCount(0)
      await expect(sibling).toBeVisible()
      await expect(count).toHaveAttribute("data-count", "1")
      await expect.poll(() => sentIds).toEqual([original])
      fail.resolve()

      const retry = card.getByRole("button", { name: /^Retry marking / })
      await expect(retry).toBeVisible()
      await expect(count).toHaveAttribute("data-count", "2")
      const later = `Later ${stamp}`
      await seed.seedMessage("alice", channelId, later)
      await focusInboxDeckCard(page, tid.inboxUnreadCard(channelId))
      await expect(card.getByLabel("2 unread messages")).toBeVisible()
      const receipt = page.waitForResponse(response => response.request().method() === "PUT" && response.url().endsWith(`/channels/${channelId}/read`))
      await retry.click()
      expect((await receipt).status()).toBe(200)
      expect(sentIds).toEqual([original, original])
      await expect(card.getByLabel("1 unread message")).toBeVisible()
      await expect(retry).toHaveCount(0)
      await expect(count).toHaveAttribute("data-count", "2")
      await expect(sibling).toBeVisible()
      const preview = card.getByTestId(tid.inboxUnreadMessages(channelId))
      const loading = preview.getByRole("status", { name: "Loading unread messages" })
      await expect(loading).toBeVisible()
      await expect.poll(() => loading.evaluate(element => {
        const skeletons = [...element.querySelectorAll('[data-slot="skeleton"]')]
        const avatar = skeletons[0]!.getBoundingClientRect()
        const firstLine = skeletons[1]!.getBoundingClientRect()
        return {
          avatarSize: [Math.round(avatar.width), Math.round(avatar.height)],
          avatarGap: Math.round(firstLine.left - avatar.right),
          skeletonCount: skeletons.length,
        }
      })).toEqual({ avatarSize: [32, 32], avatarGap: 8, skeletonCount: 11 })
      previewGate.resolve()
      await expect(preview.getByText(later, { exact: true })).toBeVisible()
      await expect(preview.getByText(`Original ${stamp}`, { exact: true })).toHaveCount(0)

      const snapshot = await (await confirmCommunityFixtureApiResponse(page.request.get(
        "/api/community/users/me/read-state", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS },
      ))).json() as { readStates: Array<{ channelId: string; lastReadMessageId: string; lastReadSeq: number }> }
      expect(snapshot.readStates.find(row => row.channelId === channelId)?.lastReadMessageId).toBe(original)
      expect(snapshot.readStates.find(row => row.channelId === siblingId)?.lastReadSeq ?? 0).toBe(0)
    } finally {
      fail.resolve()
      previewGate.resolve()
      await page.unroute(routePattern)
      await page.unroute(previewPattern)
    }
  })

  test("an Inbox click closes, publishes, and hides only its exact row before read settles", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { seedChannel, seedJoinServer, seedMessage, seedServer } = actors.seed

    const stamp = Date.now()
    const serverId = await seedServer("alice", `Inbox projection ${stamp}`)
    const channelAName = `project-a-${stamp}`
    const channelA = await seedChannel("alice", serverId, channelAName)
    const channelB = await seedChannel("alice", serverId, `project-b-${stamp}`)
    await seedJoinServer("alice", "bob", serverId)
    await seedMessage("alice", channelA, `Projected A ${stamp}`)
    await seedMessage("alice", channelB, `Unrelated B ${stamp}`)

    const { page } = await asUser("bob")
    await gotoAfterUserWsAuth(page, "/c/me/friends")
    await page.getByRole("button", { name: /^Inbox(?:, \d+ unread)?$/ }).click()
    await expect(page.getByTestId(tid.inboxUnreadChannel(channelA))).toBeVisible()
    await expect(page.getByTestId(tid.inboxUnreadChannel(channelB))).toBeVisible()

    const readGate = deferred()
    actors.onCleanup(async () => { readGate.resolve() })
    const readStarted = deferred()
    actors.onCleanup(async () => { readStarted.resolve() })
    const hrefsAtRead: string[] = []
    await page.route(`**/api/community/channels/${channelA}/read`, async (route) => {
      if (route.request().method() !== "PUT") return route.continue()
      hrefsAtRead.push(page.url())
      readStarted.resolve()
      await readGate.promise
      await route.continue()
    })

    await focusInboxDeckCard(page, tid.inboxUnreadCard(channelA))
    await page.getByTestId(tid.inboxUnreadChannel(channelA)).click()
    await expect(page).toHaveURL(`/c/channels/${serverId}/${channelA}`)
    await expect(page.getByRole("heading", { name: "Inbox", exact: true })).toHaveCount(0)
    await expect(page.getByRole("heading", { name: channelAName, exact: true })).toBeVisible({
      timeout: 20_000,
    })

    await page.getByRole("button", { name: /^Inbox(?:, \d+ unread)?$/ }).click()
    await expect(page.getByTestId(tid.inboxUnreadChannel(channelA))).toHaveCount(0)
    await expect(page.getByTestId(tid.inboxUnreadChannel(channelB))).toBeVisible()
    await readStarted.promise
    expect(hrefsAtRead).toEqual([
      expect.stringContaining(`/c/channels/${serverId}/${channelA}`),
    ])

    const readSettled = page.waitForResponse((response) => (
      response.request().method() === "PUT"
      && new URL(response.url()).pathname === `/api/community/channels/${channelA}/read`
    ))
    readGate.resolve()
    expect((await readSettled).status()).toBe(200)
    await expect(page.getByTestId(tid.inboxUnreadChannel(channelA))).toHaveCount(0)
    await expect(page.getByTestId(tid.inboxUnreadChannel(channelB))).toBeVisible()
    await expect(page.getByTestId(tid.inboxTrigger).locator('[data-slot="inbox-unread-indicator"]'))
      .toHaveAttribute("data-count", "1")

    const readStateSnapshot = await (await confirmCommunityFixtureApiResponse(page.request.get(
      "/api/community/users/me/read-state", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS },
    ))).json() as { readStates: Array<{ channelId: string; lastReadSeq: number }> }
    expect(readStateSnapshot.readStates.find((row) => row.channelId === channelA)?.lastReadSeq ?? 0).toBeGreaterThan(0)
    expect(readStateSnapshot.readStates.find((row) => row.channelId === channelB)?.lastReadSeq ?? 0).toBe(0)

    const attentionSnapshot = await (await confirmCommunityFixtureApiResponse(page.request.get(
      "/api/community/users/me/attention", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS },
    ))).json() as { scopes: Array<{ channelId: string; scopeId: string }> }
    expect(attentionSnapshot.scopes.some((scope) => scope.channelId === channelA)).toBe(false)
    expect(attentionSnapshot.scopes.some((scope) => scope.channelId === channelB)).toBe(true)
  })

  test("focused A never flashes while same-window B and DM remain unread", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob", "carol"])
    const { asUser, userId } = actors
    const { seedChannel, seedDm, seedDmMessage, seedJoinServer, seedMessage, seedServer } = actors.seed

    const stamp = Date.now()
    const serverId = await seedServer("alice", `Inbox race mixed ${stamp}`)
    const channelAName = `focused-a-${stamp}`
    const channelA = await seedChannel("alice", serverId, channelAName)
    const channelB = await seedChannel("alice", serverId, `unread-b-${stamp}`)
    await seedJoinServer("alice", "bob", serverId)
    const dmId = await seedDm("carol", userId("bob"))
    const { context, page } = await asUser("bob")
    const readObserverGate = await installReadObserverGate(page)
    const proxy = await proxyCommunityWebSockets(context)
    const initialAttention = page.waitForResponse((response) => (
      response.request().method() === "GET"
      && new URL(response.url()).pathname === "/api/community/users/me/attention"
    ))
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelA}`)
    await expect(page.getByRole("heading", { name: channelAName, exact: true })).toBeVisible({
      timeout: 20_000,
    })
    await page.getByRole("button", { name: /^Inbox(?:, \d+ unread)?$/ }).click()
    expect((await initialAttention).status()).toBe(200)
    await expect(page.getByTestId(tid.inboxUnreadChannel(channelA))).toHaveCount(0)

    const stopWatchingA = await watchInboxRow(page, tid.inboxUnreadChannel(channelA))
    const requests: Array<{ method: string; path: string; at: number }> = []
    page.on("request", (request) => requests.push({
      method: request.method(),
      path: new URL(request.url()).pathname,
      at: Date.now(),
    }))
    const requestStart = requests.length
    const frameStart = proxy.frames.length
    await readObserverGate.block()
    const staleAttentionResponse = page.waitForResponse(async (response) => {
      if (
        response.request().method() !== "GET"
        || new URL(response.url()).pathname !== "/api/community/users/me/attention"
        || response.status() !== 200
      ) return false
      const payload = await response.json() as {
        scopes: Array<{ scopeId: string }>
      }
      return payload.scopes.some((scope) => scope.scopeId === channelA)
    })
    const readResponse = page.waitForResponse((response) => (
      response.request().method() === "PUT"
      && new URL(response.url()).pathname === `/api/community/channels/${channelA}/read`
    ))
    const bodyA = `focused live ${stamp}`
    const bodyB = `background channel ${stamp}`
    const bodyDm = `background dm ${stamp}`
    const messageA = await seedMessage("alice", channelA, bodyA)
    await expect(page.getByText(bodyA, { exact: true })).toBeVisible({ timeout: 20_000 })
    const messageB = await seedMessage("alice", channelB, bodyB)
    const messageDm = await seedDmMessage("carol", dmId, bodyDm)
    const staleResponse = await staleAttentionResponse
    expect(staleResponse.status()).toBe(200)
    const stalePayload = await staleResponse.json() as {
      scopes: Array<{ scopeId: string }>
    }
    expect(stalePayload.scopes.some((scope) => scope.scopeId === channelA)).toBe(true)
    expect(await readObserverGate.pending()).toBeGreaterThan(0)
    await expect(page.getByTestId(tid.inboxUnreadChannel(channelA))).toHaveCount(0)
    await readObserverGate.release()
    expect((await readResponse).status()).toBe(200)
    await expect(page.getByTestId(tid.inboxUnreadChannel(channelB))).toBeVisible({ timeout: 20_000 })
    await expect(page.getByTestId(tid.inboxUnreadDm(dmId))).toBeVisible({ timeout: 20_000 })
    await expect(page.getByTestId(tid.inboxUnreadChannel(channelA))).toHaveCount(0)
    await page.waitForTimeout(1_000)
    expect(await stopWatchingA()).toBe(false)

    await expect.poll(() => proxy.frames.slice(frameStart).filter((frame) => (
      isCommunityBatchFrame(frame)
      && communityFrameEvents(frame).some((event) => (
        event.type === "community:message.create"
        && [messageA, messageB, messageDm].includes(event.message?.id ?? "")
      ))
    )).length, { timeout: 20_000 }).toBe(3)
    const journeyRequests = requests.slice(requestStart)
    const readIndex = journeyRequests.findIndex((request) => (
      request.method === "PUT"
      && request.path === `/api/community/channels/${channelA}/read`
    ))
    const attentionIndex = journeyRequests.findIndex((request) => (
      request.method === "GET"
      && request.path === "/api/community/users/me/attention"
    ))
    expect(readIndex).toBeGreaterThanOrEqual(0)
    expect(attentionIndex).toBeGreaterThanOrEqual(0)
    expect(attentionIndex).toBeLessThan(readIndex)

    const snapshot = await (await confirmCommunityFixtureApiResponse(page.request.get(
      "/api/community/users/me/read-state", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS },
    ))).json() as { readStates: Array<{ channelId: string; lastReadSeq: number }> }
    const readSeq = (channelId: string) => (
      snapshot.readStates.find((row) => row.channelId === channelId)?.lastReadSeq ?? 0
    )
    expect(readSeq(channelA)).toBeGreaterThan(0)
    expect(readSeq(channelB)).toBe(0)
    expect(readSeq(dmId)).toBe(0)
  })

  test("a failed focused read falls back once, then retry converges", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { seedChannel, seedJoinServer, seedMessage, seedServer } = actors.seed

    const stamp = Date.now()
    const serverId = await seedServer("alice", `Inbox race failure ${stamp}`)
    const channelName = `failure-${stamp}`
    const channelId = await seedChannel("alice", serverId, channelName)
    await seedJoinServer("alice", "bob", serverId)
    const { page } = await asUser("bob")
    const initialAttention = page.waitForResponse((response) => (
      response.request().method() === "GET"
      && new URL(response.url()).pathname === "/api/community/users/me/attention"
    ))
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)
    await expect(page.getByRole("heading", { name: channelName, exact: true })).toBeVisible({
      timeout: 20_000,
    })
    await page.getByRole("button", { name: /^Inbox(?:, \d+ unread)?$/ }).click()
    expect((await initialAttention).status()).toBe(200)
    await expect(page.getByTestId(tid.inboxUnreadChannel(channelId))).toHaveCount(0)

    const retryGate = deferred()
    actors.onCleanup(async () => { retryGate.resolve() })
    let puts = 0
    await page.route(`**/api/community/channels/${channelId}/read`, async (route) => {
      if (route.request().method() !== "PUT") return route.continue()
      puts += 1
      if (puts === 1) {
        await route.fulfill(currentCommunityFixtureError("retry", 503))
        return
      }
      await retryGate.promise
      await route.continue()
    })
    const body = `retryable focused ${stamp}`
    await seedMessage("alice", channelId, body)
    await expect(page.getByText(body, { exact: true })).toBeVisible({ timeout: 20_000 })
    await expect(page.getByTestId(tid.inboxUnreadChannel(channelId))).toBeVisible({ timeout: 20_000 })
    await expect.poll(() => puts, { timeout: 20_000 }).toBe(2)
    retryGate.resolve()
    await expect(page.getByTestId(tid.inboxUnreadChannel(channelId))).toHaveCount(0, {
      timeout: 20_000,
    })
    expect(puts).toBe(2)
  })

  test("reads only the selected cold forum opener when navigating directly to the post channel", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { seedChannel, seedJoinServer, seedServer } = actors.seed

    const stamp = Date.now()
    const serverId = await seedServer("alice", `Inbox opener handoff ${stamp}`)
    const forumId = await seedChannel("alice", serverId, `handoff-forum-${stamp}`, "forum")
    await seedJoinServer("alice", "bob", serverId)
    const alice = await asUser("alice")
    const createEmptyPost = async (label: string) => {
      const response = await confirmCommunityFixtureApiResponse(alice.page.request.post(
        `/api/community/channels/${forumId}/messages`,
        { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS, data: { content: label, nonce: `e2e:${crypto.randomUUID()}:opener` } },
      ))
      expect(response.status()).toBe(201)
      return (await response.json() as { threadId: string }).threadId
    }
    const firstChildId = await createEmptyPost(`First opener ${stamp}`)
    const middleChildId = await createEmptyPost(`Middle opener ${stamp}`)
    const laterChildId = await createEmptyPost(`Later opener ${stamp}`)

    const { page } = await asUser("bob")
    await page.setViewportSize({ width: 1600, height: 900 })
    await gotoAfterUserWsAuth(page, "/c/me")
    const unreadResponse = await confirmCommunityFixtureApiResponse(page.request.get("/api/community/users/me/attention", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS }))
    expect(unreadResponse.status()).toBe(200)
    const unread = await unreadResponse.json() as {
      items: Array<{
        kind: string
        childChannelId?: string
        messageId?: string
        openerSeq?: number
      }>
    }
    const forumItems = unread.items.filter((item) => item.kind === "forum_post")
    const first = forumItems.find((item) => item.childChannelId === firstChildId)
    const middle = forumItems.find((item) => item.childChannelId === middleChildId)
    const later = forumItems.find((item) => item.childChannelId === laterChildId)
    expect(first).toMatchObject({ childChannelId: firstChildId })
    expect(middle).toMatchObject({ childChannelId: middleChildId })
    expect(later).toMatchObject({ childChannelId: laterChildId })

    const childIds = [firstChildId, middleChildId, laterChildId]
    const parentTargets: string[] = []
    const childTargets: string[] = []
    page.on("request", (request) => {
      if (request.method() !== "PUT") return
      const path = new URL(request.url()).pathname
      const target = (request.postDataJSON() as { lastReadMessageId?: string } | null)
        ?.lastReadMessageId
      if (!target) return
      if (path === `/api/community/channels/${forumId}/read`) parentTargets.push(target)
      if (childIds.some((id) => path === `/api/community/channels/${id}/read`)) childTargets.push(target)
    })

    await page.getByRole("button", { name: /^Inbox(?:, \d+ unread)?$/ }).click()
    await expect(page.getByTestId(tid.inboxUnreadChannel(forumId))).toBeVisible()
    for (const childId of childIds) await expect(page.getByTestId(tid.inboxUnreadChild(childId))).toHaveCount(0)
    const preview = page.getByTestId(tid.inboxUnreadMessages(forumId))
    const firstOpener = preview.getByText(`First opener ${stamp}`, { exact: true })
    await expect(firstOpener).toBeVisible()
    await expect(preview.getByText(`Middle opener ${stamp}`, { exact: true })).toBeVisible()
    await expect(preview.getByText(`Later opener ${stamp}`, { exact: true })).toBeVisible()
    expect(parentTargets).toEqual([])
    expect(childTargets).toEqual([])
    const parentRead = page.waitForResponse((response) => (
      response.request().method() === "PUT"
      && new URL(response.url()).pathname === `/api/community/channels/${forumId}/read`
    ))
    await expect(preview.getByTestId(tid.forumThreadSeq(firstChildId))).toHaveText(`#${first!.openerSeq}`)
    await preview.getByTestId(tid.forumThreadCard(firstChildId)).click()
    expect((await parentRead).status()).toBe(200)
    await expect(page).toHaveURL(`/c/channels/${serverId}/${firstChildId}`)
    await expect(page.getByTestId(tid.threadSplit)).toHaveAttribute("data-layout", "full")
    await expect(page.getByTestId(tid.threadSplitParent)).toHaveCount(0)
    await page.waitForTimeout(1_200) // Allow any deferred read to reach the transport.
    expect(parentTargets).toEqual([first!.messageId])
    expect(childTargets).toEqual([])

    await page.getByRole("button", { name: /^Inbox(?:, \d+ unread)?$/ }).click()
    await expect(page.getByTestId(tid.inboxUnreadChannel(forumId))).toBeVisible()
    await expect(preview.getByText(`Middle opener ${stamp}`, { exact: true })).toBeVisible()
    await expect(preview.getByText(`Later opener ${stamp}`, { exact: true })).toBeVisible()
    await expect(preview.getByText(`First opener ${stamp}`, { exact: true })).toHaveCount(0)
    const snapshot = await (await confirmCommunityFixtureApiResponse(page.request.get(
      "/api/community/users/me/read-state", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS },
    ))).json() as { readStates: Array<{ channelId: string; lastReadSeq: number }> }
    expect(snapshot.readStates.find((row) => row.channelId === forumId)?.lastReadSeq)
      .toBe(first!.openerSeq)
    expect(snapshot.readStates.some((row) => childIds.includes(row.channelId))).toBe(false)

    await page.getByRole("button", { name: /^Inbox(?:, \d+ unread)?$/ }).click()
    const visibleParentRead = page.waitForResponse((response) => (
      response.request().method() === "PUT"
      && new URL(response.url()).pathname === `/api/community/channels/${forumId}/read`
    ))
    await page.getByTestId(tid.threadSplitPanel).getByRole("button", { name: "Back" }).click()
    await expect(page).toHaveURL(`/c/channels/${serverId}/${forumId}`)
    for (const childId of childIds) await expect(page.getByTestId(tid.forumThreadCard(childId))).toBeVisible()
    await page.getByTestId(tid.forumThreadCard(laterChildId)).hover()
    await page.mouse.wheel(0, -120)
    expect((await visibleParentRead).status()).toBe(200)
    expect(parentTargets).toEqual([first!.messageId, later!.messageId])
    expect(childTargets).toEqual([])
  })

  test("cold text-child evidence projects through the canonical parent row", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { seedChannel, seedJoinServer, seedMessage, seedServer, seedThread } = actors.seed

    const stamp = Date.now()
    const serverId = await seedServer("alice", `Inbox text opener ${stamp}`)
    const parentId = await seedChannel("alice", serverId, `text-parent-${stamp}`)
    await seedJoinServer("alice", "bob", serverId)

    const readOpenerId = await seedMessage("alice", parentId, `Already-read opener ${stamp}`)
    const readChildId = await seedThread("alice", readOpenerId, `Read opener thread ${stamp}`)
    await seedMessage("bob", readChildId, `Bob joins read child ${stamp}`)
    await seedMessage("alice", readChildId, `Unread reply under read opener ${stamp}`)

    const { page } = await asUser("bob")
    const markRead = await confirmCommunityFixtureApiResponse(page.request.put(`/api/community/channels/${parentId}/read`, { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
      data: { lastReadMessageId: readOpenerId },
    }))
    expect(markRead.status()).toBe(200)

    const unreadOpenerId = await seedMessage("alice", parentId, `Unread opener ${stamp}`)
    const unreadChildId = await seedThread("alice", unreadOpenerId, `Unread opener thread ${stamp}`)
    await seedMessage("bob", unreadChildId, `Bob joins unread child ${stamp}`)
    await seedMessage("alice", unreadChildId, `Unread reply under unread opener ${stamp}`)

    const nonParticipantOpenerId = await seedMessage("alice", parentId, `Nonparticipant opener ${stamp}`)
    const nonParticipantChildId = await seedThread(
      "alice",
      nonParticipantOpenerId,
      `Nonparticipant thread ${stamp}`,
    )
    await seedMessage("alice", nonParticipantChildId, `Invisible child reply ${stamp}`)
    const laterParentMessageId = await seedMessage("alice", parentId, `Later parent message ${stamp}`)

    await page.setViewportSize({ width: 768, height: 844 })
    await gotoAfterUserWsAuth(page, "/c/me")
    const unreadResponse = await confirmCommunityFixtureApiResponse(page.request.get("/api/community/users/me/attention", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS }))
    expect(unreadResponse.status()).toBe(200)
    const unread = await unreadResponse.json() as {
      scopes: Array<{ channelId: string; lastUnreadSeq: number }>
      included: { channels: Array<{
        id: string
        parentChannelId: string | null
        parentMessageId: string | null
        openerSeq?: number
        openerUnread?: boolean
      }> }
    }
    const parent = unread.scopes.find((scope) => scope.channelId === parentId)
    const children = unread.included.channels.filter((channel) => channel.parentChannelId === parentId)
    const readChild = children.find((child) => child.id === readChildId)
    const unreadChild = children.find((child) => child.id === unreadChildId)
    expect(readChild).toMatchObject({
      parentMessageId: readOpenerId,
      openerUnread: false,
    })
    expect(unreadChild).toMatchObject({
      parentMessageId: unreadOpenerId,
      openerUnread: true,
    })
    expect(children.some((child) => child.id === nonParticipantChildId)).toBe(false)
    const beforeSnapshot = await (await confirmCommunityFixtureApiResponse(page.request.get(
      "/api/community/users/me/read-state", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS },
    ))).json() as { readStates: Array<{ channelId: string; lastReadSeq: number }> }
    const beforeCursor = (channelId: string) => beforeSnapshot.readStates
      .find((row) => row.channelId === channelId)?.lastReadSeq ?? 0

    const puts: Array<{ channelId: string; target: string }> = []
    page.on("request", (request) => {
      if (request.method() !== "PUT") return
      const match = new URL(request.url()).pathname.match(/^\/api\/community\/channels\/([^/]+)\/read$/)
      const target = (request.postDataJSON() as { lastReadMessageId?: string } | null)
        ?.lastReadMessageId
      if (match?.[1] && target) puts.push({ channelId: match[1], target })
    })

    await page.getByRole("button", { name: /^Inbox(?:, \d+ unread)?$/ }).click()
    await expect(page.getByTestId(tid.inboxUnreadChannel(parentId))).toBeVisible()
    await expect(page.getByTestId(tid.inboxUnreadChild(readChildId))).toBeVisible()
    await expect(page.getByTestId(tid.inboxUnreadChild(unreadChildId))).toBeVisible()
    const parentPut = page.waitForResponse((response) => (
      response.request().method() === "PUT"
      && new URL(response.url()).pathname === `/api/community/channels/${parentId}/read`
    ))
    await focusInboxDeckCard(page, tid.inboxUnreadCard(parentId))
    await page.getByTestId(tid.inboxUnreadChannel(parentId)).click()
    expect((await parentPut).status()).toBe(200)
    await page.waitForTimeout(700)
    const parentPuts = puts.filter((put) => put.channelId === parentId)
    expect(parentPuts.length).toBeGreaterThan(0)
    expect(parentPuts.at(-1)).toEqual({ channelId: parentId, target: laterParentMessageId })
    expect(puts.some((put) => put.channelId === readChildId)).toBe(false)
    expect(puts.some((put) => put.channelId === unreadChildId)).toBe(false)

    const snapshot = await (await confirmCommunityFixtureApiResponse(page.request.get(
      "/api/community/users/me/read-state", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS },
    ))).json() as { readStates: Array<{ channelId: string; lastReadSeq: number }> }
    const cursor = (channelId: string) => snapshot.readStates
      .find((row) => row.channelId === channelId)?.lastReadSeq ?? 0
    expect(cursor(parentId)).toBe(parent?.lastUnreadSeq)
    expect(cursor(readChildId)).toBe(beforeCursor(readChildId))
    expect(cursor(unreadChildId)).toBe(beforeCursor(unreadChildId))
  })

  test("a later focused intent keeps its own 500ms generation", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { seedChannel, seedJoinServer, seedMessage, seedServer } = actors.seed

    const stamp = Date.now()
    const serverId = await seedServer("alice", `Inbox race cutoff ${stamp}`)
    const channelName = `cutoff-${stamp}`
    const channelId = await seedChannel("alice", serverId, channelName)
    await seedJoinServer("alice", "bob", serverId)
    const { page } = await asUser("bob")
    const initialAttention = page.waitForResponse((response) => (
      response.request().method() === "GET"
      && new URL(response.url()).pathname === "/api/community/users/me/attention"
    ))
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)
    await expect(page.getByRole("heading", { name: channelName, exact: true })).toBeVisible({
      timeout: 20_000,
    })
    await page.getByRole("button", { name: /^Inbox(?:, \d+ unread)?$/ }).click()
    expect((await initialAttention).status()).toBe(200)
    await expect(page.getByTestId(tid.inboxUnreadChannel(channelId))).toHaveCount(0)
    const stopWatching = await watchInboxRow(page, tid.inboxUnreadChannel(channelId))

    const firstGate = deferred()
    actors.onCleanup(async () => { firstGate.resolve() })
    const firstStarted = deferred()
    actors.onCleanup(async () => { firstStarted.resolve() })
    const putStarts: number[] = []
    await page.route(`**/api/community/channels/${channelId}/read`, async (route) => {
      if (route.request().method() !== "PUT") return route.continue()
      putStarts.push(Date.now())
      if (putStarts.length === 1) {
        firstStarted.resolve()
        await firstGate.promise
      }
      await route.continue()
    })
    const firstBody = `cutoff first ${stamp}`
    await seedMessage("alice", channelId, firstBody)
    await expect(page.getByText(firstBody, { exact: true })).toBeVisible({ timeout: 20_000 })
    await firstStarted.promise

    const secondBody = `cutoff second ${stamp}`
    const secondAcceptedAt = Date.now()
    await seedMessage("alice", channelId, secondBody)
    await expect(page.getByText(secondBody, { exact: true })).toBeVisible({ timeout: 20_000 })
    firstGate.resolve()
    await page.waitForTimeout(250)
    expect(putStarts).toHaveLength(1)
    await expect.poll(() => putStarts.length, { timeout: 20_000 }).toBe(2)
    expect(putStarts[1]! - secondAcceptedAt).toBeGreaterThanOrEqual(400)
    await expect(page.getByTestId(tid.inboxUnreadChannel(channelId))).toHaveCount(0)
    expect(await stopWatching()).toBe(false)
  })

  test("opens Inbox at 0ms from warm IDB on reload and folds boot read-state into /me/attention", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { seedChannel, seedJoinServer, seedMessage, seedServer } = actors.seed

    const stamp = Date.now()
    const serverId = await seedServer("alice", `Inbox instant ${stamp}`)
    const channelName = `instant-${stamp}`
    const channelId = await seedChannel("alice", serverId, channelName)
    await seedJoinServer("alice", "bob", serverId)
    const body = `instant unread body ${stamp}`
    await seedMessage("alice", channelId, body)

    const { page } = await asUser("bob")
    const bootRequests: string[] = []
    let channelMsgGetsBeforeHover = 0
    let hovered = false
    page.on("request", (request) => {
      if (request.method() !== "GET") return
      const url = new URL(request.url())
      if (url.pathname === "/api/community/users/me/attention" || url.pathname === "/api/community/users/me/read-state") {
        bootRequests.push(`${url.pathname}${url.search}`)
      }
      if (!hovered && url.pathname === `/api/community/channels/${channelId}/messages`) {
        channelMsgGetsBeforeHover += 1
      }
    })

    const initialAttention = page.waitForResponse((response) => (
      response.request().method() === "GET"
      && new URL(response.url()).pathname === "/api/community/users/me/attention"
    ))
    await gotoAfterUserWsAuth(page, "/c/me")
    expect((await initialAttention).status()).toBe(200)
    // Single boot /me/attention?includeReadState=1 with 0 separate boot /me/read-state
    expect(bootRequests.some((req) => req.startsWith("/api/community/users/me/attention?includeReadState=1"))).toBe(true)
    expect(bootRequests.filter((req) => req.startsWith("/api/community/users/me/read-state"))).toHaveLength(0)
    // Zero unsolicited background /channels/:id/messages before user intent
    await page.waitForTimeout(300)
    expect(channelMsgGetsBeforeHover).toBe(0)

    // Hovering the Inbox trigger pre-populates the top unread channel window on user intent
    const hoverWarmup = page.waitForResponse((response) => (
      response.request().method() === "GET"
      && new URL(response.url()).pathname === `/api/community/channels/${channelId}/messages`
    ))
    hovered = true
    await page.getByRole("button", { name: /^Inbox(?:, \d+ unread)?$/ }).hover()
    expect((await hoverWarmup).status()).toBe(200)

    // Allow throttled IDB persistence (PERSIST_THROTTLE_MS = 2,500ms) to flush cached attention + warmed message window
    await page.waitForTimeout(3_000)

    // Reload with /me/attention HELD: Inbox must open immediately from restored IDB
    const attentionGate = deferred()
    actors.onCleanup(async () => { attentionGate.resolve() })
    const reloadRequests: string[] = []
    await page.route("**/api/community/users/me/attention*", async (route) => {
      if (route.request().method() !== "GET") return route.continue()
      const url = new URL(route.request().url())
      reloadRequests.push(`${url.pathname}${url.search}`)
      await attentionGate.promise
      await route.continue()
    })
    await page.route("**/api/community/users/me/read-state*", async (route) => {
      if (route.request().method() === "GET") {
        const url = new URL(route.request().url())
        reloadRequests.push(`${url.pathname}${url.search}`)
      }
      await route.continue()
    })
    const reloadChannelMessages: string[] = []
    await page.route(`**/api/community/channels/${channelId}/messages*`, async (route) => {
      if (route.request().method() === "GET") reloadChannelMessages.push(route.request().url())
      await route.continue()
    })

    await page.reload({ waitUntil: "domcontentloaded" })
    const inboxButton = page.getByRole("button", { name: /^Inbox(?:, \d+ unread)?$/ })
    await expect(inboxButton).toBeVisible({ timeout: 20_000 })
    await inboxButton.click()

    await expect(page.getByTestId(tid.inboxUnreadChannel(channelId))).toBeVisible({ timeout: 5_000 })
    await expect(page.getByText(body, { exact: true })).toBeVisible({ timeout: 5_000 })
    await expect(page.getByText("Loading unread channels")).toHaveCount(0)
    await expect(page.getByText("Couldn't load your inbox")).toHaveCount(0)
    expect(reloadRequests.filter((req) => req.startsWith("/api/community/users/me/read-state"))).toHaveLength(0)
    expect(reloadChannelMessages).toHaveLength(0)

    const liveAttention = page.waitForResponse((response) => (
      response.request().method() === "GET"
      && new URL(response.url()).pathname === "/api/community/users/me/attention"
    ))
    attentionGate.resolve()
    expect((await liveAttention).status()).toBe(200)
    await expect(page.getByTestId(tid.inboxUnreadChannel(channelId))).toBeVisible()
  })
})
