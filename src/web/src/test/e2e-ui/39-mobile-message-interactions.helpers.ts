import { CURRENT_COMMUNITY_FIXTURE_HEADERS, confirmCommunityFixtureApiResponse } from "./_fixtures/business-contract"
import { COMMUNITY_CONTRACT_VERSION } from "@alook/shared"
import { CONVERSATION_TAIL_SPACE_PX } from "@/lib/community/navigation/conversation-layout"
import type { ElementHandle, Locator, Page, Request } from "@playwright/test"
import type { TiptapEditorHTMLElement } from "@tiptap/react"
import { expect } from "./_fixtures/case-fixture"
import { composerEditable } from "./_fixtures/actions"
import { type CapturedCommunityFrame, type CommunityWsProxy, communityFrameEvents } from "./_fixtures/community-ws-proxy"
import { tid } from "./_fixtures/testids"

export async function waitForCurrentCommunityAuth(proxy: CommunityWsProxy, previousConnection: number) {
  await expect.poll(() => {
    const current = proxy.connectionCount()
    return current > previousConnection && proxy.connectionFrames.some(frame =>
      frame.connectionId === current && frame.direction === "server-to-client"
      && frame.type === "auth.ok" && frame.communityContract === COMMUNITY_CONTRACT_VERSION)
  }).toBe(true)
}

export function frameHasMessage(
  frame: CapturedCommunityFrame,
  channelId: string,
  messageId: string,
): boolean {
  return communityFrameEvents(frame).some((event) => (
    event.type === "community:message.create"
    && event.channelId === channelId
    && event.message?.id === messageId
  ))
}

export type ScrollerGeometry = {
  top: number
  bottom: number
  height: number
  clientHeight: number
  occlusion: number
  tailGap: number
  lastMessageId: string | null
  lastMessageBottom: number | null
  readableBottom: number
  readableHeight: number
  readableClientHeight: number
  contentHeight: number
  scrollTop: number
  firstVisibleId: string | null
  firstVisibleOffset: number | null
}

export async function settledScrollerGeometry(page: Page): Promise<ScrollerGeometry> {
  const scroller = page.getByTestId(tid.messageScroller)
  let previous = ""
  let settled: ScrollerGeometry | null = null
  await expect.poll(async () => {
    const current = await scroller.evaluate((element) => {
      const rect = element.getBoundingClientRect()
      const occlusion = Number((element as HTMLElement).dataset.composerOcclusion ?? 0)
      const firstVisible = Array.from(element.querySelectorAll<HTMLElement>("[data-msg-id]"))
        .find((row) => row.getBoundingClientRect().bottom > rect.top)
      const lastMessage = Array.from(element.querySelectorAll<HTMLElement>("[data-msg-id]")).at(-1)
      return {
        top: rect.top,
        bottom: rect.bottom,
        height: rect.height,
        clientHeight: element.clientHeight,
        occlusion,
        tailGap: element.scrollHeight - element.clientHeight - element.scrollTop,
        lastMessageId: lastMessage?.dataset.msgId ?? null,
        lastMessageBottom: lastMessage?.getBoundingClientRect().bottom ?? null,
        readableBottom: rect.bottom - occlusion,
        readableHeight: rect.height - occlusion,
        readableClientHeight: element.clientHeight - occlusion,
        contentHeight: element.scrollHeight - occlusion,
        scrollTop: element.scrollTop,
        firstVisibleId: firstVisible?.dataset.msgId ?? null,
        firstVisibleOffset: firstVisible
          ? firstVisible.getBoundingClientRect().top - rect.top
          : null,
      }
    })
    const signature = JSON.stringify(current)
    const stable = signature === previous
    previous = signature
    if (stable) settled = current
    return stable
  }, { timeout: 10_000 }).toBe(true)
  return settled!
}

export function expectStableScroller(before: ScrollerGeometry, after: ScrollerGeometry): void {
  for (const key of ["top", "readableBottom", "readableHeight", "readableClientHeight", "contentHeight", "scrollTop"] as const) {
    expect(Math.abs(after[key] - before[key]), `${key}: ${JSON.stringify({ before, after })}`)
      .toBeLessThanOrEqual(1)
  }
  expect(after.firstVisibleId).toBe(before.firstVisibleId)
  if (before.firstVisibleOffset === null || after.firstVisibleOffset === null) {
    expect(after.firstVisibleOffset).toBe(before.firstVisibleOffset)
  } else {
    expect(Math.abs(after.firstVisibleOffset - before.firstVisibleOffset))
      .toBeLessThanOrEqual(1)
  }
}

