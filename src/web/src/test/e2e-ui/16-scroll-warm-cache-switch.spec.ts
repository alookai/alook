import { test, expect } from "./_fixtures/case-fixture"
import {
  beginScrollTraceAnalysis,
  endScrollTraceAnalysis,
  installScrollTrace,
  installScrollTraceInCurrentDocument,
  markScrollTrace,
  scrollTraceSelfTest,
  startScrollTrace,
} from "./_fixtures/scroll-trace"
import {
  VIEWPORT,
  expectSkeletonTailGeometry,
  finishAndAttach,
  holdNextRequest,
  identity,
  seedProfile,
  seedScrollCase,
  tracedAsUser,
} from "./_fixtures/message-scroll-characterization"
import { tid } from "./_fixtures/testids"
import { proxyCommunityWebSockets } from "./_fixtures/community-ws-proxy"
import {
  expectSkeletonContinuity,
  finishSkeletonContinuityObserver,
  startSkeletonContinuityObserver,
} from "./_fixtures/skeleton-continuity-observer"


test("cold skeleton geometry, async image load, and warm cache channel switch remain observable", async ({ caseActors }, testInfo) => {
  test.setTimeout(120_000)
  const actors = await caseActors(["alice", "bob", "carol"])
  const asUser = tracedAsUser(actors)
  const { serverId, coldChannelId, upwardChannelId } = await seedScrollCase(actors, { loadingCount: 24 })

  const alice = await asUser("alice")
  await alice.page.setViewportSize(VIEWPORT)
  await installScrollTrace(alice.page)
  const initialMessages = await holdNextRequest(
    actors,
    alice.page,
    `**/api/community/channels/${coldChannelId}/messages**`,
    () => true,
  )
  const image = await holdNextRequest(
    actors,
    alice.page,
    "**/icon-512.png?scroll-trace=1",
    () => true,
  )
  await alice.page.goto(`/c/channels/${serverId}`, { waitUntil: "commit" })
  const desktopColdRow = alice.page.getByTestId(tid.channelRow(coldChannelId))
  await expect(desktopColdRow).toBeVisible({ timeout: 20_000 })
  const desktopSkeletonProbe = await startSkeletonContinuityObserver(alice.page, {
    scrollerSelector: `[data-testid="${tid.messageScroller}"]`,
  })
  await desktopColdRow.click()
  const initialUrl = await initialMessages.matched
  expect(initialUrl.searchParams.has("anchor")).toBe(false)
  const scroller = alice.page.getByTestId(tid.messageScroller)
  await expect(scroller.locator('[data-slot="skeleton"]').first()).toBeVisible({ timeout: 20_000 })
  await expectSkeletonTailGeometry(alice.page, 1280, "desktop cold skeleton")
  const selfTest = await scrollTraceSelfTest(alice.page)
  expect(selfTest).toMatchObject({
    getterValue: 7,
    methodValue: 8,
    setterError: "RangeError",
    methodError: "RangeError",
    receiverPreserved: true,
    restored: true,
    unsupportedUntouched: true,
  })
  await startScrollTrace(alice.page, {
    scenario: "cold-load-and-async-row",
    identity: identity(coldChannelId),
  })
  await beginScrollTraceAnalysis(alice.page, "cold-load-and-async-row", {
    dataTransitionSource: "initial-cold",
  })
  await markScrollTrace(alice.page, "cold-request-held", { dataTransitionSource: "initial-cold" })
  const desktopSkeletonReport = await finishSkeletonContinuityObserver(alice.page, desktopSkeletonProbe)
  expectSkeletonContinuity(desktopSkeletonReport, "desktop cold text channel switch", {
    minMounts: 1,
    requirePhaseDelay: true,
  })
  const coldProfile = await seedProfile(actors, coldChannelId, 12, true, "alice")
  initialMessages.release()
  await image.matched
  await expect(alice.page.getByTestId(tid.message(coldProfile.ids.at(-1)!))).toBeVisible({ timeout: 30_000 })
  await markScrollTrace(alice.page, "async-image-release", {
    detail: { position: "tail", asset: "local-fixture" },
  })
  image.release()
  await expect(alice.page.getByTestId(tid.message(coldProfile.ids.at(-1)!)).locator("img")).toBeVisible()
  await endScrollTraceAnalysis(alice.page, "cold-load-and-async-row")
  const cold = await finishAndAttach(alice.page, testInfo)
  expect(cold.frames.some((frame) => frame.loaders.top.mounted || frame.rows.length === 0)).toBe(true)
  await initialMessages.dispose()
  await image.dispose()

  const mobile = await asUser("alice")
  await mobile.page.setViewportSize({ width: 390, height: 844 })
  const mobileInitialMessages = await holdNextRequest(
    actors,
    mobile.page,
    `**/api/community/channels/${coldChannelId}/messages**`,
    () => true,
  )
  await mobile.page.goto(`/c/channels/${serverId}`, { waitUntil: "commit" })
  const mobileColdRow = mobile.page.getByTestId(tid.channelRow(coldChannelId))
  await expect(mobileColdRow).toBeVisible({ timeout: 20_000 })
  const mobileSkeletonProbe = await startSkeletonContinuityObserver(mobile.page, {
    scrollerSelector: `[data-testid="${tid.messageScroller}"]`,
  })
  await mobileColdRow.click()
  await mobileInitialMessages.matched
  await expect(mobile.page.getByTestId(tid.messageScroller)
    .locator('[data-slot="skeleton"]').first()).toBeVisible({ timeout: 20_000 })
  await expectSkeletonTailGeometry(mobile.page, 390, "mobile cold skeleton")
  mobileInitialMessages.release()
  await expect(mobile.page.getByTestId(tid.message(coldProfile.ids.at(-1)!)))
    .toBeVisible({ timeout: 30_000 })
  const mobileSkeletonReport = await finishSkeletonContinuityObserver(mobile.page, mobileSkeletonProbe)
  expectSkeletonContinuity(mobileSkeletonReport, "mobile cold text channel switch", {
    minMounts: 1,
    requirePhaseDelay: true,
  })
  await mobileInitialMessages.dispose()

  await installScrollTraceInCurrentDocument(alice.page)
  await alice.page.getByTestId(tid.channelRow(upwardChannelId)).click()
  await alice.page.waitForURL(new RegExp(upwardChannelId), { waitUntil: "commit" })
  await expect(alice.page.getByTestId(tid.messageScroller)).toBeVisible()
  const warmRequest = await holdNextRequest(
    actors,
    alice.page,
    `**/api/community/channels/${coldChannelId}/messages**`,
    () => true,
    { required: false },
  )
  await alice.page.getByTestId(tid.channelRow(coldChannelId)).click()
  await alice.page.waitForURL(new RegExp(coldChannelId), { waitUntil: "commit" })
  await expect(alice.page.getByTestId(tid.message(coldProfile.ids.at(-1)!))).toBeVisible({ timeout: 20_000 })
  await startScrollTrace(alice.page, {
    scenario: "warm-cache-reuse",
    identity: identity(coldChannelId),
    estimatedSizes: coldProfile.estimates,
  })
  await beginScrollTraceAnalysis(alice.page, "warm-cache-reuse", {
    dataTransitionSource: "initial-cache",
  })
  await markScrollTrace(alice.page, "cached-rows-painted", {
    dataTransitionSource: "initial-cache",
    detail: { renderedBeforeRelease: true, revalidationMatched: warmRequest.hasMatched() },
  })
  warmRequest.release()
  await endScrollTraceAnalysis(alice.page, "warm-cache-reuse")
  await finishAndAttach(alice.page, testInfo)
  await warmRequest.dispose()
})

