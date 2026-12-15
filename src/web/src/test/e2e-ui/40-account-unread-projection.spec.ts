import { CURRENT_COMMUNITY_FIXTURE_HEADERS, confirmCommunityFixtureApiResponse, currentCommunityFixtureError } from "./_fixtures/business-contract"
import type { Page, Request } from "@playwright/test"
import { type CaseResources, expect, test } from "./_fixtures/case-fixture"
import { composerEditable, gotoAfterUserWsAuth } from "./_fixtures/actions"
import { focusInboxDeckCard } from "./_fixtures/inbox-divider"
import { tid } from "./_fixtures/testids"
import { type CapturedCommunityFrame, communityFrameEvents, isCommunityBatchFrame, proxyCommunityWebSockets } from "./_fixtures/community-ws-proxy"

test.describe("account unread projection", () => {
  async function installReadObserverGate(page: Page, initiallyBlocked = false) {
    await page.addInitScript((blockInitially) => {
      const NativeIntersectionObserver = window.IntersectionObserver
      const queued: Array<() => void> = []
      let blocked = blockInitially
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
      ;(window as unknown as Record<string, unknown>).__accountUnreadObserverGate = {
        block: () => { blocked = true },
        pending: () => queued.length,
        release: () => {
          blocked = false
          for (const deliver of queued.splice(0)) deliver()
        },
      }
    }, initiallyBlocked)
    const invoke = async (method: "block" | "pending" | "release") => page.evaluate((name) => {
      const gate = (window as unknown as Record<string, {
        block: () => void
        pending: () => number
        release: () => void
      }>).__accountUnreadObserverGate
      return gate[name]()
    }, method)
    return {
      block: () => invoke("block"),
      pending: () => invoke("pending") as Promise<number>,
      release: () => invoke("release"),
    }
  }

  function hasCorrelatedBundle(
    frames: CapturedCommunityFrame[],
    messageId: string,
    channelId: string,
  ) {
    return frames.some((frame) => {
      if (!isCommunityBatchFrame(frame)) return false
      const events = communityFrameEvents(frame)
      return events.some((event) => (
        event.type === "community:message.create"
        && event.message?.id === messageId
        && event.message?.seq !== undefined
      )) && events.some((event) => (
        event.type === "community:unread.bump"
        && event.channelId === channelId
      ))
    })
  }

  async function expectUnreadDot(row: ReturnType<Page["getByTestId"]>, height = "10px") {
    await expect(row).toBeVisible({ timeout: 30_000 })
    await expect(row.locator('[data-slot="community-channel-unread-indicator"]')).toHaveCSS("height", height)
  }

  async function expectNoUnreadDot(row: ReturnType<Page["getByTestId"]>) {
    await expect(row.locator('[data-slot="community-channel-unread-indicator"]')).toHaveCSS("height", "0px")
  }

  async function readSeq(page: Page, channelId: string): Promise<number> {
    const response = await confirmCommunityFixtureApiResponse(page.request.get("/api/community/users/me/read-state", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS }))
    expect(response.ok()).toBe(true)
    const snapshot = await response.json() as {
      readStates: Array<{ channelId: string; lastReadSeq: number }>
    }
    return snapshot.readStates.find((row) => row.channelId === channelId)?.lastReadSeq ?? 0
  }

  async function expectReadbackDoesNotBlockMessages({
    page,
    observerGate,
    href,
    channelId,
    latestText,
    inboxRowTestId,
    triggerUnread,
    triggerReadback,
  }: {
    page: Page
    observerGate: Awaited<ReturnType<typeof installReadObserverGate>>
    href: string
    channelId: string
    latestText: string
    inboxRowTestId: string
    triggerUnread: () => Promise<string>
    triggerReadback: () => Promise<void>
  }, caseResources: CaseResources) {
    const beforeReadSeq = await readSeq(page, channelId)
    const latestId = await triggerUnread()
    await page.getByTestId(tid.inboxTrigger).click()
    await expect(page.getByTestId(inboxRowTestId)).toBeVisible({ timeout: 30_000 })
    await page.getByTestId(tid.inboxTrigger).click()
    let releaseRailGate!: () => void
    const railRelease = new Promise<void>((resolve) => { releaseRailGate = resolve })
    caseResources.own(releaseRailGate, async (captured) => { captured() })
    let markRailHeld!: () => void
    const railHeld = new Promise<void>((resolve) => { markRailHeld = resolve })
    caseResources.own(markRailHeld, async (captured) => { captured() })
    let markRailSettled!: () => void
    const railSettled = new Promise<void>((resolve) => { markRailSettled = resolve })
    caseResources.own(markRailSettled, async (captured) => { captured() })
    let railRequestHeld = false
    const releaseRail = async () => {
      releaseRailGate()
      if (railRequestHeld) await railSettled
    }
    let readbackRequests = 0
    let messagesRequests = 0

    const readbackPattern = (url: URL) => url.pathname === "/api/community/users/me/read-state"
    await page.route(readbackPattern, async (route) => {
      if (route.request().method() !== "GET") {
        await route.continue()
        return
      }
      readbackRequests += 1
      if (readbackRequests === 1) {
        railRequestHeld = true
        markRailHeld()
        await railRelease
        try {
          await route.continue()
        } finally {
          markRailSettled()
        }
        return
      }
      await route.continue()
    })
    const countMessagesRequest = (request: Request) => {
      if (
        request.method() === "GET"
        && new URL(request.url()).pathname === `/api/community/channels/${channelId}/messages`
      ) messagesRequests += 1
    }
    page.on("request", countMessagesRequest)

    try {
      await triggerReadback()
      await railHeld
      const messagesResponse = page.waitForResponse((response) => (
        response.request().method() === "GET"
        && new URL(response.url()).pathname === `/api/community/channels/${channelId}/messages`
        && response.status() === 200
      ), { timeout: 30_000 })
      await page.getByTestId(tid.inboxTrigger).click()
      await focusInboxDeckCard(page, tid.inboxUnreadCard(channelId))
      const inboxRow = page.getByTestId(inboxRowTestId)
      await expect(inboxRow).toBeVisible({ timeout: 30_000 })
      await inboxRow.click()

      const response = await messagesResponse
      expect(readbackRequests).toBeGreaterThanOrEqual(1)
      expect(messagesRequests).toBeGreaterThanOrEqual(1)
      expect(await readSeq(page, channelId)).toBe(beforeReadSeq)
      await releaseRail()

      const body = await response.json() as { messages: Array<{ id: string; seq: number }> }
      expect(body.messages.at(-1)?.id).toBe(latestId)
      await expect(page).toHaveURL(href)
      await expect(page.getByText(latestText, { exact: true })).toBeVisible({ timeout: 30_000 })
      await expect(page.getByText(latestText, { exact: true })).toHaveCount(1)
      await expect.poll(observerGate.pending, { timeout: 20_000 }).toBeGreaterThan(0)
      expect(await readSeq(page, channelId)).toBe(beforeReadSeq)

      const readResponse = page.waitForResponse((candidate) => (
        candidate.request().method() === "PUT"
        && new URL(candidate.url()).pathname === `/api/community/channels/${channelId}/read`
      ))
      await observerGate.release()
      expect((await readResponse).status()).toBe(200)
      await expect.poll(() => readSeq(page, channelId), { timeout: 20_000 })
        .toBeGreaterThan(beforeReadSeq)
    } finally {
      await releaseRail()
      page.off("request", countMessagesRequest)
      await page.unroute(readbackPattern)
    }
  }

  test.describe("account unread projection", () => {
  test.setTimeout(180_000)

    test("one mention source disappears from Unreads, Mentions, and every dot in the same frame", async ({ caseActors }) => {
      const actors = await caseActors(["alice", "bob"])
      const { asUser, userId } = actors
      const { memberInfo, seedChannel, seedJoinServer, seedServer } = actors.seed

      const stamp = Date.now()
      const serverId = await seedServer("alice", `Projection mention ${stamp}`)
      const channelName = `mention-${stamp}`
      const channelId = await seedChannel("alice", serverId, channelName)
      await seedJoinServer("alice", "bob", serverId)
      const bobInfo = await memberInfo("alice", serverId, userId("bob"))

      const bob = await asUser("bob")
      for (const path of [
        "/api/community/users/me/inbox/mentions/read-all",
        "/api/community/users/me/inbox/unreads/read-all",
        "/api/community/users/me/inbox/dms/read-all",
      ]) {
        expect((await confirmCommunityFixtureApiResponse(bob.page.request.post(path, { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS }))).ok()).toBe(true)
      }
      const observerGate = await installReadObserverGate(bob.page)
      const proxy = await proxyCommunityWebSockets(bob.context)
      await gotoAfterUserWsAuth(bob.page, "/c/me/friends")
      await expect(bob.page.getByTestId(tid.serverIcon(serverId))).toBeVisible({ timeout: 30_000 })

      const alice = await asUser("alice")
      await gotoAfterUserWsAuth(alice.page, `/c/channels/${serverId}/${channelId}`)
      const mentionText = `Canonical mention ${stamp}`
      const frameStart = proxy.frames.length
      const response = alice.page.waitForResponse((candidate) => (
        candidate.request().method() === "POST"
        && new URL(candidate.url()).pathname === `/api/community/channels/${channelId}/messages`
      ))
      const editable = composerEditable(alice.page)
      await editable.click()
      await editable.pressSequentially(`@${bobInfo.name.slice(0, 3)}`)
      await alice.page.getByTestId(tid.mentionOption(bobInfo.id)).click()
      await editable.pressSequentially(` ${mentionText}`)
      await alice.page.keyboard.press("Enter")
      const messageResponse = await response
      expect(messageResponse.status()).toBe(201)
      const messageId = (await messageResponse.json() as { message: { id: string } }).message.id
      await expect.poll(() => {
        const events = proxy.frames.slice(frameStart).flatMap(communityFrameEvents)
        return events.some((event) => (
          event.type === "community:message.create"
          && event.message?.id === messageId
        )) && events.some((event) => (
          event.type === "community:unread.bump"
          && event.channelId === channelId
        )) && events.some((event) => (
          event.type === "community:mention.create"
          && event.messageId === messageId
        ))
      }, { timeout: 20_000 }).toBe(true)

      const inboxTrigger = bob.page.getByTestId(tid.inboxTrigger)
      await expect(inboxTrigger.locator('[data-slot="inbox-unread-indicator"]')).toHaveAttribute("data-unread", "true")
      await inboxTrigger.click()
      await expect(bob.page.getByTestId(tid.inboxUnreadChannel(channelId))).toBeVisible()
      await expect(bob.page.getByRole("tab", { name: "Mentions", exact: true })).toHaveCount(0)
      await expect(bob.page.getByTestId(tid.inboxUnreadCard(channelId)).getByText(mentionText, { exact: false })).toBeVisible()

      await observerGate.block()
      await bob.page.getByTestId(tid.inboxUnreadChannel(channelId)).click()
      await expect(bob.page).toHaveURL(`/c/channels/${serverId}/${channelId}`)
      await expect(bob.page.getByText(mentionText, { exact: false })).toBeVisible({ timeout: 20_000 })
      await expect.poll(observerGate.pending).toBeGreaterThan(0)
      await expect(inboxTrigger.locator('[data-slot="inbox-unread-indicator"]')).toHaveAttribute("data-count", "0")
      await expectNoUnreadDot(bob.page.getByTestId(tid.channelRow(channelId)))
      await expect.poll(async () => bob.page
        .getByTestId(tid.serverRailIndicator(serverId))
        .evaluate((element) => element.getBoundingClientRect().height)).toBe(32)
      await expect(bob.page.getByTestId(tid.railUnreadBadge(serverId))).toHaveCount(0)

      await inboxTrigger.click()
      await expect(bob.page.getByTestId(tid.inboxUnreadChannel(channelId))).toHaveCount(0)
      await expect(bob.page.getByRole("tab", { name: "Unreads" }).locator("span.bg-primary")).toHaveCount(0)
      const inboxPanel = bob.page.getByTestId(tid.inboxTabList).locator("xpath=..")
      await expect(inboxPanel.getByText(mentionText, { exact: false })).toHaveCount(0)
      await expect(bob.page.getByRole("tab", { name: "Mentions", exact: true })).toHaveCount(0)

      const readResponse = bob.page.waitForResponse((candidate) => (
        candidate.request().method() === "PUT"
        && new URL(candidate.url()).pathname === `/api/community/channels/${channelId}/read`
      ))
      await observerGate.release()
      expect((await readResponse).status()).toBe(200)
    })

    test("one committed bundle projects every surface and only a visible row clears it", async ({ caseActors }, testInfo) => {
      const actors = await caseActors(["alice", "bob"])
      const { asUser, userId } = actors
      const { seedChannel, seedDm, seedDmMessage, seedForumThread, seedJoinServer, seedMessage, seedServer } = actors.seed

      const stamp = Date.now()
      const foregroundServer = await seedServer("alice", `Projection foreground ${stamp}`)
      const foregroundChannel = await seedChannel("alice", foregroundServer, `foreground-${stamp}`)
      const backgroundServer = await seedServer("alice", `Projection background ${stamp}`)
      const landingChannel = await seedChannel("alice", backgroundServer, `landing-${stamp}`)
      const unreadChannel = await seedChannel("alice", backgroundServer, `unread-${stamp}`)
      const forumId = await seedChannel("alice", backgroundServer, `forum-${stamp}`, "forum")
      await seedJoinServer("alice", "bob", foregroundServer)
      await seedJoinServer("alice", "bob", backgroundServer)
      const forumChild = await seedForumThread(
        "bob",
        forumId,
        `Projection post ${stamp}`,
        `Bob participation ${stamp}`,
      )
      const dmId = await seedDm("alice", userId("bob"))

      const { context, page } = await asUser("bob")
      await page.setViewportSize({ width: 1280, height: 900 })
      const observerGate = await installReadObserverGate(page)
      const proxy = await proxyCommunityWebSockets(context)
      await gotoAfterUserWsAuth(page, `/c/channels/${foregroundServer}/${foregroundChannel}`)
      await expect(page.getByTestId(tid.serverIcon(backgroundServer))).toBeVisible({ timeout: 30_000 })
      const beforeSnapshot = await (await confirmCommunityFixtureApiResponse(page.request.get(
        "/api/community/users/me/read-state", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS },
      ))).json() as { readStates: Array<{ channelId: string; lastReadSeq: number }> }
      const beforeCursor = (channelId: string) => beforeSnapshot.readStates
        .find((row) => row.channelId === channelId)?.lastReadSeq ?? 0

      const frameStart = proxy.frames.length
      const channelMessage = await seedMessage("alice", unreadChannel, `Projected channel ${stamp}`)
      const childMessage = await seedMessage("alice", forumChild, `Projected forum child ${stamp}`)
      const dmMessage = await seedDmMessage("alice", dmId, `Projected DM ${stamp}`)
      for (const [messageId, channelId] of [
        [channelMessage, unreadChannel],
        [childMessage, forumChild],
        [dmMessage, dmId],
      ]) {
        await expect.poll(() => hasCorrelatedBundle(
          proxy.frames.slice(frameStart),
          messageId,
          channelId,
        ), { timeout: 20_000 }).toBe(true)
      }

      await expect.poll(async () => page
        .getByTestId(tid.serverRailIndicator(backgroundServer))
        .evaluate((element) => element.getBoundingClientRect().height), {
        timeout: 20_000,
      }).toBe(10)
      await gotoAfterUserWsAuth(
        page,
        `/c/channels/${backgroundServer}/${landingChannel}`,
      )
      await expect(page).toHaveURL(`/c/channels/${backgroundServer}/${landingChannel}`)
      await expectUnreadDot(page.getByTestId(tid.channelRow(unreadChannel)))

      await gotoAfterUserWsAuth(page, `/c/channels/${backgroundServer}/${forumId}`)
      await expect(page).toHaveURL(`/c/channels/${backgroundServer}/${forumId}`)
      await expectUnreadDot(page.getByTestId(tid.forumSidebarThread(forumChild)), "4px")
      await page.getByRole("button", { name: /^Inbox(?:, \d+ unread)?$/ }).click()
      await expect(page.getByTestId(tid.inboxUnreadChannel(unreadChannel))).toBeVisible()
      await expect(page.getByTestId(tid.inboxUnreadChild(forumChild))).toBeVisible()
      await expect(page.getByTestId(tid.inboxUnreadDm(dmId))).toBeVisible()
      await page.waitForTimeout(500)
      await page.screenshot({
        path: testInfo.outputPath("account-unread-projection-1280.png"),
        fullPage: true,
      })

      await observerGate.block()
      const targetPuts: string[] = []
      page.on("request", (request) => {
        if (
          request.method() === "PUT"
          && new URL(request.url()).pathname === `/api/community/channels/${unreadChannel}/read`
        ) targetPuts.push(request.url())
      })
      await focusInboxDeckCard(page, tid.inboxUnreadCard(unreadChannel))
      await page.getByTestId(tid.inboxUnreadChannel(unreadChannel)).click()
      await expect(page).toHaveURL(`/c/channels/${backgroundServer}/${unreadChannel}`)
      await expect(page.getByText(`Projected channel ${stamp}`, { exact: true })).toBeVisible({
        timeout: 20_000,
      })
      await expect.poll(observerGate.pending).toBeGreaterThan(0)
      await expectNoUnreadDot(page.getByTestId(tid.channelRow(unreadChannel)))
      await page.getByTestId(tid.inboxTrigger).click()
      await expect(page.getByTestId(tid.inboxUnreadChannel(unreadChannel))).toHaveCount(0)
      await expect(page.getByTestId(tid.inboxUnreadChild(forumChild))).toBeVisible()
      await expect(page.getByTestId(tid.inboxUnreadDm(dmId))).toBeVisible()
      await expect(page.getByTestId(tid.inboxTrigger).locator('[data-slot="inbox-unread-indicator"]')).toHaveAttribute("data-count", "2")
      await page.getByTestId(tid.inboxTrigger).click()
      expect(targetPuts).toEqual([])

      const readResponse = page.waitForResponse((response) => (
        response.request().method() === "PUT"
        && new URL(response.url()).pathname === `/api/community/channels/${unreadChannel}/read`
      ))
      await observerGate.release()
      expect((await readResponse).status()).toBe(200)
      expect(targetPuts).toHaveLength(1)

      await page.setViewportSize({ width: 390, height: 844 })
      await gotoAfterUserWsAuth(page, "/c/me")
      await page.getByTestId(tid.inboxTrigger).click()
      await expect(page.getByTestId(tid.inboxUnreadChannel(unreadChannel))).toHaveCount(0)
      await expect(page.getByTestId(tid.inboxUnreadChild(forumChild))).toBeVisible()
      await expect(page.getByTestId(tid.inboxUnreadDm(dmId))).toBeVisible()
      await page.waitForTimeout(500)
      await page.screenshot({
        path: testInfo.outputPath("account-unread-projection-390.png"),
        fullPage: true,
      })

      const snapshot = await (await confirmCommunityFixtureApiResponse(page.request.get(
        "/api/community/users/me/read-state", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS },
      ))).json() as { readStates: Array<{ channelId: string; lastReadSeq: number }> }
      const cursor = (channelId: string) => snapshot.readStates
        .find((row) => row.channelId === channelId)?.lastReadSeq ?? 0
      expect(cursor(unreadChannel)).toBeGreaterThan(beforeCursor(unreadChannel))
      expect(cursor(forumChild)).toBe(beforeCursor(forumChild))
      expect(cursor(dmId)).toBe(beforeCursor(dmId))
    })

    test("a held canonical read-state request does not block channel or child messages", async ({ caseActors, caseResources }) => {
      const actors = await caseActors(["alice", "bob"])
      const { asUser, userId } = actors
      const { memberInfo, seedChannel, seedForumThread, seedJoinServer, seedMessage, seedServer } = actors.seed

      const stamp = Date.now()
      const foregroundServer = await seedServer("alice", `Rail foreground ${stamp}`)
      const foregroundChannel = await seedChannel("alice", foregroundServer, `foreground-${stamp}`)
      await seedJoinServer("alice", "bob", foregroundServer)

      const channelServer = await seedServer("alice", `Rail channel target ${stamp}`)
      const channelId = await seedChannel("alice", channelServer, `channel-${stamp}`)
      await seedJoinServer("alice", "bob", channelServer)
      const childServer = await seedServer("alice", `Rail child target ${stamp}`)
      const forumId = await seedChannel("alice", childServer, `forum-${stamp}`, "forum")
      await seedJoinServer("alice", "bob", childServer)
      const childId = await seedForumThread(
        "bob",
        forumId,
        `Child ${stamp}`,
        `Child participation ${stamp}`,
      )
      const railTriggerServer = await seedServer("alice", `Rail mention trigger ${stamp}`)
      const railTriggerChannel = await seedChannel(
        "alice",
        railTriggerServer,
        `mention-trigger-${stamp}`,
      )
      await seedJoinServer("alice", "bob", railTriggerServer)
      const bobInfo = await memberInfo("alice", railTriggerServer, userId("bob"))
      const channelText = `Rail-independent channel ${stamp}`
      const childText = `Rail-independent child ${stamp}`

      const { context, page } = await asUser("bob")
      await page.setViewportSize({ width: 1280, height: 900 })
      const channelObserverGate = await installReadObserverGate(page, true)
      const childPage = await context.newPage()
      await childPage.setViewportSize({ width: 390, height: 844 })
      const childObserverGate = await installReadObserverGate(childPage, true)
      await Promise.all([
        gotoAfterUserWsAuth(page, `/c/channels/${foregroundServer}/${foregroundChannel}`),
        gotoAfterUserWsAuth(childPage, `/c/channels/${foregroundServer}/${foregroundChannel}`),
      ])
      await Promise.all([
        expect(page.getByTestId(tid.serverIcon(channelServer))).toBeVisible({ timeout: 30_000 }),
        expect(page.getByTestId(tid.serverIcon(childServer))).toBeVisible({ timeout: 30_000 }),
        expect(page.getByTestId(tid.channelComposerShell)).toBeVisible({ timeout: 30_000 }),
        expect(childPage.getByTestId(tid.channelComposerShell)).toBeVisible({ timeout: 30_000 }),
      ])

      const alice = await asUser("alice")
      await gotoAfterUserWsAuth(
        alice.page,
        `/c/channels/${railTriggerServer}/${railTriggerChannel}`,
      )
      const triggerComposer = composerEditable(alice.page)
      await expect(triggerComposer).toBeVisible({ timeout: 30_000 })
      const sendRailMention = async (label: string) => {
        const response = alice.page.waitForResponse((candidate) => (
          candidate.request().method() === "POST"
          && new URL(candidate.url()).pathname
            === `/api/community/channels/${railTriggerChannel}/messages`
        ))
        await triggerComposer.click()
        await triggerComposer.pressSequentially(`@${bobInfo.name.slice(0, 3)}`)
        await alice.page.getByTestId(tid.mentionOption(bobInfo.id)).click()
        await triggerComposer.pressSequentially(` ${label}`)
        await alice.page.keyboard.press("Enter")
        const sent = await response
        expect(sent.status()).toBe(201)
        const body = await sent.json() as { message: { id: string } }
        return body.message.id
      }

      await expectReadbackDoesNotBlockMessages({
        page,
        observerGate: channelObserverGate,
        href: `/c/channels/${channelServer}/${channelId}`,
        channelId,
        latestText: channelText,
        inboxRowTestId: tid.inboxUnreadChannel(channelId),
        triggerUnread: () => seedMessage("alice", channelId, channelText),
        triggerReadback: async () => {
          const messageId = await sendRailMention(`channel readback ${stamp}`)
          expect((await confirmCommunityFixtureApiResponse(page.request.put(`/api/community/channels/${railTriggerChannel}/read`, { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
            data: { lastReadMessageId: messageId },
          }))).status()).toBe(200)
        },
      }, caseResources)

      await gotoAfterUserWsAuth(childPage, "/c/me")
      await expectReadbackDoesNotBlockMessages({
        page: childPage,
        observerGate: childObserverGate,
        href: `/c/channels/${childServer}/${childId}`,
        channelId: childId,
        latestText: childText,
        inboxRowTestId: tid.inboxUnreadChild(childId),
        triggerUnread: () => seedMessage("alice", childId, childText),
        triggerReadback: async () => {
          const messageId = await sendRailMention(`child readback ${stamp}`)
          expect((await confirmCommunityFixtureApiResponse(childPage.request.put(`/api/community/channels/${railTriggerChannel}/read`, { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
            data: { lastReadMessageId: messageId },
          }))).status()).toBe(200)
        },
      }, caseResources)
      await childPage.close()
    })

    test("mark all settles three domains and rolls back only the failed domain", async ({ caseActors }) => {
      const actors = await caseActors(["alice", "bob"])
      const { asUser, userId } = actors
      const { seedChannel, seedDm, seedDmMessage, seedJoinServer, seedMessage, seedServer } = actors.seed

      const stamp = Date.now()
      const serverId = await seedServer("alice", `Projection mark all ${stamp}`)
      const channelId = await seedChannel("alice", serverId, `mark-all-${stamp}`)
      await seedJoinServer("alice", "bob", serverId)
      await seedMessage("alice", channelId, `Channel mark all ${stamp}`)
      const dmId = await seedDm("alice", userId("bob"))
      await seedDmMessage("alice", dmId, `DM mark all ${stamp}`)

      const { page } = await asUser("bob")
      await gotoAfterUserWsAuth(page, "/c/me/friends")
      await page.getByRole("button", { name: /^Inbox(?:, \d+ unread)?$/ }).click()
      await expect(page.getByTestId(tid.inboxUnreadChannel(channelId))).toBeVisible()
      await expect(page.getByTestId(tid.inboxUnreadDm(dmId))).toBeVisible()

      const paths: string[] = []
      page.on("request", (request) => {
        const path = new URL(request.url()).pathname
        if (request.method() === "POST" && path.endsWith("/read-all")) paths.push(path)
      })
      await page.route("**/api/community/users/me/inbox/dms/read-all", async (route) => {
        await route.fulfill(currentCommunityFixtureError("dm read-all unavailable", 503))
      })
      await page.getByRole("button", { name: "Mark all read" }).click()
      await expect.poll(() => paths.length, { timeout: 20_000 }).toBe(3)
      expect([...paths].sort()).toEqual([
        "/api/community/users/me/inbox/dms/read-all",
        "/api/community/users/me/inbox/mentions/read-all",
        "/api/community/users/me/inbox/unreads/read-all",
      ])
      await expect(page.getByTestId(tid.inboxUnreadChannel(channelId))).toHaveCount(0)
      await expect(page.getByTestId(tid.inboxUnreadDm(dmId))).toBeVisible()

      await page.unroute("**/api/community/users/me/inbox/dms/read-all")
      await page.getByRole("button", { name: "Mark all read" }).click()
      await expect(page.getByText("Caught up", { exact: true })).toBeVisible({ timeout: 20_000 })
    })

    test("shows DM unread count badge on Server Rail Home and manages pinned DMs inside the Inbox Pinned tab", async ({ caseActors }) => {
      const actors = await caseActors(["alice", "bob"])
      const { asUser, userId } = actors
      const { seedChannel, seedDm, seedDmMessage, seedJoinServer, seedServer } = actors.seed

      const stamp = Date.now()
      const serverId = await seedServer("alice", `Home rail DM badge ${stamp}`)
      const channelId = await seedChannel("alice", serverId, `general-${stamp}`)
      await seedJoinServer("alice", "bob", serverId)
      const dmId = await seedDm("alice", userId("bob"))

      const { page } = await asUser("bob")
      await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)
      const homeBadge = page.getByTestId(tid.homeRailUnreadBadge)
      await expect(homeBadge).toHaveCount(0)

      const firstDmBody = `Pinned DM preview ${stamp}`
      await seedDmMessage("alice", dmId, firstDmBody)
      await expect(homeBadge).toBeVisible({ timeout: 20_000 })
      const readHomeBadgeDigits = () => homeBadge.evaluate((element) => {
        const flow = element.querySelector("number-flow-react")
        if (!flow?.shadowRoot) return element.textContent?.trim() ?? ""
        const chars = [...flow.shadowRoot.querySelectorAll<HTMLElement>(
          '[part~="integer"] > [part~="digit"]:not([inert]) .digit__num:not([inert])',
        )]
        return chars.map((char) => char.textContent).join("")
      })
      await expect.poll(readHomeBadgeDigits).toBe("1")

      const secondDmBody = `Second DM message ${stamp}`
      await seedDmMessage("alice", dmId, secondDmBody)
      await expect.poll(readHomeBadgeDigits).toBe("2")

      // Pin the DM and inspect it inside the Inbox Pinned tab
      const pinResponse = await page.request.put(`/api/community/users/me/dms/${dmId}/pin`, {
        headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
      })
      expect(pinResponse.status()).toBe(200)

      await page.getByTestId(tid.inboxTrigger).click()
      const pinnedTab = page.getByTestId(tid.inboxTabList).getByRole("tab", { name: /^Pinned/ })
      await expect(pinnedTab).toBeVisible()
      await pinnedTab.click()

      const pinnedRow = page.getByTestId(tid.inboxPinnedRow(dmId))
      await expect(pinnedRow).toBeVisible({ timeout: 20_000 })
      await expect(pinnedRow).toContainText("2")
      await expect(pinnedRow).toContainText("Direct message")

      // Unpin from inside Inbox Pinned tab and verify empty state
      await pinnedRow.hover()
      await page.getByTestId(tid.inboxPinnedUnpin(dmId)).click()
      await expect(pinnedRow).toHaveCount(0)
      await expect(page.getByText("No pinned chats", { exact: true })).toBeVisible()
      await page.keyboard.press("Escape")

      // Verify badge stays visible on mobile list view, then clears when DM is opened
      await page.setViewportSize({ width: 390, height: 844 })
      await page.getByRole("banner").getByRole("button", { name: "Back" }).click()
      await expect(homeBadge).toBeVisible()
      await expect.poll(readHomeBadgeDigits).toBe("2")

      await gotoAfterUserWsAuth(page, `/c/me/${dmId}`)
      await expect(page.getByText(secondDmBody, { exact: true })).toBeVisible({ timeout: 20_000 })
      await page.setViewportSize({ width: 1280, height: 800 })
      await expect(homeBadge).toHaveCount(0, { timeout: 20_000 })
    })
  })
})
