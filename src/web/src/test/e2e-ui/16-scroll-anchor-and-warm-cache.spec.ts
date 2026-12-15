import { test, expect } from "./_fixtures/case-fixture"
import {
  createScrollTraceIdentity,
} from "./_fixtures/scroll-trace"
import {
  VIEWPORT,
  readScrollEntry,
} from "./_fixtures/message-scroll-characterization"
import { tid } from "./_fixtures/testids"

import { expectAnchorPreserved, holdNextPage, moveToEdge, prepareCase, readMessageOffset, waitForStableGeometry } from "./16-scroll-pagination.helpers"

test("older and newer pages preserve a real-message anchor and do not replay", async ({ caseActors, caseResources }, testInfo) => {
  test.setTimeout(180_000)

  const actors = await caseActors(["alice", "bob"])
  const { asUser } = actors
  const { seedChannel, seedJoinServer, seedMessage, seedServer } = actors.seed
  const { setReadCheckpoint } = await prepareCase(actors)

  const stamp = Date.now()
  const serverId = await seedServer("alice", `Pagination anchor ${stamp}`)
  await seedJoinServer("alice", "bob", serverId)
  const channelId = await seedChannel("alice", serverId, `pagination-anchor-${stamp}`)
  const ids: string[] = []
  for (let index = 0; index < 130; index += 1) {
    const variable = index % 5 === 0
      ? Array.from({ length: 10 }, (_, line) => `row ${index} variable ${line} ${"x".repeat(line * 3)}`).join("\n")
      : `row ${index}`
    ids.push(await seedMessage(index <= 64 ? "alice" : "bob", channelId, variable))
  }
  await setReadCheckpoint(channelId, ids[64])

  const window = await readScrollEntry(actors, channelId, ids[65])
  expect(window.page.olderCursor).toEqual(expect.any(String))
  expect(window.page.newerCursor).toEqual(expect.any(String))
  const olderUser = await asUser("alice")
  await olderUser.page.setViewportSize(VIEWPORT)
  const olderRequests: string[] = []
  olderUser.page.on("request", (request) => {
    const url = new URL(request.url())
    if (url.pathname.endsWith(`/channels/${channelId}/messages`) && url.searchParams.has("cursor")) {
      olderRequests.push(url.search)
    }
  })
  const anchorSeq = window.messages.find((message) => message.id === ids[65])?.seq ?? 66
  const olderPage = await holdNextPage(olderUser.page, channelId, "cursor", caseResources, window.page.olderCursor!)
  await olderUser.page.goto(`/c/channels/${serverId}/${channelId}?seq=${anchorSeq}`, { waitUntil: "commit" })
  await expect(olderUser.page.getByTestId(tid.message(ids[65]))).toBeInViewport({ timeout: 30_000 })
  await expect(olderUser.page.getByTestId(tid.messageScroller).locator('[data-message-list-content][data-read-position-ready="true"][data-initial-position-phase="revealed"]')).toBeVisible()
  await moveToEdge(olderUser.page, "start")
  await olderPage.matched
  const olderBefore = await waitForStableGeometry(olderUser.page)
  olderPage.release()
  await expect(olderUser.page.getByText("Loading older messages…", { exact: true })).toHaveCount(0)
  const olderAfter = await waitForStableGeometry(olderUser.page)
  const olderRetainedOffset = await readMessageOffset(olderUser.page, olderBefore.firstVisibleId!)
  await olderPage.dispose()

  await setReadCheckpoint(channelId, ids[64])
  const newerUser = await asUser("alice")
  await newerUser.page.setViewportSize(VIEWPORT)
  const newerRequests: string[] = []
  newerUser.page.on("request", (request) => {
    const url = new URL(request.url())
    if (url.pathname.endsWith(`/channels/${channelId}/messages`) && url.searchParams.has("since")) {
      newerRequests.push(url.search)
    }
  })
  const newerPage = await holdNextPage(newerUser.page, channelId, "since", caseResources, window.page.newerCursor!)
  await newerUser.page.goto(`/c/channels/${serverId}/${channelId}?seq=${anchorSeq}`, { waitUntil: "commit" })
  await expect(newerUser.page.getByTestId(tid.message(ids[65]))).toBeInViewport({ timeout: 30_000 })
  await expect(newerUser.page.getByTestId(tid.messageScroller).locator('[data-message-list-content][data-read-position-ready="true"][data-initial-position-phase="revealed"]')).toBeVisible()
  await moveToEdge(newerUser.page, "end")
  await newerPage.matched
  const newerBefore = await waitForStableGeometry(newerUser.page)
  newerPage.release()
  await expect(newerUser.page.getByText("Loading newer messages…", { exact: true })).toHaveCount(0)
  const newerAfter = await waitForStableGeometry(newerUser.page)
  const newerRetainedOffset = await readMessageOffset(newerUser.page, newerBefore.firstVisibleId!)
  await newerPage.dispose()

  await testInfo.attach("pagination-anchor-trajectory.json", {
    body: JSON.stringify({
      sourceSha: createScrollTraceIdentity({ account: actors.userId("alice"), channel: channelId, viewport: VIEWPORT }).sourceSha,
      older: { before: olderBefore, after: olderAfter, retainedOffset: olderRetainedOffset, requests: olderRequests },
      newer: { before: newerBefore, after: newerAfter, retainedOffset: newerRetainedOffset, requests: newerRequests },
    }, null, 2),
    contentType: "application/json",
  })

  expect(new URLSearchParams(olderRequests[0]).get("cursor")).toBe(window.page.olderCursor)
  expect(new URLSearchParams(newerRequests[0]).get("since")).toBe(window.page.newerCursor)
  expect(olderRequests).toHaveLength(1)
  expect(newerRequests).toHaveLength(1)
  expectAnchorPreserved(olderBefore, olderRetainedOffset, "older prepend")
  expectAnchorPreserved(newerBefore, newerRetainedOffset, "newer append")
})