test("warm-cached stale tail with delayed +40 entry, cursor inversion, and shrink-then-grow stays pinned at latest without regressing ?seq= or upward scroll", async ({ caseActors }) => {
  test.setTimeout(120_000)
  const actors = await caseActors(["alice", "bob", "carol"])
  const asUser = tracedAsUser(actors)
  const { serverId, coldChannelId: warmChannelId, upwardChannelId: otherChannelId } = await seedScrollCase(actors, { loadingCount: 25 })
  const initialProfile = await seedProfile(actors, warmChannelId, 25)
  const staleTailId = initialProfile.ids.at(-1)!

  const alice = await asUser("alice")
  await alice.page.setViewportSize(VIEWPORT)
  let dropWarmChannelWs = false
  const wsProxy = await proxyCommunityWebSockets(alice.page.context(), {
    decide: (frame) => (
      dropWarmChannelWs
      && (frame.channelId === warmChannelId || frame.events?.some((ev) => ev.channelId === warmChannelId))
        ? "drop"
        : "forward"
    ),
  })
  await alice.page.goto(`/c/channels/${serverId}/${warmChannelId}`, { waitUntil: "commit" })
  const scroller = alice.page.getByTestId(tid.messageScroller)
  await expect(alice.page.getByTestId(tid.message(staleTailId))).toBeVisible({ timeout: 30_000 })
  await expect(scroller.locator("[data-message-list-content]")).toHaveAttribute(
    "data-read-position-ready",
    "true",
    { timeout: 20_000 },
  )

  // Switch away so warmChannelId stays warm in React Query + height cache, then drop WS frames to keep its cache stale.
  await alice.page.getByTestId(tid.channelRow(otherChannelId)).click()
  await alice.page.waitForURL(new RegExp(otherChannelId), { waitUntil: "commit" })
  await expect(scroller).toBeVisible({ timeout: 20_000 })
  await expect(scroller.locator("[data-message-list-content]")).toHaveAttribute(
    "data-read-position-ready",
    "true",
    { timeout: 20_000 },
  )
  dropWarmChannelWs = true

  // Hold ?entry=1 so the stale warm cache paints & settles first, then deliver +40 with a tail cursor inversion.
  // Also block background prefetches/refetches (e.g. idle inbox warmup) while dropWarmChannelWs is active
  // so Alice's cached warmChannelId stays deterministically stale at seq 25 until the switch.
  let releaseEntry!: () => void
  const entryGate = new Promise<void>((resolve) => { releaseEntry = resolve })
  let entryMatched!: () => void
  const matchedEntry = new Promise<void>((resolve) => { entryMatched = resolve })
  let entryMatchTimer: ReturnType<typeof setTimeout> | undefined
  let intercepted = false
  let allowEntryIntercept = false
  let disposed = false
  const routePattern = `**/api/community/channels/${warmChannelId}/messages**`
  const routeHandler = async (route: import("@playwright/test").Route) => {
    const url = new URL(route.request().url())
    if (dropWarmChannelWs && (!allowEntryIntercept || url.searchParams.get("entry") !== "1")) {
      await route.abort()
      return
    }
    if (allowEntryIntercept && !intercepted && url.searchParams.get("entry") === "1") {
      intercepted = true
      entryMatched()
      await entryGate
      if (disposed || alice.page.isClosed()) return
      try {
        const response = await route.fetch()
        if (disposed || alice.page.isClosed()) return
        const json = await response.json() as { messages?: Array<{ id: string; createdAt: string }> }
        if (Array.isArray(json.messages) && json.messages.length >= 2) {
          const prev = json.messages[json.messages.length - 2]!
          const last = json.messages[json.messages.length - 1]!
          if (prev.id > last.id) {
            prev.createdAt = last.createdAt
          } else {
            prev.createdAt = new Date(Date.parse(last.createdAt) + 1).toISOString()
          }
        }
        await route.fulfill({ response, json })
      } catch {
        // Ignore teardown disposal when the page closes while an intercepted response is in flight.
      }
      return
    }
    await route.continue()
  }
  await alice.page.route(routePattern, routeHandler)
  actors.onCleanup(async () => {
    disposed = true
    if (entryMatchTimer) clearTimeout(entryMatchTimer)
    entryMatchTimer = undefined
    releaseEntry()
    if (!alice.page.isClosed()) await alice.page.unroute(routePattern, routeHandler)
  })

  // Seed 40 new messages while Alice's cached warmChannelId stays stale at seq 25.
  const newerProfile = await seedProfile(actors, warmChannelId, 40)
  const latestId = newerProfile.ids.at(-1)!

  // Trigger a brief WS reconnect while away so disconnectEpoch advances (0 -> 1) and
  // conversationEntryOptions.staleTime deterministically evaluates to 0 on re-entry.
  await expect.poll(
    () => wsProxy.connectionFrames.some((frame) =>
      frame.direction === "server-to-client" && frame.type === "auth.ok",
    ),
    { timeout: 20_000 },
  ).toBe(true)
  const connectionBaseline = wsProxy.connectionCount()
  await wsProxy.disconnect()
  await expect.poll(
    () => wsProxy.connectionFrames.some((frame) =>
      frame.connectionId > connectionBaseline
      && frame.direction === "server-to-client"
      && frame.type === "auth.ok",
    ),
    { timeout: 20_000 },
  ).toBe(true)
  allowEntryIntercept = true

  await alice.page.getByTestId(tid.channelRow(warmChannelId)).click()
  await alice.page.waitForURL(new RegExp(warmChannelId), { waitUntil: "commit" })
  await new Promise<void>((resolve, reject) => {
    entryMatchTimer = setTimeout(
      () => reject(new Error(`warm-cache ?entry=1 request did not fire for ${warmChannelId} within 20s`)),
      20_000,
    )
    void matchedEntry.then(() => {
      if (entryMatchTimer) clearTimeout(entryMatchTimer)
      entryMatchTimer = undefined
      resolve()
    })
  })
  await expect(alice.page.getByTestId(tid.message(staleTailId))).toBeVisible({ timeout: 20_000 })

  // Trigger a real DOM shrink on a rendered message row right before ?entry=1 grows by +40 messages.
  await scroller.evaluate((element) => {
    const rows = element.querySelectorAll<HTMLElement>("[data-msg-id]")
    const target = rows[Math.max(0, rows.length - 2)]
    if (target) {
      target.style.height = "20px"
      target.style.overflow = "hidden"
    }
  })
  dropWarmChannelWs = false
  releaseEntry()

  await expect(alice.page.getByTestId(tid.message(latestId))).toBeVisible({ timeout: 30_000 })
  await expect.poll(
    () => scroller.evaluate((element) => {
      const root = element as HTMLElement
      const rootRect = root.getBoundingClientRect()
      const occlusion = Number(root.dataset.composerOcclusion ?? 0)
      const bottomLimit = rootRect.bottom - occlusion - 1
      let lastVisibleId: string | null = null
      for (const row of root.querySelectorAll<HTMLElement>("[data-msg-id]")) {
        const rect = row.getBoundingClientRect()
        if (rect.bottom > rootRect.top + 1 && rect.top < bottomLimit) {
          lastVisibleId = row.dataset.msgId ?? null
        }
      }
      const content = root.querySelector<HTMLElement>("[data-message-list-content]")
      return {
        distanceToEnd: Math.max(0, root.scrollHeight - root.clientHeight - root.scrollTop),
        lastVisibleId,
        followingTail: content?.getAttribute("data-following-tail"),
        readReady: content?.getAttribute("data-read-position-ready"),
      }
    }),
    { timeout: 20_000 },
  ).toMatchObject({
    lastVisibleId: latestId,
    followingTail: "true",
    readReady: "true",
  })
  const tailCheck = await scroller.evaluate((el, id) => {
    const root = el as HTMLElement
    const rootRect = root.getBoundingClientRect()
    const occlusion = Number(root.dataset.composerOcclusion ?? 0)
    const msgRect = root.querySelector<HTMLElement>(`[data-msg-id="${id}"]`)?.getBoundingClientRect() ?? null
    return {
      tailDistance: Math.max(0, root.scrollHeight - root.clientHeight - root.scrollTop),
      msgBottom: msgRect?.bottom ?? null,
      readableBottom: rootRect.bottom - occlusion,
    }
  }, latestId)
  expect(tailCheck.tailDistance).toBeLessThanOrEqual(2)
  expect(tailCheck.msgBottom).not.toBeNull()
  expect(tailCheck.msgBottom!).toBeLessThanOrEqual(tailCheck.readableBottom + 2)

  // Regression guard 1: intentional upward scroll must detach and stay away from bottom.
  const box = (await scroller.boundingBox())!
  await alice.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await alice.page.mouse.wheel(0, -1200)
  await expect(scroller.locator("[data-message-list-content]")).toHaveAttribute("data-following-tail", "false", { timeout: 10_000 })
  const detachedDistance = await scroller.evaluate((el) => Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop))
  expect(detachedDistance).toBeGreaterThan(200)

  // Regression guard 2: explicit ?seq=10 deep-link jump must land on seq 10 and stay away from tail.
  const seq10Id = initialProfile.ids[9]!
  await alice.page.goto(`/c/channels/${serverId}/${warmChannelId}?seq=10`, { waitUntil: "commit" })
  await expect(alice.page.getByTestId(tid.message(seq10Id))).toBeVisible({ timeout: 30_000 })
  const seqDistance = await scroller.evaluate((el) => Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop))
  expect(seqDistance).toBeGreaterThan(200)
})