export function expectSelectionScroller(before: ScrollerGeometry, after: ScrollerGeometry): void {
  expect(before.occlusion).toBe(CONVERSATION_TAIL_SPACE_PX)
  expect(after.occlusion).toBe(CONVERSATION_TAIL_SPACE_PX)
  for (const key of ["top", "bottom", "height", "clientHeight"] as const) {
    expect(Math.abs(after[key] - before[key]), `${key}: ${JSON.stringify({ before, after })}`).toBeLessThanOrEqual(1)
  }
  for (const key of ["readableBottom", "readableHeight", "readableClientHeight"] as const) {
    expect(Math.abs(after[key] - before[key] - (before.occlusion - after.occlusion)), key).toBeLessThanOrEqual(1)
  }
  expect(Math.abs(before.tailGap)).toBeLessThanOrEqual(1)
  expect(Math.abs(after.tailGap)).toBeLessThanOrEqual(1)
  expect(after.lastMessageId).toBe(before.lastMessageId)
  expect(after.lastMessageId).not.toBeNull()
  expect(after.lastMessageBottom).not.toBeNull()
  expect(after.lastMessageBottom!).toBeLessThanOrEqual(after.readableBottom + 1)
}

export async function sampleReadingPosition(scroller: Locator) {
  return scroller.evaluate((element) => {
    const viewport = element.getBoundingClientRect()
    const content = element.querySelector<HTMLElement>("[data-message-list-content]")
    const message = Array.from(element.querySelectorAll<HTMLElement>("[data-msg-id]"))
      .find(row => {
        const rect = row.getBoundingClientRect()
        return rect.height > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom
      })
    return {
      ready: content?.dataset.readPositionReady === "true"
        && content.dataset.initialPositionPhase === "revealed" && content.getAttribute("aria-hidden") === "false",
      mediaReady: document.fonts.status === "loaded"
        && Array.from(element.querySelectorAll("img")).every(image => image.complete),
      clientWidth: element.clientWidth,
      clientHeight: element.clientHeight,
      scrollHeight: element.scrollHeight,
      scrollTop: element.scrollTop,
      anchor: message ? {
        id: message.dataset.msgId!,
        key: message.closest<HTMLElement>("[data-message-row-key]")!.dataset.messageRowKey!,
        offset: message.getBoundingClientRect().top - viewport.top,
      } : null,
      rows: Array.from(element.querySelectorAll<HTMLElement>("[data-message-row-key]"))
        .filter(row => {
          const rect = row.getBoundingClientRect()
          return rect.height > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom
        }).map(row => {
          const message = row.querySelector<HTMLElement>("[data-msg-id]")
          const body = message?.querySelector<HTMLElement>("[data-community-message-body]")
          if (message && !body) throw new Error(`Missing fixture message body: ${message.dataset.msgId}`)
          return {
            key: row.dataset.messageRowKey!, height: row.getBoundingClientRect().height,
            id: message?.dataset.msgId ?? null,
            text: body ? body.textContent : row.textContent,
            paragraphs: body ? Array.from(body.querySelectorAll("p"), paragraph => paragraph.textContent) : null,
          }
        }),
    }
  })
}

export type ReadingPosition = Awaited<ReturnType<typeof sampleReadingPosition>>
export type ReadingRoot = ElementHandle<HTMLElement | SVGElement>

export async function settledReadingPosition(scroller: Locator): Promise<ReadingPosition> {
  let previous = "", stableSince = 0
  let settled: ReadingPosition | null = null
  await expect.poll(async () => {
    const current = await sampleReadingPosition(scroller)
    const signature = JSON.stringify(current)
    if (signature !== previous) {
      previous = signature
      stableSince = Date.now()
    }
    if (!current.ready || !current.mediaReady || !current.anchor || Date.now() - stableSince < 400) return false
    settled = current
    return true
  }, { timeout: 10_000, intervals: [100] }).toBe(true)
  return settled!
}

export async function readingRoot(scroller: Locator): Promise<ReadingRoot> {
  const root = await scroller.elementHandle()
  expect(root).not.toBeNull()
  return root!
}

export async function expectReadingRootDetached(root: ReadingRoot): Promise<void> {
  await expect.poll(() => root.evaluate(element => element.isConnected)).toBe(false)
}

export async function expectReadingRootRecreated(previous: ReadingRoot, scroller: Locator): Promise<void> {
  const current = await readingRoot(scroller)
  expect(await current.evaluate((element, old) => element.isConnected && element !== old, previous)).toBe(true)
  await current.dispose()
  await previous.dispose()
}

