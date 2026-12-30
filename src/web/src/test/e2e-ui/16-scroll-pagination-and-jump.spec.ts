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
  // Drive authentic wheel intent alongside scrollTop jumps so useNeighborhoodPageTrigger's
  // bidirectional eviction fence never deadlocks.
  const jumpButton = page.getByRole("button", { name: "Jump to present", exact: true })
  await scroller.hover()
  for (let step = 0; step < 30; step += 1) {
    if (await jumpButton.isVisible().catch(() => false)) break
    await page.mouse.wheel(0, -1200)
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
    await page.mouse.wheel(0, 1600)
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

test("desktop timeline rail previews anchors safely and jumps accurately across tall virtualized history", async ({ caseActors }, testInfo) => {
  test.setTimeout(150_000)

  const actors = await caseActors(["alice", "bob", "carol"])
  const { asUser, sessionCookie } = actors
  const { seedChannel, seedJoinServer, seedMessage, seedServer, seedThread } = actors.seed

  const serverId = await seedServer("alice", `Timeline Nav ${Date.now()}`)
  await seedJoinServer("alice", "bob", serverId)
  await seedJoinServer("alice", "carol", serverId)
  const channelId = await seedChannel("alice", serverId, `timeline-nav-${Date.now()}`)

  const tallBlock = (label: string, lines: number) =>
    `${label}\n${Array.from({ length: lines }, (_, idx) => `${label} paragraph line ${idx + 1} with realistic wrapped discussion copy for virtualized height measurement.`).join("\n")}`
  const codeBlock = (label: string) =>
    `${label}\n\`\`\`ts\nexport function measureTimelineRow(index: number) {\n${Array.from({ length: 10 }, (_, i) => `  const row${i} = \`${label}-\${index + ${i}}\``).join("\n")}\n  return [row0, row9].join("\\n")\n}\n\`\`\``

  await seedMessage("bob", channelId, "Opening standalone chatter from another member that must stay out of the timeline rail.")

  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  )
  const uploadForm = new FormData()
  uploadForm.append("file", new Blob([pngBytes], { type: "image/png" }), "timeline-root.png")
  const uploadRes = await communityFixtureFetch(`${WEB_URL}/api/community/channels/${channelId}/attachments`, {
    method: "POST",
    headers: { Cookie: sessionCookie("bob"), Origin: WEB_URL },
    body: uploadForm,
  })
  expect(uploadRes.status).toBe(200)
  const uploadedAttachment = await uploadRes.json() as { id: string }

  const quoteRootRes = await communityFixtureFetch(`${WEB_URL}/api/community/channels/${channelId}/messages`, {
    method: "POST",
    headers: {
      Cookie: sessionCookie("bob"),
      "Content-Type": "application/json",
      Origin: WEB_URL,
    },
    body: JSON.stringify({
      content: "Timeline root proposal: verify accurate virtualized jumping and safe image-bearing hover previews.",
      attachments: [uploadedAttachment.id],
    }),
  })
  expect(quoteRootRes.status).toBe(201)
  const quoteRootId = (await quoteRootRes.json() as { message: { id: string } }).message.id

  const quoteReplyBId = await seedMessage(
    "carol",
    channelId,
    tallBlock("First inline quote reply with tall body", 12),
    { replyToId: quoteRootId },
  )
  const quoteReplyCId = await seedMessage(
    "alice",
    channelId,
    "Second-hop reply confirming root tick stays active across nested descendants.",
    { replyToId: quoteReplyBId },
  )

  for (let i = 1; i <= 14; i += 1) {
    const author = i % 2 === 0 ? "bob" : "carol"
    const body = i % 3 === 0 ? codeBlock(`Upper code filler ${i}`) : tallBlock(`Upper filler ${i}`, 16 + (i % 6))
    await seedMessage(author, channelId, body)
  }

  const threadRootId = await seedMessage(
    "carol",
    channelId,
    "Middle side-thread root tracking virtualized scroll accuracy across tall unmeasured history.",
  )
  const threadChannelId = await seedThread("carol", threadRootId, "Scroll precision thread")
  await seedMessage("bob", threadChannelId, "First side-thread reply inside the split discussion.")
  await seedMessage("alice", threadChannelId, "Second side-thread reply confirming unified count.")

  for (let i = 1; i <= 11; i += 1) {
    const author = i % 2 === 0 ? "carol" : "bob"
    const body = i % 4 === 0 ? codeBlock(`Middle code filler ${i}`) : tallBlock(`Middle filler ${i}`, 16 + (i % 5))
    await seedMessage(author, channelId, body)
  }

  const viewerRootId = await seedMessage(
    "alice",
    channelId,
    "Viewer standalone note with zero replies that earns a tick and omits the preview footer.",
  )

  let tailMessageId = ""
  for (let i = 1; i <= 11; i += 1) {
    const author = i % 2 === 0 ? "bob" : "carol"
    const body = i % 3 === 0 ? codeBlock(`Tail code filler ${i}`) : tallBlock(`Tail filler ${i}`, 16 + (i % 5))
    tailMessageId = await seedMessage(author, channelId, body)
  }

  const { page } = await asUser("alice")
  await page.setViewportSize(VIEWPORT)
  await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)

  const scroller = page.getByTestId(tid.messageScroller)
  await expect(scroller.getByTestId(tid.message(tailMessageId))).toBeVisible({ timeout: 30_000 })
  await waitForCommittedGeometry(scroller)

  const initialMetrics = await scroller.evaluate((el) => ({
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
    scrollTop: el.scrollTop,
  }))
  expect(initialMetrics.scrollHeight).toBeGreaterThan(initialMetrics.clientHeight * 6)

  const rail = page.locator('[data-slot="message-timeline-rail"]')
  const ticks = rail.locator('[data-slot="timeline-tick"]')
  await expect(rail).toBeVisible({ timeout: 15_000 })
  await expect(ticks).toHaveCount(3)
  expect(await ticks.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-timeline-anchor-id")))).toEqual([
    quoteRootId,
    threadRootId,
    viewerRootId,
  ])

  const previewCard = page.locator('[data-slot="timeline-preview-card"]')

  const quoteTick = rail.locator(`[data-slot="timeline-tick"][data-timeline-anchor-id="${quoteRootId}"]`)
  await quoteTick.hover()
  await expect(previewCard).toBeVisible()
  await expect(previewCard).toHaveAttribute("data-timeline-preview-id", quoteRootId)
  await expect(previewCard).toContainText("Timeline root proposal")
  // Option A1: short 2-reply quote chain renders both clickable replies inline with zero "earlier" bar
  const quoteReplies = previewCard.locator('[data-slot="timeline-preview-reply-button"]')
  await expect(quoteReplies).toHaveCount(2)
  await expect(quoteReplies.nth(0)).toContainText("First inline quote reply with tall body")
  await expect(quoteReplies.nth(1)).toContainText("Second-hop reply confirming root tick stays active")
  await expect(previewCard.locator('[data-slot="timeline-preview-participants"]')).toHaveCount(0)
  await expect(previewCard.locator("iframe")).toHaveCount(0)
  await expect(previewCard.getByTestId(tid.messageImage(quoteRootId, 0))).toHaveCount(0)
  expect(await quoteReplies.locator('[data-slot="avatar"]').count()).toBe(2)

  // Clicking a tail reply inside the hover preview jumps directly to that reply while keeping root tick active
  await quoteReplies.nth(1).click()
  await expect(previewCard).toHaveCount(0)
  await expect(scroller.getByTestId(tid.message(quoteReplyCId))).toBeVisible({ timeout: 15_000 })
  await expect(quoteTick).toHaveAttribute("data-active", "true")

  const threadTick = rail.locator(`[data-slot="timeline-tick"][data-timeline-anchor-id="${threadRootId}"]`)
  await threadTick.hover()
  await expect(previewCard).toHaveAttribute("data-timeline-preview-id", threadRootId)
  await expect(previewCard.locator('[data-slot="timeline-preview-participants"]')).toContainText("2 replies")
  await expect(previewCard.locator('[data-slot="timeline-preview-thread-title"]')).toContainText("Scroll precision thread")
  await expect(previewCard.locator('[data-slot="timeline-preview-thread-title"] svg')).toHaveCount(1)

  const viewerTick = rail.locator(`[data-slot="timeline-tick"][data-timeline-anchor-id="${viewerRootId}"]`)
  await viewerTick.hover()
  await expect(previewCard).toHaveAttribute("data-timeline-preview-id", viewerRootId)
  await expect(previewCard).toContainText("Viewer standalone note with zero replies")
  await expect(previewCard.locator('[data-slot="timeline-preview-participants"]')).toHaveCount(0)

  const waitForScrollSettled = async () => {
    await scroller.evaluate(
      (el) =>
        new Promise<void>((resolve) => {
          let prev = el.scrollTop
          let stableFrames = 0
          let frames = 0
          const tick = () => {
            frames += 1
            if (Math.abs(el.scrollTop - prev) <= 0.5) stableFrames += 1
            else stableFrames = 0
            prev = el.scrollTop
            if (stableFrames >= 8 || frames >= 150) resolve()
            else window.requestAnimationFrame(tick)
          }
          window.requestAnimationFrame(tick)
        }),
    )
  }

  const clickTickAndVerifyLanding = async (anchorId: string, label: string) => {
    const tick = rail.locator(`[data-slot="timeline-tick"][data-timeline-anchor-id="${anchorId}"]`)
    await tick.hover()
    await expect(previewCard).toHaveAttribute("data-timeline-preview-id", anchorId)
    await tick.click()
    await expect(previewCard).toHaveCount(0)

    const target = scroller.getByTestId(tid.message(anchorId))
    await expect(target).toBeVisible({ timeout: 15_000 })
    await waitForScrollSettled()

    const landing = await scroller.evaluate((el, id) => {
      const msg = el.querySelector<HTMLElement>(`[data-msg-id="${id}"]`)
      if (!msg) return null
      const sRect = el.getBoundingClientRect()
      const mRect = msg.getBoundingClientRect()
      const occlusion = Number(el.dataset.composerOcclusion ?? 0)
      const visibleBottom = sRect.bottom - occlusion
      const viewportCenter = sRect.top + (visibleBottom - sRect.top) / 2
      const msgCenter = mRect.top + mRect.height / 2
      const highlighted = Boolean(
        msg.matches('[data-msg-active-bg="true"]')
        || msg.closest('[data-msg-active-bg="true"]')
        || msg.querySelector('[data-msg-active-bg="true"]'),
      )
      return {
        scrollTop: Math.round(el.scrollTop),
        maxScroll: Math.round(Math.max(0, el.scrollHeight - el.clientHeight)),
        targetTop: Number(mRect.top.toFixed(1)),
        targetBottom: Number(mRect.bottom.toFixed(1)),
        targetHeight: Number(mRect.height.toFixed(1)),
        scrollerTop: Number(sRect.top.toFixed(1)),
        visibleBottom: Number(visibleBottom.toFixed(1)),
        centerDeltaPx: Number((msgCenter - viewportCenter).toFixed(1)),
        highlighted,
      }
    }, anchorId)

    expect(landing, `${label}: target message should be mounted`).not.toBeNull()
    expect(landing!.targetTop, `${label}: target top inside viewport`).toBeGreaterThanOrEqual(landing!.scrollerTop - 2)
    expect(landing!.targetBottom, `${label}: target bottom above composer`).toBeLessThanOrEqual(landing!.visibleBottom + 2)
    const clampedAtEdge = landing!.scrollTop <= 4 || landing!.maxScroll - landing!.scrollTop <= 4
    if (!clampedAtEdge) {
      expect(Math.abs(landing!.centerDeltaPx), `${label}: centered within tolerance`).toBeLessThanOrEqual(24)
    }
    expect(landing!.highlighted, `${label}: jump highlight active`).toBe(true)
    await expect(tick).toHaveAttribute("data-active", "true")
    return landing!
  }

  const quoteLanding = await clickTickAndVerifyLanding(quoteRootId, "bottom-to-top quote chain root")

  await scroller.hover()
  const replyC = scroller.getByTestId(tid.message(quoteReplyCId))
  await expect(replyC).toBeVisible({ timeout: 10_000 })
  await page.mouse.wheel(0, 320)
  await waitForScrollSettled()
  await expect(quoteTick).toHaveAttribute("data-active", "true", { timeout: 5_000 })

  const threadLanding = await clickTickAndVerifyLanding(threadRootId, "top-to-middle side-thread root")
  const viewerLanding = await clickTickAndVerifyLanding(viewerRootId, "middle-to-lower viewer standalone")

  await testInfo.attach("desktop-timeline-landing-metrics", {
    contentType: "application/json",
    body: JSON.stringify({ initialMetrics, quoteLanding, threadLanding, viewerLanding }, null, 2),
  })

  await page.setViewportSize({ width: 480, height: 800 })
  await expect(rail).toHaveCount(0)
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(rail).toHaveCount(0)
  await page.setViewportSize(VIEWPORT)
  await expect(rail).toBeVisible({ timeout: 15_000 })
  await expect(ticks).toHaveCount(3)
})
