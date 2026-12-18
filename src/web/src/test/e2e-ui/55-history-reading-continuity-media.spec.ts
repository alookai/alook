import { CommunityConversationEntryReadSchema } from "@alook/shared"
import { test, expect } from "./_fixtures/case-fixture"
import { composerEditable, gotoAfterUserWsAuth } from "./_fixtures/actions"
import { communityFixtureFetch, confirmCommunityFixtureApiResponse, CURRENT_COMMUNITY_FIXTURE_HEADERS } from "./_fixtures/business-contract"
import { proxyCommunityWebSockets, communityFrameEvents } from "./_fixtures/community-ws-proxy"
import { markScrollTrace } from "./_fixtures/scroll-trace"
import { holdNextRequest, seedResizableHtmlPreview, waitForCommittedGeometry, waitForStableTail } from "./_fixtures/message-scroll-characterization"
import { tid } from "./_fixtures/testids"
import { WEB_URL } from "./_setup/paths"
import {
  bodyOffset,
  expectedHtmlPreviewHeight,
  lateNewGeometry,
  moveToEdge,
  prepare,
  trace,
} from "./_fixtures/history-reading-continuity"

test("history preserves real HTML body geometry while an older receipt is pending", async ({ caseActors }, info) => {
  test.setTimeout(240_000)
  const actors = await caseActors(["alice", "bob"])
  const { page, path, ids, endpoint, channelId, preview, middle } = await prepare(actors, "channel", true, { measuredResize: true })
  expect(preview).toBeDefined()
  const held = await holdNextRequest(actors, page, `**${endpoint}**`, url => url.searchParams.get("cursor") === middle.page.olderCursor)
  const middleSeq = middle.messages.find((message) => message.id === ids[150])?.seq ?? 151
  await gotoAfterUserWsAuth(page, `${path}?seq=${middleSeq}`)
  const root = page.getByTestId(tid.messageScroller)
  await expect(root.locator('[data-read-position-ready="true"]')).toBeVisible()
  await trace(actors, page, info, channelId)
  await composerEditable(page).fill("keep HTML draft")
  await moveToEdge(root, "start")
  await held.matched
  await root.evaluate(element => {
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: 500, bubbles: true }))
    element.scrollTop = (element.scrollHeight - element.clientHeight) / 2
    element.dispatchEvent(new Event("scroll"))
  })
  await expect(page.getByTestId(tid.message(ids[150]))).toBeAttached()
  await root.evaluate((element, id) => {
    const body = element.querySelector<HTMLElement>(`[data-msg-id="${id}"]`)
    if (!body) throw new Error("The existing middle body must remain mounted")
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, bubbles: true }))
    element.scrollTop += body.getBoundingClientRect().top - element.getBoundingClientRect().top
    element.dispatchEvent(new Event("scroll"))
  }, ids[150])
  const frame = page.getByTestId(tid.htmlPreviewFrame(preview!.attachmentId))
  await expect(frame).toBeAttached()
  await expect(page.getByTestId(tid.htmlPreview(preview!.attachmentId))).toHaveAttribute("data-html-preview-status", "ready")
  const before = await waitForCommittedGeometry(root)
  const box = await frame.boundingBox()
  expect(box).not.toBeNull()
  expect(box!.y + box!.height).toBeLessThanOrEqual(before.scrollerRect.top + 1)
  const resizeFromMeasuredChild = async (height: number) => {
    const receipt = await frame.evaluate((element, requestedHeight) => new Promise<{ sameFrame: boolean; origin: string; height: number; trusted: boolean }>((resolve, reject) => {
      const source = (element as HTMLIFrameElement).contentWindow
      if (!source) { reject(new Error("The measuring iframe must have its real WindowProxy")); return }
      const receive = (event: MessageEvent<unknown>) => {
        const data = event.data
        if (event.source !== source || event.origin !== "null" || typeof data !== "object" || data === null
          || !("type" in data) || data.type !== "alook-html-height" || !("height" in data)
          || typeof data.height !== "number" || data.height !== requestedHeight) return
        window.removeEventListener("message", receive)
        window.clearTimeout(timer)
        resolve({ sameFrame: event.source === source, origin: event.origin, height: data.height, trusted: event.isTrusted })
      }
      const timer = window.setTimeout(() => {
        window.removeEventListener("message", receive)
        reject(new Error("The real sandboxed child did not publish its measured height"))
      }, 10_000)
      window.addEventListener("message", receive)
      source.postMessage({ type: "scroll-fixture-height", height: requestedHeight }, "*")
    }), height)
    const measured = await frame.contentFrame().locator("#content").evaluate(element => element.getBoundingClientRect().height)
    expect(receipt).toEqual({ sameFrame: true, origin: "null", height: measured, trusted: true })
    await info.attach(`html-measured-receipt-${height}`, { body: JSON.stringify({ requested: height, measured, receipt }), contentType: "application/json" })
  }
  for (const height of [600, 160]) {
    await markScrollTrace(page, `html-above-fold-${height}-before`, { detail: await waitForCommittedGeometry(root) })
    const measurement = resizeFromMeasuredChild(height)
    void measurement.catch(() => undefined)
    await expect(frame).toHaveCSS("height", `${expectedHtmlPreviewHeight(height)}px`)
    await measurement
    await expect.poll(async () => Math.abs(await bodyOffset(root, before.firstVisibleId!) - before.firstVisibleOffset!)).toBeLessThanOrEqual(1)
  }
  await root.evaluate((element, id) => {
    const body = element.querySelector<HTMLElement>(`[data-msg-id="${id}"]`)
    if (!body) throw new Error("The actual HTML message must remain mounted")
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }))
    element.scrollTop += body.getBoundingClientRect().top - element.getBoundingClientRect().top + 80
    element.dispatchEvent(new Event("scroll"))
  }, preview!.messageId)
  const spanningTop = await bodyOffset(root, preview!.messageId)
  const spanningMeasurement = resizeFromMeasuredChild(1200)
  void spanningMeasurement.catch(() => undefined)
  await expect(frame).toHaveCSS("height", `${expectedHtmlPreviewHeight(1200)}px`)
  await spanningMeasurement
  await expect.poll(async () => Math.abs(await bodyOffset(root, preview!.messageId) - spanningTop)).toBeLessThanOrEqual(1)
  held.release()
  await expect(root).toHaveAttribute("data-pagination-enabled", "true")
  await expect(composerEditable(page)).toHaveText("keep HTML draft")
  await held.dispose()
})