export async function expectReadingRootRetained(previous: ReadingRoot, scroller: Locator): Promise<void> {
  const current = await readingRoot(scroller)
  expect(await current.evaluate((element, old) => element.isConnected && element === old, previous)).toBe(true)
  await current.dispose()
  await previous.dispose()
}

export async function expectOrdinaryReentry(scroller: Locator, before: ReadingPosition, fixture: { id: string; paragraphs: readonly string[] }, tailId: string): Promise<void> {
  const body = before.rows.find(row => row.id === fixture.id)
  expect(body, `visible departure fixture ${fixture.id}`).toBeDefined()
  expect(body?.paragraphs).toEqual(fixture.paragraphs)
  await expectCanonicalTail(scroller, tailId)
  const after = await settledReadingPosition(scroller)
  expect(Math.abs(after.scrollTop - before.scrollTop), "fresh entry leaves the previous pixel position").toBeGreaterThan(1)
  for (const key of ["clientWidth", "clientHeight"] as const) {
    expect(Math.abs(after[key] - before[key]), `unchanged viewport ${key}`).toBeLessThanOrEqual(1)
  }
}

export async function expectCanonicalTail(scroller: Locator, messageId: string): Promise<void> {
  await expect.poll(() => scroller.evaluate((element, messageId) => {
    const content = element.querySelector<HTMLElement>("[data-message-list-content]")
    const body = Array.from(element.querySelectorAll<HTMLElement>("[data-msg-id]"))
      .find(row => row.dataset.msgId === messageId)
    const rect = body?.getBoundingClientRect(), viewport = element.getBoundingClientRect()
    return {
      ready: content?.dataset.readPositionReady === "true" && content.dataset.initialPositionPhase === "revealed",
      visible: !!rect && rect.height > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom,
      atEnd: Math.abs(element.scrollHeight - element.clientHeight - element.scrollTop) <= 1,
    }
  }, messageId)).toEqual({ ready: true, visible: true, atEnd: true })
}

export async function clickAuthoritativeOwnerChannelRow(page: Page, channelId: string): Promise<void> {
  const row = page.getByTestId(tid.channelRow(channelId))
  await expect(row).toBeEnabled({ timeout: 20_000 })
  await row.evaluate((element) => (element as HTMLElement).click())
}

export async function dispatchSwipe(
  page: Page,
  messageId: string,
  delta: { x: number; y: number },
): Promise<void> {
  const message = page.getByTestId(tid.message(messageId))
  const row = message.locator("div.group").first()
  await expect(row).toBeVisible()
  await row.evaluate((element) => {
    ;(element as HTMLElement).setPointerCapture = () => {}
  })
  const box = await row.boundingBox()
  if (!box) throw new Error(`message row ${messageId} has no box`)
  const start = { x: box.x + Math.min(100, box.width / 2), y: box.y + box.height / 2 }
  const pointer = { pointerType: "touch", pointerId: 17, isPrimary: true, button: 0 }
  await row.dispatchEvent("pointerdown", { ...pointer, clientX: start.x, clientY: start.y })
  await row.dispatchEvent("pointermove", {
    ...pointer,
    buttons: 1,
    clientX: start.x + delta.x,
    clientY: start.y + delta.y,
  })
  await row.dispatchEvent("pointerup", {
    ...pointer,
    clientX: start.x + delta.x,
    clientY: start.y + delta.y,
  })
}

export async function dispatchSwipePathAndClick(
  page: Page,
  messageId: string,
  deltas: Array<{ x: number; y: number }>,
): Promise<void> {
  const message = page.getByTestId(tid.message(messageId))
  const row = message.locator("div.group").first()
  await expect(row).toBeVisible()
  await row.evaluate((element) => {
    ;(element as HTMLElement).setPointerCapture = () => {}
  })
  const box = await row.boundingBox()
  if (!box) throw new Error(`message row ${messageId} has no box`)
  const start = { x: box.x + Math.min(100, box.width / 2), y: box.y + box.height / 2 }
  const pointer = { pointerType: "touch", pointerId: 19, isPrimary: true, button: 0 }
  await row.dispatchEvent("pointerdown", { ...pointer, clientX: start.x, clientY: start.y })
  for (const delta of deltas) {
    await row.dispatchEvent("pointermove", {
      ...pointer,
      buttons: 1,
      clientX: start.x + delta.x,
      clientY: start.y + delta.y,
    })
  }
  const release = deltas.at(-1) ?? { x: 0, y: 0 }
  await row.dispatchEvent("pointerup", {
    ...pointer,
    clientX: start.x + release.x,
    clientY: start.y + release.y,
  })
  await row.dispatchEvent("click", {
    clientX: start.x + release.x,
    clientY: start.y + release.y,
  })
}

