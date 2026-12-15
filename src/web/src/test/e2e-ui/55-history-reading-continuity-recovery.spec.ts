import { test, expect } from "./_fixtures/case-fixture"
import { composerEditable, gotoAfterUserWsAuth } from "./_fixtures/actions"
import { currentCommunityFixtureError } from "./_fixtures/business-contract"
import { holdNextRequest, waitForCommittedGeometry } from "./_fixtures/message-scroll-characterization"
import { tid } from "./_fixtures/testids"
import {
  bodyOffset,
  enterDmMiddle,
  moveToEdge,
  observePages,
  prepare,
  prepareReadableRetry,
  registerReadingContinuityJourneyTests,
  trace,
} from "./_fixtures/history-reading-continuity"

registerReadingContinuityJourneyTests([
  { kind: "channel", narrow: true, fast: true },
])

test("channel older failure retries in the same window after a held real page", async ({ caseActors }, info) => {
  test.setTimeout(240_000)
  const actors = await caseActors(["alice", "bob"])
  const { page, path, ids, endpoint, channelId, middle } = await prepare(actors, "channel")
  const { receipts } = observePages(actors, page, endpoint)
  const heldCursor = middle.page.olderCursor
  expect(heldCursor).toEqual(expect.any(String))
  const held = await holdNextRequest(actors, page, `**${endpoint}**`, url => url.searchParams.get("cursor") === heldCursor)
  let olderGets = 0
  page.on("request", request => { const url = new URL(request.url()); if (url.pathname === endpoint && url.searchParams.has("cursor")) olderGets++ })
  const middleSeq = middle.messages.find((message) => message.id === ids[150])?.seq ?? 151
  await gotoAfterUserWsAuth(page, `${path}?seq=${middleSeq}`)
  const root = page.getByTestId(tid.messageScroller)
  await expect(root.locator('[data-read-position-ready="true"]')).toBeVisible()
  await trace(actors, page, info, channelId)
  await composerEditable(page).fill("keep older draft")
  await moveToEdge(root, "start")
  expect((await held.matched).searchParams.get("cursor")).toBe(heldCursor)
  await moveToEdge(root, "start")
  await page.waitForTimeout(250)
  expect(olderGets).toBe(1)
  held.release()
  await expect.poll(() => receipts.filter(receipt => receipt.status === 200 && receipt.cursor === heldCursor).length).toBe(1)
  const nextCursor = receipts.find(receipt => receipt.status === 200 && receipt.cursor === heldCursor)!.page!.olderCursor
  expect(nextCursor).toEqual(expect.any(String))
  await expect(root).toHaveAttribute("data-pagination-enabled", "true")
  await held.dispose()
  let fail = true
  await page.route(`**${endpoint}**`, async route => {
    if (fail && new URL(route.request().url()).searchParams.get("cursor") === nextCursor) await route.fulfill(currentCommunityFixtureError("bounded page failure", 503))
    else await route.fallback()
  })
  await moveToEdge(root, "start")
  const retry = page.getByRole("alert").filter({ hasText: "Could not load older messages." }).getByRole("button", { name: "Retry" })
  await expect(retry).toBeVisible()
  await prepareReadableRetry(actors, page, root, retry, info, "older")
  const before = await waitForCommittedGeometry(root)
  const count = olderGets
  await page.waitForTimeout(250)
  expect(olderGets).toBe(count)
  fail = false
  await retry.click()
  await expect.poll(() => receipts.filter(receipt => receipt.status === 200 && receipt.cursor === nextCursor).length).toBe(1)
  expect(receipts.filter(receipt => receipt.status === 200 && [heldCursor, nextCursor].includes(receipt.cursor))).toHaveLength(2)
  await expect(root).toHaveAttribute("data-pagination-enabled", "true")
  expect(olderGets).toBe(count + 1)
  await expect.poll(async () => Math.abs(await bodyOffset(root, before.firstVisibleId!) - before.firstVisibleOffset!)).toBeLessThanOrEqual(1)
  await expect(composerEditable(page)).toHaveText("keep older draft")
})

test("DM newer and present recovery keep readable rows and retire a late present result", async ({ caseActors }, info) => {
  test.setTimeout(240_000)
  const actors = await caseActors(["alice", "bob"])
  const value = await prepare(actors, "dm")
  const { page, ids, endpoint, channelId } = value
  let failNewer = true
  await page.route(`**${endpoint}**`, async route => {
    if (failNewer && new URL(route.request().url()).searchParams.has("since")) await route.fulfill(currentCommunityFixtureError("bounded newer failure", 503))
    else await route.fallback()
  })
  await enterDmMiddle(actors, value)
  const root = page.getByTestId(tid.messageScroller)
  await expect(root.locator('[data-read-position-ready="true"]')).toBeVisible()
  const finishTrace = await trace(actors, page, info, channelId)
  await composerEditable(page).fill("keep DM draft")
  await moveToEdge(root, "end")
  const retry = page.getByRole("alert").filter({ hasText: "Could not load newer messages." }).getByRole("button", { name: "Retry" })
  await expect(retry).toBeVisible()
  await prepareReadableRetry(actors, page, root, retry, info, "newer")
  const before = await waitForCommittedGeometry(root)
  failNewer = false
  await retry.click()
  await expect(retry).toBeHidden()
  await expect(root).toHaveAttribute("data-pagination-enabled", "true")
  await expect.poll(async () => Math.abs(await bodyOffset(root, before.firstVisibleId!) - before.firstVisibleOffset!)).toBeLessThanOrEqual(1)
  let failPresent = true
  let presentGets = 0
  const isNewestMessagesUrl = (url: URL) =>
    url.pathname === endpoint && !url.searchParams.has("entry") && !url.searchParams.has("cursor") && !url.searchParams.has("since") && !url.searchParams.has("anchor")
  page.on("request", request => { const url = new URL(request.url()); if (request.method() === "GET" && isNewestMessagesUrl(url)) presentGets++ })
  await page.route(`**${endpoint}**`, async route => {
    if (route.request().method() === "GET" && isNewestMessagesUrl(new URL(route.request().url()))) {
      if (failPresent) { await route.fulfill(currentCommunityFixtureError("bounded present failure", 503)); return }
    }
    await route.fallback()
  })
  await page.getByTestId(tid.scrollToPresent).click()
  await expect(page.getByRole("button", { name: "Could not load recent messages. Retry" })).toBeVisible()
  await expect(composerEditable(page)).toHaveText("keep DM draft")
  failPresent = false
  const held = await holdNextRequest(actors, page, `**${endpoint}**`, isNewestMessagesUrl)
  await page.getByTestId(tid.scrollToPresent).click()
  await held.matched
  const present = page.getByTestId(tid.scrollToPresent)
  await expect(present).toBeEnabled()
  await expect(present).toHaveAccessibleName(/Jump to present/)
  await expect(present).not.toHaveAttribute("aria-busy", "true")
  await expect(page.getByRole("button", { name: "Loading messages", exact: true })).toHaveCount(0)
  const requestsBefore = presentGets
  await present.click()
  await page.waitForTimeout(250)
  expect(presentGets).toBe(requestsBefore)
  await expect(composerEditable(page)).toHaveText("keep DM draft")
  await finishTrace()
  await page.goto("/c/me", { waitUntil: "commit" })
  held.release()
  await held.dispose()
  await expect(page).toHaveURL(/\/c\/me$/)
  await expect(page.getByTestId(tid.message(ids.at(-1)!))).toHaveCount(0)
})
