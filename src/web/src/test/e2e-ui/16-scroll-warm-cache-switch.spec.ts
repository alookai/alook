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
  const coldProfile = await seedProfile(actors, coldChannelId, 12, true, "alice")
  initialMessages.release()
  await image.matched
  await expect(alice.page.getByTestId(tid.message(coldProfile.ids.at(-1)!))).toBeVisible({ timeout: 30_000 })
  const desktopSkeletonReport = await finishSkeletonContinuityObserver(alice.page, desktopSkeletonProbe)
  expectSkeletonContinuity(desktopSkeletonReport, "desktop cold text channel switch", {
    minMounts: 1,
    requirePhaseDelay: true,
  })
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