export async function dispatchLongPress(page: Page, target: Locator): Promise<void> {
  const box = await target.boundingBox()
  if (!box) throw new Error("long-press target has no box")
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  const pointer = { pointerType: "touch", pointerId: 23, isPrimary: true, button: 0 }
  await target.dispatchEvent("pointerdown", { ...pointer, clientX: point.x, clientY: point.y })
  await page.waitForTimeout(550)
  await target.dispatchEvent("pointerup", { ...pointer, clientX: point.x, clientY: point.y })
}

export async function dispatchCancelledAvatarPress(
  target: Locator,
  mode: "move" | "cancel",
): Promise<void> {
  const box = await target.boundingBox()
  if (!box) throw new Error("avatar target has no box")
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  const pointer = { pointerType: "touch", pointerId: 29, isPrimary: true, button: 0 }
  await target.dispatchEvent("pointerdown", { ...pointer, clientX: point.x, clientY: point.y })
  if (mode === "move") {
    await target.dispatchEvent("pointermove", {
      ...pointer,
      buttons: 1,
      clientX: point.x + 20,
      clientY: point.y,
    })
  } else {
    await target.dispatchEvent("pointercancel", { ...pointer, clientX: point.x, clientY: point.y })
  }
  await target.dispatchEvent("click", { clientX: point.x, clientY: point.y })
}

export async function expectTouchActionMenu(
  page: Page,
  message: Locator,
  actionName: string,
): Promise<Locator> {
  const action = page.getByRole("menuitem", { name: actionName })
  await expect.poll(async () => ({
    menuVisible: await action.isVisible(),
    touchMenuCount: await page.locator("[data-message-touch-menu][data-open]").count(),
    perRowTriggerCount: await message.locator(
      '[data-slot="dropdown-menu-trigger"][aria-hidden="true"], [data-slot="context-menu-trigger"]',
    ).count(),
  }), {
    timeout: 3_000,
    message: "shared touch action menu state after same-row mouse then touch input",
  }).toEqual({
    menuVisible: true,
    touchMenuCount: 1,
    perRowTriggerCount: 0,
  })
  return action
}

export async function typeReplyAfterAuthorMention(
  page: Page,
  authorId: string,
  author: { name: string; discriminator: string },
  body: string,
  root: Page | Locator = page,
) {
  const editable = composerEditable(page, root)
  const mention = editable.locator(`[data-type="mention"][data-id="${authorId}"]`)
  await expect(mention).toHaveCount(1)
  await expect(mention).toHaveAttribute("data-label", `${author.name}#${author.discriminator}`)
  await expect(editable).toHaveText(`@${author.name}`)
  await expect(editable).toBeFocused()
  const box = await editable.boundingBox()
  if (!box) throw new Error("reply editor has no box")
  await editable.tap({ position: { x: box.width - 1, y: box.height - 1 } })
  await expect.poll(() => editable.evaluate((element) => {
    const editor = (element as TiptapEditorHTMLElement).editor
    const selection = element.ownerDocument.getSelection()
    if (
      !editor
      || !selection?.isCollapsed
      || !selection.focusNode
      || !element.contains(selection.focusNode)
    ) return null
    const remaining = element.ownerDocument.createRange()
    remaining.selectNodeContents(element)
    remaining.setStart(selection.focusNode, selection.focusOffset)
    const nativePosition = editor.view.posAtDOM(selection.focusNode, selection.focusOffset, 1)
    const model = editor.state.selection
    return {
      ownsFocus: editor.view.dom === element && editor.view.hasFocus(),
      modelCollapsed: model.empty,
      nativePosition,
      modelPosition: model.head,
      positionsMatch: nativePosition === model.head,
      atEnd: remaining.toString() === "" && nativePosition === editor.state.doc.content.size - 1,
    }
  }), { message: "reply typing starts with native and editor carets after the author mention" })
    .toMatchObject({ ownsFocus: true, modelCollapsed: true, positionsMatch: true, atEnd: true })
  await page.keyboard.type(body)
  await expect(mention).toHaveCount(1)
  await expect(editable).toHaveText(`@${author.name} ${body}`)
}