test("warm late New preserves a fixed DM tail through media growth, takeover and retired callbacks", async ({ caseActors }, info) => {
  test.setTimeout(240_000)
  const actors = await caseActors(["alice", "bob", "carol"])
  const dmId = await actors.seed.seedDm("alice", actors.userId("bob"))
  const nextDm = await actors.seed.seedDm("alice", actors.userId("carol"))
  const signalServer = await actors.seed.seedServer("bob", "attention-signal")
  await actors.seed.seedJoinServer("bob", "alice", signalServer)
  const signalChannel = await actors.seed.seedChannel("bob", signalServer, "signal")
  for (let index = 0; index < 24; index++) await actors.seed.seedMessage("alice", nextDm, `new conversation ${index}`)
  const ids: string[] = []
  for (let index = 0; index < 36; index++) ids.push(await actors.seed.seedMessage("bob", dmId, `warm same-author body ${index}`))
  const { page, context } = await actors.asUser("alice")
  const nextPreview = await seedResizableHtmlPreview(page, nextDm)
  let dmMessageFramePolicy: "forward" | "hold" | "drop" = "forward"
  const proxy = await proxyCommunityWebSockets(context, {
    decide: frame => dmMessageFramePolicy !== "forward" && communityFrameEvents(frame).some(event =>
      event.type === "community:message.create" && event.channelId === dmId) ? dmMessageFramePolicy : "forward",
  })
  const path = `/c/me/${dmId}`
  await gotoAfterUserWsAuth(page, path)
  const root = page.getByTestId(tid.messageScroller)
  await expect(root.locator('[data-read-position-ready="true"]')).toBeVisible()
  await waitForStableTail(root, "warm-null-boundary")
  const html = await seedResizableHtmlPreview(page, dmId)
  const frame = page.getByTestId(tid.htmlPreviewFrame(html.attachmentId))
  await expect(page.getByTestId(tid.htmlPreview(html.attachmentId))).toHaveAttribute("data-html-preview-status", "ready")
  await waitForStableTail(root, "warm-html-tail")
  const readBob = await actors.seed.seedMessage("bob", dmId, "read peer before the late boundary")
  await expect(page.getByTestId(tid.message(readBob))).toBeVisible()
  await waitForStableTail(root, "warm-read-peer")
  const checkpoint = await communityFixtureFetch(`${WEB_URL}/api/community/channels/${dmId}/read`, {
    method: "PUT", headers: { Cookie: actors.sessionCookie("alice"), "Content-Type": "application/json", Origin: WEB_URL },
    body: JSON.stringify({ lastReadMessageId: readBob }),
  })
  expect(checkpoint.status).toBe(200)
  const warmDocument = await page.evaluate(() => performance.timeOrigin)
  await root.hover()
  await page.mouse.wheel(0, -180)
  await expect.poll(() => root.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeGreaterThan(1)
  await waitForCommittedGeometry(root)
  const unread = await actors.seed.seedMessage("bob", dmId, "late peer boundary")
  await expect.poll(() => proxy.frames.flatMap(communityFrameEvents).some(event =>
    event.type === "community:message.create" && event.channelId === dmId && event.message?.id === unread)).toBe(true)
  const unreadBody = root.getByTestId(tid.message(unread)).locator("[data-community-message-body]")
  await expect(unreadBody).toBeVisible()
  await expect.poll(() => unreadBody.evaluate((body, scrollerId) => {
    const scroller = body.closest<HTMLElement>(`[data-testid="${scrollerId}"]`)
    if (!scroller) return { mounted: false, belowReadable: false }
    const rect = body.getBoundingClientRect(), viewport = scroller.getBoundingClientRect()
    const bottom = viewport.top + scroller.clientTop + scroller.clientHeight - Math.max(0, Number(scroller.dataset.composerOcclusion ?? 0))
    return { mounted: body.isConnected && rect.width > 0 && rect.height > 0, belowReadable: rect.top >= bottom,
      bodyTop: rect.top, bodyBottom: rect.bottom, readableBottom: bottom }
  }, tid.messageScroller)).toMatchObject({ mounted: true, belowReadable: true })
  const unreadStateResponse = await communityFixtureFetch(`${WEB_URL}/api/community/channels/${dmId}/messages?entry=1`, {
    headers: { Cookie: actors.sessionCookie("alice"), Origin: WEB_URL },
  })
  expect(unreadStateResponse.status).toBe(200)
  const unreadState = CommunityConversationEntryReadSchema.parse(await unreadStateResponse.json())
  expect(unreadState.channelId).toBe(dmId)
  expect(unreadState.viewerId).toBe(actors.userId("alice"))
  expect(unreadState.readState.lastReadMessageId).toBe(readBob)
  await page.getByRole("link", { name: "Friends", exact: true }).click()
  await expect(page).toHaveURL(/\/c\/me\/friends$/)
  const held = await holdNextRequest(actors, page, `**/api/community/channels/${dmId}/messages**`, url => url.searchParams.get("entry") === "1")
  await page.getByTestId(tid.dmRow(dmId)).click()
  await expect(page).toHaveURL(new RegExp(`${dmId}$`))
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(warmDocument)
  await held.matched
  await expect(page.getByTestId(tid.message(unread))).toBeVisible()
  const before = await lateNewGeometry(root, unread)
  expect(before.dividerFor).toBe(unread)
  expect(before.divider).not.toBeNull()
  expect(before.divider!.connected).toBe(true)
  expect(before.divider!.width).toBeGreaterThan(0)
  expect(before.divider!.height).toBeGreaterThan(0)
  expect(before.body).not.toBeNull()
  expect(before.body!.connected).toBe(true)
  expect(before.body!.width).toBeGreaterThan(0)
  expect(before.body!.height).toBeGreaterThan(0)
  expect(before.height - await root.evaluate(element => element.clientHeight) - before.top).toBeLessThanOrEqual(1)
  const finishTrace = await trace(actors, page, info, dmId)
  const entryResponse = page.waitForResponse(response => new URL(response.url()).pathname === `/api/community/channels/${dmId}/messages`
    && new URL(response.url()).searchParams.get("entry") === "1")
  held.release()
  const confirmed = CommunityConversationEntryReadSchema.parse(await (await entryResponse).json())
  expect(confirmed.newBoundary.target?.id).toBe(unread)
  expect(confirmed.messages.map(message => message.id)).toEqual([...ids, html.messageId, readBob, unread])
  await held.dispose()
  await expect(page.getByTestId(tid.newDivider)).toBeAttached()
  await expect(root.locator('[data-read-position-ready="true"]')).toBeVisible()
  await waitForStableTail(root, "late-new-fixed-tail")
  const after = await lateNewGeometry(root, unread)
  expect(after.ids.at(-1)).toBe(before.ids.at(-1))
  expect(after.ids.at(-1)).toBe(unread)
  expect(after.keys).toEqual(before.keys)
  expect(after.dividerFor).toBe(unread)
  expect(after.divider).not.toBeNull()
  expect(after.divider!.connected).toBe(true)
  expect(after.divider!.width).toBeGreaterThan(0)
  expect(after.divider!.height).toBeGreaterThan(0)
  expect(after.body).not.toBeNull()
  expect(after.body!.connected).toBe(true)
  expect(after.body!.width).toBeGreaterThan(0)
  expect(after.body!.height).toBeGreaterThan(0)
  expect(after.body!.top).toBeGreaterThanOrEqual(after.divider!.bottom - 1)
  expect(Math.abs(after.body!.offset - before.body!.offset)).toBeLessThanOrEqual(1)
  await frame.evaluate(element => (element as HTMLIFrameElement).contentWindow?.postMessage({ type: "scroll-fixture-height", height: 420 }, "*"))
  await expect(frame).toHaveCSS("height", `${expectedHtmlPreviewHeight(420)}px`)
  await waitForStableTail(root, "following-html-growth")
  const uploaded = await confirmCommunityFixtureApiResponse(page.request.post(`/api/community/channels/${dmId}/attachments`, {
    headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
    multipart: { file: { name: "fixed-ratio.png", mimeType: "image/png", buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64") } },
  }))
  expect(uploaded.status()).toBe(200)
  const imageAttachment = await uploaded.json() as { id: string }
  const imageHold = await holdNextRequest(actors, page, `**/api/community/channels/${dmId}/attachments/${imageAttachment.id}**`, () => true)
  const imagePost = await confirmCommunityFixtureApiResponse(page.request.post(`/api/community/channels/${dmId}/messages`, {
    headers: CURRENT_COMMUNITY_FIXTURE_HEADERS, data: { content: "fixed ratio decode", attachments: [imageAttachment.id] },
  }))
  expect(imagePost.status()).toBe(201)
  const imageMessage = await imagePost.json() as { message: { id: string } }
  const imageBox = page.getByTestId(tid.messageImage(imageMessage.message.id, 0))
  await imageHold.matched
  const imageBefore = await imageBox.boundingBox()
  expect(imageBefore?.height).toBeGreaterThan(0)
  await root.hover()
  await page.mouse.wheel(0, -100)
  const decodeAnchor = await waitForCommittedGeometry(root)
  imageHold.release()
  await imageBox.evaluate(image => (image as HTMLImageElement).decode())
  const imageAfter = await imageBox.boundingBox()
  expect(Math.abs(imageAfter!.height - imageBefore!.height)).toBeLessThanOrEqual(1)
  await expect.poll(async () => Math.abs(await bodyOffset(root, decodeAnchor.firstVisibleId!) - decodeAnchor.firstVisibleOffset!)).toBeLessThanOrEqual(1)
  await imageHold.dispose()
  await root.hover()
  await page.mouse.wheel(0, -180)
  await expect.poll(() => root.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeGreaterThan(1)
  const history = await waitForCommittedGeometry(root)
  const viewport = page.viewportSize()!
  await page.setViewportSize({ ...viewport, height: viewport.height - 120 })
  await expect.poll(async () => Math.abs(await bodyOffset(root, history.firstVisibleId!) - history.firstVisibleOffset!)).toBeLessThanOrEqual(1)
  await page.setViewportSize(viewport)
  await expect.poll(async () => Math.abs(await bodyOffset(root, history.firstVisibleId!) - history.firstVisibleOffset!)).toBeLessThanOrEqual(1)
  await expect.poll(() => root.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeGreaterThan(1)
  const readHistoryCheckpoint = async () => {
    const response = await communityFixtureFetch(`${WEB_URL}/api/community/channels/${dmId}/messages?entry=1`, {
      headers: { Cookie: actors.sessionCookie("alice"), Origin: WEB_URL },
    })
    expect(response.status).toBe(200)
    const entry = CommunityConversationEntryReadSchema.parse(await response.json())
    expect(entry.channelId).toBe(dmId)
    expect(entry.viewerId).toBe(actors.userId("alice"))
    return entry.readState
  }
  const historyReadBefore = await readHistoryCheckpoint()
  const secondPeer = await actors.seed.seedMessage("bob", dmId, "late New during manual history")
  await expect.poll(() => proxy.frames.flatMap(communityFrameEvents).some(event =>
    event.type === "community:message.create" && event.message?.id === secondPeer)).toBe(true)
  const secondBody = root.getByTestId(tid.message(secondPeer)).locator("[data-community-message-body]")
  await expect(secondBody).toBeVisible()
  await expect.poll(() => secondBody.evaluate((body, scrollerId) => {
    const scroller = body.closest<HTMLElement>(`[data-testid="${scrollerId}"]`)
    if (!scroller) return { mounted: false, belowReadable: false }
    const rect = body.getBoundingClientRect(), viewport = scroller.getBoundingClientRect()
    const bottom = viewport.top + scroller.clientTop + scroller.clientHeight - Math.max(0, Number(scroller.dataset.composerOcclusion ?? 0))
    return { mounted: body.isConnected && rect.width > 0 && rect.height > 0, belowReadable: rect.top >= bottom,
      bodyTop: rect.top, bodyBottom: rect.bottom, readableBottom: bottom }
  }, tid.messageScroller)).toMatchObject({ mounted: true, belowReadable: true })
  expect(await readHistoryCheckpoint()).toEqual(historyReadBefore)
  await page.getByRole("link", { name: "Friends", exact: true }).click()
  await expect(page).toHaveURL(/\/c\/me\/friends$/)
  const historyEntry = await holdNextRequest(actors, page, `**/api/community/channels/${dmId}/messages**`, url =>
    url.searchParams.get("entry") === "1" && !url.searchParams.has("newAfterSeq"))
  const readSecondPeer = page.waitForResponse(response => response.request().method() === "PUT"
    && new URL(response.url()).pathname === `/api/community/channels/${dmId}/read`
    && response.request().postDataJSON()?.lastReadMessageId === secondPeer)
  void readSecondPeer.catch(() => undefined)
  await page.getByTestId(tid.dmRow(dmId)).click()
  await historyEntry.matched
  await expect(page.getByTestId(tid.message(secondPeer))).toBeAttached()
  await root.hover()
  await page.mouse.wheel(0, -120)
  const lateHistory = await waitForCommittedGeometry(root)
  expect(lateHistory.distanceToEnd).toBeGreaterThan(1)
  const historyEntryResponse = page.waitForResponse(response => {
    const url = new URL(response.url())
    return url.pathname === `/api/community/channels/${dmId}/messages`
      && url.searchParams.get("entry") === "1"
      && !url.searchParams.has("newAfterSeq")
  })
  historyEntry.release()
  const confirmedHistory = CommunityConversationEntryReadSchema.parse(await (await historyEntryResponse).json())
  expect(confirmedHistory.newBoundary.target?.id).toBe(secondPeer)
  await expect(root.locator(`[data-message-divider-for="${secondPeer}"] [data-new-divider]`)).toBeAttached()
  await expect.poll(async () => Math.abs(await bodyOffset(root, lateHistory.firstVisibleId!) - lateHistory.firstVisibleOffset!)).toBeLessThanOrEqual(1)
  await historyEntry.dispose()
  await page.getByTestId(tid.scrollToPresent).click()
  await expect(page.getByTestId(tid.message(secondPeer))).toBeInViewport()
  await waitForStableTail(root, "consume-current-New-before-next-batch")
  expect((await readSecondPeer).status()).toBe(200)
  await root.hover()
  await page.mouse.wheel(0, -400)
  await expect.poll(() => root.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeGreaterThan(1)
  const oldNewAway = await waitForCommittedGeometry(root)
  expect(oldNewAway.distanceToEnd).toBeGreaterThan(1)
  await expect.poll(() => root.evaluate((element, id) => {
    const divider = element.querySelector<HTMLElement>(`[data-message-divider-for="${id}"] [data-new-divider]`)
    const rect = divider?.getBoundingClientRect(), viewport = element.getBoundingClientRect()
    const top = viewport.top + element.clientTop, left = viewport.left + element.clientLeft
    const right = left + element.clientWidth
    const bottom = top + element.clientHeight - Math.max(0, Number(element.dataset.composerOcclusion ?? 0))
    return {
      away: element.scrollHeight - element.clientHeight - element.scrollTop > 1,
      oldNewReadable: !!rect && rect.width > 0 && rect.height > 0 && rect.bottom > top && rect.top < bottom && rect.right > left && rect.left < right,
      oldNewMounted: !!divider?.isConnected,
      oldNewMeasured: !!rect && rect.width > 0 && rect.height > 0,
      divider: rect ? { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right } : null,
      readable: { top, bottom, left, right },
    }
  }, secondPeer)).toMatchObject({ away: true, oldNewMounted: true, oldNewMeasured: true, oldNewReadable: false })
  await expect(frame).toBeAttached()
  dmMessageFramePolicy = "hold"
  const retiredPeer = await actors.seed.seedMessage("bob", dmId, "retired New lookup")
  await expect.poll(() => proxy.frames.flatMap(communityFrameEvents).some(event =>
    event.type === "community:message.create" && event.message?.id === retiredPeer)).toBe(true)
  await expect.poll(() => proxy.heldCount()).toBeGreaterThanOrEqual(1)
  dmMessageFramePolicy = "drop"
  const tailGapPeer = await actors.seed.seedMessage("bob", dmId, "tail gap peer behind retired lookup")
  let tailGapSeq: number | undefined
  await expect.poll(() => {
    const match = proxy.frames.flatMap(communityFrameEvents).find(event =>
      event.type === "community:message.create" && event.message?.id === tailGapPeer)
    tailGapSeq = typeof match?.message?.seq === "number" ? match.message.seq : undefined
    return tailGapSeq !== undefined
  }).toBe(true)
  dmMessageFramePolicy = "forward"
  const attentionUpdated = page.waitForResponse(async response => {
    if (response.status() !== 200 || new URL(response.url()).pathname !== "/api/community/users/me/attention") return false
    const body = await response.json().catch(() => null) as { scopes?: Array<{ channelId?: string; lastUnreadSeq?: number }> } | null
    return !!body?.scopes?.some(scope => scope.channelId === dmId && (scope.lastUnreadSeq ?? 0) >= tailGapSeq!)
  })
  await actors.seed.seedMessage("bob", signalChannel, "refresh attention snapshot")
  await attentionUpdated
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  await expect(root.locator('[data-read-position-ready="true"]')).toBeVisible()
  const oldLookup = await holdNextRequest(actors, page, `**/api/community/channels/${dmId}/messages**`, url => url.searchParams.has("newAfterSeq"))
  expect(proxy.releaseHeld(frame => communityFrameEvents(frame).some(event =>
    event.type === "community:message.create" && event.message?.id === retiredPeer))).toBe(1)
  await oldLookup.matched
  await frame.evaluate((element) => {
    const source = (element as HTMLIFrameElement).contentWindow
    if (!source) throw new Error("The retiring iframe must have its real WindowProxy")
    const state: { event: MessageEvent | null; source: Window; capture: (event: MessageEvent) => void; originalTrusted: boolean } = {
      event: null, source, originalTrusted: false, capture: () => undefined,
    }
    state.capture = event => {
      if (event.source !== source || event.origin !== "null" || event.data?.type !== "alook-html-height" || event.data.height < 850) return
      event.stopImmediatePropagation()
      state.event = event
      state.originalTrusted = event.isTrusted
    }
    ;(window as typeof window & { __historyReading326?: typeof state }).__historyReading326 = state
    window.addEventListener("message", state.capture, true)
    source.postMessage({ type: "scroll-fixture-height", height: 900 }, "*")
  })
  await expect.poll(() => page.evaluate(() => {
    const state = (window as typeof window & { __historyReading326?: { event: MessageEvent | null } }).__historyReading326
    return state?.event?.data.height ?? 0
  })).toBeGreaterThanOrEqual(850)
  await info.attach("late-new-layout.json", { body: JSON.stringify({ before, after, history, lateHistory }, null, 2), contentType: "application/json" })
  await finishTrace()
  await page.getByTestId(tid.dmRow(nextDm)).click()
  await expect(page).toHaveURL(new RegExp(`${nextDm}$`))
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(warmDocument)
  await expect(root.locator('[data-read-position-ready="true"]')).toBeVisible()
  const newFrame = page.getByTestId(tid.htmlPreviewFrame(nextPreview.attachmentId))
  await expect(page.getByTestId(tid.htmlPreview(nextPreview.attachmentId))).toHaveAttribute("data-html-preview-status", "ready")
  await expect(newFrame).toHaveCSS("height", "160px")
  await waitForStableTail(root, "new-owner-before-retired-delivery")
  await root.hover()
  await page.mouse.wheel(0, -120)
  const newBefore = await waitForCommittedGeometry(root)
  await trace(actors, page, info, nextDm)
  const readState = async () => {
    const response = await communityFixtureFetch(`${WEB_URL}/api/community/channels/${nextDm}/messages?entry=1`, {
      headers: { Cookie: actors.sessionCookie("alice"), Origin: WEB_URL },
    })
    expect(response.status).toBe(200)
    const entry = CommunityConversationEntryReadSchema.parse(await response.json())
    return { state: entry.readState, revision: entry.readStateRevision }
  }
  const readBefore = await readState()
  const lateResponse = page.waitForResponse(response => {
    const url = new URL(response.url())
    return url.pathname === `/api/community/channels/${dmId}/messages` && url.searchParams.has("newAfterSeq")
  })
  oldLookup.release()
  const deliveredNew = await lateResponse
  expect(deliveredNew.status()).toBe(200)
  const retiredEntry = CommunityConversationEntryReadSchema.parse(await deliveredNew.json())
  expect(retiredEntry.channel.id).toBe(dmId)
  expect(retiredEntry.newBoundary.afterSeq).toBe(Number(new URL(deliveredNew.url()).searchParams.get("newAfterSeq")))
  await oldLookup.dispose()
  const replay = await page.evaluate(() => {
    const state = (window as typeof window & { __historyReading326?: {
      event: MessageEvent | null; source: Window; capture: (event: MessageEvent) => void; originalTrusted: boolean;
    } }).__historyReading326
    if (!state?.event) throw new Error("A real old-frame height event must have been captured")
    window.removeEventListener("message", state.capture, true)
    const original = state.event
    const event = new MessageEvent(original.type, { data: original.data, origin: original.origin, source: original.source,
      lastEventId: original.lastEventId, bubbles: original.bubbles, cancelable: original.cancelable, composed: original.composed })
    let delivered = 0
    const witness = (received: MessageEvent) => { if (received === event) delivered++ }
    window.addEventListener("message", witness)
    window.dispatchEvent(event)
    window.removeEventListener("message", witness)
    delete (window as typeof window & { __historyReading326?: unknown }).__historyReading326
    return { delivered, originalTrusted: state.originalTrusted, replayTrusted: event.isTrusted,
      originalSource: event.source === state.source, originalPayload: event.data === original.data,
      origin: event.origin, height: event.data.height, control: "fresh-event-from-captured-native-packet" }
  })
  expect(replay).toMatchObject({ delivered: 1, originalTrusted: true, replayTrusted: false, originalSource: true, originalPayload: true, origin: "null" })
  await expect.poll(async () => Math.abs(await bodyOffset(root, newBefore.firstVisibleId!) - newBefore.firstVisibleOffset!)).toBeLessThanOrEqual(1)
  await expect(newFrame).toHaveCSS("height", "160px")
  await expect(root.locator('[data-read-position-ready="true"]')).toBeVisible()
  expect(await readState()).toEqual(readBefore)
  await expect(page.getByTestId(tid.htmlPreviewFrame(html.attachmentId))).toHaveCount(0)
  await expect(page.getByTestId(tid.message(retiredPeer))).toHaveCount(0)
  await info.attach("retired-callback-receipts.json", { body: JSON.stringify({ replay, oldNewStatus: deliveredNew.status(),
    oldNewCutoff: retiredEntry.newBoundary.afterSeq, newBefore, newAfter: await waitForCommittedGeometry(root), readBefore }, null, 2), contentType: "application/json" })
})

test("resizing viewport width preserves mounted message image previews without skeleton flash or reload", async ({ caseActors }) => {
  test.setTimeout(120_000)
  const actors = await caseActors(["alice", "bob"])
  const stamp = Date.now()
  const serverId = await actors.seed.seedServer("alice", `Image resize continuity ${stamp}`)
  await actors.seed.seedJoinServer("alice", "bob", serverId)
  const channelId = await actors.seed.seedChannel("alice", serverId, `image-resize-${stamp}`)
  await actors.seedHistory(
    channelId,
    Array.from({ length: 48 }, (_, index) => ({
      author: index % 2 === 0 ? "alice" : "bob",
      content: `history line ${index}\n\nsecond paragraph ${index} with enough text to wrap cleanly across desktop widths\n\nthird paragraph ${index}\n\nfourth paragraph ${index}`,
    })),
  )

  const { page } = await actors.asUser("alice")
  await page.setViewportSize({ width: 1280, height: 800 })
  await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)

  const uploaded = await confirmCommunityFixtureApiResponse(page.request.post(`/api/community/channels/${channelId}/attachments`, {
    headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
    multipart: {
      file: {
        name: "resize-stability.png",
        mimeType: "image/png",
        buffer: Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          "base64",
        ),
      },
    },
  }))
  expect(uploaded.status()).toBe(200)
  const imageAttachment = await uploaded.json() as { id: string }

  const posted = await confirmCommunityFixtureApiResponse(page.request.post(`/api/community/channels/${channelId}/messages`, {
    headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
    data: { content: "Tail image preview stability check", attachments: [imageAttachment.id] },
  }))
  expect(posted.status()).toBe(201)
  const imageMessage = await posted.json() as { message: { id: string } }

  const root = page.getByTestId(tid.messageScroller)
  await expect(root.locator('[data-read-position-ready="true"]')).toBeVisible()
  await expect(page.getByTestId(tid.message(imageMessage.message.id))).toBeVisible({ timeout: 20_000 })

  // Scroll through upper virtualized history and back to the tail so unmounted
  // prefix rows above the viewport hold real measured heights in TanStack's cache.
  await root.evaluate((scroller) => {
    scroller.scrollTop = Math.max(0, Math.floor((scroller.scrollHeight - scroller.clientHeight) * 0.35))
    scroller.dispatchEvent(new Event("scroll"))
  })
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  await root.evaluate((scroller) => {
    scroller.scrollTop = scroller.scrollHeight
    scroller.dispatchEvent(new Event("scroll"))
  })
  await waitForStableTail(root, "image-resize-tail-ready")

  const imgTestId = tid.messageImage(imageMessage.message.id, 0)
  const image = page.getByTestId(imgTestId)
  await expect(image).toBeVisible({ timeout: 20_000 })
  await expect(image).toHaveAttribute("data-remote-image-state", "ready")
  await expect.poll(() => image.evaluate((el) => {
    const img = el as HTMLImageElement
    return { complete: img.complete, naturalWidth: img.naturalWidth }
  })).toMatchObject({ complete: true, naturalWidth: 1 })

  const duplicateImageRequests: string[] = []
  const onRequest = (request: { url: () => string }) => {
    const url = request.url()
    if (url.includes(`/api/community/channels/${channelId}/attachments/${imageAttachment.id}`)) {
      duplicateImageRequests.push(url)
    }
  }
  page.on("request", onRequest)

  try {
    await root.evaluate((scroller, { messageId, imageTestId }) => {
      const initialMessageEl = scroller.querySelector<HTMLElement>(`[data-msg-id="${messageId}"]`)
      const initialImg = scroller.querySelector<HTMLImageElement>(`[data-testid="${imageTestId}"]`)
      if (!initialMessageEl || !initialImg) {
        throw new Error("Expected mounted tail image preview before starting resize probe")
      }
      const probe = {
        initialMessageEl,
        initialImg,
        messageRemovedCount: 0,
        imgRemovedCount: 0,
        imgAddedCount: 0,
        placeholderCount: 0,
        pendingStateCount: 0,
        observer: null as MutationObserver | null,
      }
      const matchesSelector = (node: Node, selector: string) =>
        node instanceof Element && (node.matches(selector) || node.querySelector(selector) !== null)
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          if (record.type === "childList") {
            for (const removed of record.removedNodes) {
              if (removed === initialMessageEl || (removed instanceof Element && removed.contains(initialMessageEl))) {
                probe.messageRemovedCount += 1
              }
              if (removed === initialImg || (removed instanceof Element && removed.contains(initialImg))) {
                probe.imgRemovedCount += 1
              }
            }
            for (const added of record.addedNodes) {
              const insideTargetMessage = (record.target instanceof Element && record.target.closest(`[data-msg-id="${messageId}"]`) !== null)
                || matchesSelector(added, `[data-msg-id="${messageId}"]`)
              if (matchesSelector(added, `img[data-testid="${imageTestId}"]`)) {
                probe.imgAddedCount += 1
              }
              if (insideTargetMessage && matchesSelector(added, "[data-remote-image-placeholder]")) {
                probe.placeholderCount += 1
              }
              if (insideTargetMessage && matchesSelector(added, '[data-remote-image-state="pending"]')) {
                probe.pendingStateCount += 1
              }
            }
          } else if (record.type === "attributes" && record.target instanceof Element) {
            const target = record.target
            if (
              target.getAttribute("data-remote-image-state") === "pending"
              && (target === initialImg || target.contains(initialImg) || target.closest(`[data-msg-id="${messageId}"]`) !== null)
            ) {
              probe.pendingStateCount += 1
            }
          }
        }
      })
      observer.observe(scroller, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-remote-image-state", "data-remote-image-placeholder"],
      })
      probe.observer = observer
      ;(window as typeof window & { __imageResizeProbe?: typeof probe }).__imageResizeProbe = probe
    }, { messageId: imageMessage.message.id, imageTestId: imgTestId })

    const rowOverlaps: Array<{ width: number; prevIndex: number; nextIndex: number; prevBottom: number; nextTop: number }> = []
    for (const width of [1180, 1020, 880, 720, 580, 390, 1280]) {
      await page.setViewportSize({ width, height: 800 })
      await page.evaluate(() => new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      }))
      const overlaps = await root.evaluate((scroller, currentWidth) => {
        const container = scroller.querySelector<HTMLElement>("[data-message-rows]")
        if (!container) return []
        const rows = Array.from(container.children)
          .filter((child): child is HTMLElement => child instanceof HTMLElement && child.hasAttribute("data-index"))
          .sort((a, b) => Number(a.dataset.index) - Number(b.dataset.index))
          .map((el) => ({ index: Number(el.dataset.index), rect: el.getBoundingClientRect() }))
          .filter((row) => Number.isFinite(row.index) && row.rect.height > 0.5)
        const found: Array<{ width: number; prevIndex: number; nextIndex: number; prevBottom: number; nextTop: number }> = []
        for (let i = 1; i < rows.length; i += 1) {
          const prev = rows[i - 1]!
          const next = rows[i]!
          if (prev.rect.bottom > next.rect.top + 1) {
            found.push({
              width: currentWidth,
              prevIndex: prev.index,
              nextIndex: next.index,
              prevBottom: Math.round(prev.rect.bottom * 10) / 10,
              nextTop: Math.round(next.rect.top * 10) / 10,
            })
          }
        }
        return found
      }, width)
      rowOverlaps.push(...overlaps)
    }

    const result = await root.evaluate((scroller, { messageId, imageTestId }) => {
      const win = window as typeof window & {
        __imageResizeProbe?: {
          initialMessageEl: HTMLElement
          initialImg: HTMLImageElement
          messageRemovedCount: number
          imgRemovedCount: number
          imgAddedCount: number
          placeholderCount: number
          pendingStateCount: number
          observer: MutationObserver | null
        }
      }
      const probe = win.__imageResizeProbe
      if (!probe) throw new Error("Missing resize probe")
      probe.observer?.disconnect()
      delete win.__imageResizeProbe
      const currentMessageEl = scroller.querySelector<HTMLElement>(`[data-msg-id="${messageId}"]`)
      const currentImg = scroller.querySelector<HTMLImageElement>(`[data-testid="${imageTestId}"]`)
      return {
        sameMessageEl: currentMessageEl === probe.initialMessageEl,
        messageConnected: Boolean(currentMessageEl?.isConnected),
        messageRemovedCount: probe.messageRemovedCount,
        sameElement: currentImg === probe.initialImg,
        connected: Boolean(currentImg?.isConnected),
        complete: Boolean(currentImg?.complete),
        naturalWidth: currentImg?.naturalWidth ?? 0,
        state: currentImg?.getAttribute("data-remote-image-state") ?? null,
        imgRemovedCount: probe.imgRemovedCount,
        imgAddedCount: probe.imgAddedCount,
        placeholderCount: probe.placeholderCount,
        pendingStateCount: probe.pendingStateCount,
      }
    }, { messageId: imageMessage.message.id, imageTestId: imgTestId })

    expect(rowOverlaps).toEqual([])
    expect(result).toEqual({
      sameMessageEl: true,
      messageConnected: true,
      messageRemovedCount: 0,
      sameElement: true,
      connected: true,
      complete: true,
      naturalWidth: 1,
      state: "ready",
      imgRemovedCount: 0,
      imgAddedCount: 0,
      placeholderCount: 0,
      pendingStateCount: 0,
    })
    expect(duplicateImageRequests).toEqual([])
  } finally {
    page.off("request", onRequest)
  }
})