export async function latestSeq(page: Page, channelId: string): Promise<number> {
  const response = await confirmCommunityFixtureApiResponse(page.request.get(`/api/community/channels/${channelId}/messages`, { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS }))
  expect(response.ok()).toBe(true)
  return ((await response.json()) as { page: { latestSeq: number } }).page.latestSeq
}

export type ReadState = {
  lastReadMessageId: string | null
  lastReadSeq: number
}

export async function settledReadState(page: Page, channelId: string): Promise<ReadState> {
  let previous: ReadState | null = null
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const response = await confirmCommunityFixtureApiResponse(page.request.get("/api/community/users/me/read-state", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS }))
    expect(response.ok()).toBe(true)
    const snapshot = await response.json() as { readStates: Array<ReadState & { channelId: string }> }
    const current = snapshot.readStates.find((row) => row.channelId === channelId)
    if (
      current?.lastReadMessageId
      && previous?.lastReadMessageId === current.lastReadMessageId
      && previous.lastReadSeq === current.lastReadSeq
    ) {
      return current
    }
    previous = current ?? null
    await page.waitForTimeout(100)
  }
  throw new Error(`read state did not settle for ${channelId}: ${JSON.stringify(previous)}`)
}

export type SurfaceGetTracker = {
  abortedMessageGets: number
  abortedReadStateGets: number
  failures: string[]
  messageUrls: string[]
  readStateUrls: string[]
  inFlight: () => number
  stop: () => void
}

export function trackSurfaceGets(page: Page, channelId: string): SurfaceGetTracker {
  const observedRequests = new Set<Request>()
  const kind = (request: Request): "messages" | "read-state" | null => {
    if (request.method() !== "GET") return null
    const pathname = new URL(request.url()).pathname
    if (pathname === `/api/community/channels/${channelId}/messages`) return "messages"
    if (pathname === `/api/community/channels/${channelId}/read-state`) return "read-state"
    return null
  }
  const onRequest = (request: Request) => {
    if (kind(request)) observedRequests.add(request)
  }
  const tracker: SurfaceGetTracker = {
    abortedMessageGets: 0,
    abortedReadStateGets: 0,
    failures: [],
    messageUrls: [],
    readStateUrls: [],
    inFlight: () => observedRequests.size,
    stop: () => {
      page.off("request", onRequest)
      page.off("requestfinished", onFinished)
      page.off("requestfailed", onFailed)
    },
  }
  const onFinished = (request: Request) => {
    if (!observedRequests.delete(request)) return
    const requestKind = kind(request)
    if (requestKind === "messages") tracker.messageUrls.push(request.url())
    if (requestKind === "read-state") tracker.readStateUrls.push(request.url())
  }
  const onFailed = (request: Request) => {
    if (!observedRequests.delete(request)) return
    const requestKind = kind(request)
    if (!requestKind) return
    const error = request.failure()?.errorText ?? "unknown request failure"
    if (!error.includes("ERR_ABORTED")) {
      tracker.failures.push(`${requestKind}: ${error}`)
      return
    }
    if (requestKind === "messages") tracker.abortedMessageGets += 1
    else tracker.abortedReadStateGets += 1
  }
  page.on("request", onRequest)
  page.on("requestfinished", onFinished)
  page.on("requestfailed", onFailed)
  return tracker
}

export async function expectReturnReadsAndGets(
  page: Page,
  channelId: string,
  departureReadState: ReadState,
  tracker: SurfaceGetTracker,
) {
  await page.waitForTimeout(300)
  await expect.poll(() => tracker.inFlight()).toBe(0)
  const settledMessageCount = tracker.messageUrls.length
  await page.waitForTimeout(300)
  expect(tracker.inFlight()).toBe(0)
  expect(tracker.messageUrls).toHaveLength(settledMessageCount)
  expect(tracker.messageUrls.length).toBeLessThanOrEqual(2)
  expect(tracker.readStateUrls).toEqual([])
  expect(tracker.messageUrls.filter(url => new URL(url).searchParams.get("entry") === "1").length).toBeLessThanOrEqual(1)
  expect(new Set(tracker.messageUrls).size).toBe(tracker.messageUrls.length)
  const currentReadState = await settledReadState(page, channelId)
  expect(currentReadState.lastReadSeq).toBeGreaterThanOrEqual(departureReadState.lastReadSeq)
  expect(tracker.abortedReadStateGets).toBe(0)
  expect(tracker.abortedMessageGets).toBeLessThanOrEqual(1)
  expect(tracker.failures).toEqual([])
}
