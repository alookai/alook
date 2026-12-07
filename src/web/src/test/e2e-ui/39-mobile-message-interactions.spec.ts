import { CURRENT_COMMUNITY_FIXTURE_HEADERS, confirmCommunityFixtureApiResponse } from "./_fixtures/business-contract"
import { COMMUNITY_CONTRACT_VERSION } from "@alook/shared"
import { CONVERSATION_TAIL_SPACE_PX } from "@/lib/community/conversation-layout"
import type { ElementHandle, Locator, Page, Request, Route, TestInfo } from "@playwright/test"
import type { TiptapEditorHTMLElement } from "@tiptap/react"
import { type CaseActors, expect, test } from "./_fixtures/case-fixture"
import { composerEditable, expectMessageVisible, gotoAfterUserWsAuth, ignoreNextDevToolsPointerCapture, installInputCapability } from "./_fixtures/actions"
import { type CapturedCommunityFrame, type CommunityWsProxy, communityFrameEvents, proxyCommunityWebSockets } from "./_fixtures/community-ws-proxy"
import { tid } from "./_fixtures/testids"

async function waitForCurrentCommunityAuth(proxy: CommunityWsProxy, previousConnection: number) {
  await expect.poll(() => {
    const current = proxy.connectionCount()
    return current > previousConnection && proxy.connectionFrames.some(frame =>
      frame.connectionId === current && frame.direction === "server-to-client"
      && frame.type === "auth.ok" && frame.communityContract === COMMUNITY_CONTRACT_VERSION)
  }).toBe(true)
}

function frameHasMessage(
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

type ScrollerGeometry = {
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

async function settledScrollerGeometry(page: Page): Promise<ScrollerGeometry> {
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

function expectStableScroller(before: ScrollerGeometry, after: ScrollerGeometry): void {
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

function expectSelectionScroller(before: ScrollerGeometry, after: ScrollerGeometry): void {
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

async function sampleReadingPosition(scroller: Locator) {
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

type ReadingPosition = Awaited<ReturnType<typeof sampleReadingPosition>>
type ReadingRoot = ElementHandle<HTMLElement | SVGElement>

async function settledReadingPosition(scroller: Locator): Promise<ReadingPosition> {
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

async function readingRoot(scroller: Locator): Promise<ReadingRoot> {
  const root = await scroller.elementHandle()
  expect(root).not.toBeNull()
  return root!
}

async function expectReadingRootDetached(root: ReadingRoot): Promise<void> {
  await expect.poll(() => root.evaluate(element => element.isConnected)).toBe(false)
}

async function expectReadingRootRecreated(previous: ReadingRoot, scroller: Locator): Promise<void> {
  const current = await readingRoot(scroller)
  expect(await current.evaluate((element, old) => element.isConnected && element !== old, previous)).toBe(true)
  await current.dispose()
  await previous.dispose()
}

async function expectReadingRootRetained(previous: ReadingRoot, scroller: Locator): Promise<void> {
  const current = await readingRoot(scroller)
  expect(await current.evaluate((element, old) => element.isConnected && element === old, previous)).toBe(true)
  await current.dispose()
  await previous.dispose()
}

async function expectOrdinaryReentry(scroller: Locator, before: ReadingPosition, fixture: { id: string; paragraphs: readonly string[] }, tailId: string): Promise<void> {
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

async function expectCanonicalTail(scroller: Locator, messageId: string): Promise<void> {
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

async function clickAuthoritativeOwnerChannelRow(page: Page, channelId: string): Promise<void> {
  const row = page.getByTestId(tid.channelRow(channelId))
  await expect(row).toBeEnabled({ timeout: 20_000 })
  await row.evaluate((element) => (element as HTMLElement).click())
}

async function dispatchSwipe(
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

async function dispatchSwipePathAndClick(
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

async function dispatchLongPress(page: Page, target: Locator): Promise<void> {
  const box = await target.boundingBox()
  if (!box) throw new Error("long-press target has no box")
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  const pointer = { pointerType: "touch", pointerId: 23, isPrimary: true, button: 0 }
  await target.dispatchEvent("pointerdown", { ...pointer, clientX: point.x, clientY: point.y })
  await page.waitForTimeout(550)
  await target.dispatchEvent("pointerup", { ...pointer, clientX: point.x, clientY: point.y })
}

async function dispatchCancelledAvatarPress(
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

async function expectTouchActionMenu(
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

async function typeReplyAfterAuthorMention(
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

async function latestSeq(page: Page, channelId: string): Promise<number> {
  const response = await confirmCommunityFixtureApiResponse(page.request.get(`/api/community/channels/${channelId}/messages`, { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS }))
  expect(response.ok()).toBe(true)
  return ((await response.json()) as { page: { latestSeq: number } }).page.latestSeq
}

type ReadState = {
  lastReadMessageId: string | null
  lastReadSeq: number
}

async function settledReadState(page: Page, channelId: string): Promise<ReadState> {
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

type SurfaceGetTracker = {
  abortedMessageGets: number
  abortedReadStateGets: number
  failures: string[]
  messageUrls: string[]
  readStateUrls: string[]
  inFlight: () => number
  stop: () => void
}

function trackSurfaceGets(page: Page, channelId: string): SurfaceGetTracker {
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

async function expectReturnReadsAndGets(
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

test("mobile taps dismiss keyboard and existing menu without changing draft or messages", async ({ caseActors }) => {
  const actors = await caseActors(["alice"])
  const serverId = await actors.seed.seedServer("alice", `Tap-dismiss-${Date.now()}`)
  const channelId = await actors.seed.seedChannel("alice", serverId, "tap-dismiss")
  const firstId = await actors.seed.seedMessage("alice", channelId, "First dismissal target")
  for (let index = 0; index < 4; index++) {
    await actors.seed.seedMessage("alice", channelId, `Spacing message ${index}`)
  }
  const lastId = await actors.seed.seedMessage("alice", channelId, "Last dismissal target")
  const alice = await actors.asUser("alice", { hasTouch: true })
  await installInputCapability(alice.page, false)
  await alice.page.setViewportSize({ width: 390, height: 844 })
  const proxy = await proxyCommunityWebSockets(alice.context)
  await gotoAfterUserWsAuth(alice.page, `/c/channels/${serverId}/${channelId}`)
  await ignoreNextDevToolsPointerCapture(alice.page)
  const first = alice.page.getByTestId(tid.message(firstId)).getByText("First dismissal target", { exact: true })
  const last = alice.page.getByTestId(tid.message(lastId)).getByText("Last dismissal target", { exact: true })
  const editor = composerEditable(alice.page)
  const beforeSeq = await latestSeq(alice.page, channelId)
  const creates = () => proxy.frames.filter(frame => communityFrameEvents(frame).some(event => event.type === "community:message.create")).length
  const beforeCreates = creates()
  await editor.fill("Keep this draft")
  await expect(editor).toBeFocused()
  await last.tap()
  await expect(editor).not.toBeFocused()
  await expect(alice.page.getByRole("menu")).toHaveCount(0)
  await expect(editor).toHaveText("Keep this draft")
  await last.tap()
  await expect(alice.page.getByRole("menu")).toHaveCount(1)
  const outsidePoint = await first.evaluate(element => {
    const rect = element.getBoundingClientRect()
    const menu = document.querySelector('[role="menu"]')!.getBoundingClientRect()
    return [rect.left + 4, rect.right - 4].map(x => ({ x, y: rect.top + 8 }))
      .find(point => point.y > 0 && point.y < window.innerHeight
        && (point.x < menu.left || point.x > menu.right || point.y < menu.top || point.y > menu.bottom))
  })
  expect(outsidePoint).toBeTruthy()
  await alice.page.touchscreen.tap(outsidePoint!.x, outsidePoint!.y)
  await expect(alice.page.getByRole("menu")).toHaveCount(0)
  await first.tap()
  await expect(alice.page.getByRole("menu")).toHaveCount(1)
  await alice.page.keyboard.press("Escape")
  await expect(alice.page.getByRole("menu")).toHaveCount(0)
  expect(await latestSeq(alice.page, channelId)).toBe(beforeSeq)
  expect(creates()).toBe(beforeCreates)
})

test("same message row recovers its action menu from mouse to touch", async ({ caseActors }) => {
  const actors = await caseActors(["alice"])
  const { asUser } = actors
  const { seedChannel, seedMessage, seedServer } = actors.seed

  const stamp = Date.now()
  const serverId = await seedServer("alice", `Pointer-modality-${stamp}`)
  const channelId = await seedChannel("alice", serverId, "pointer-modality")
  const messageId = await seedMessage("alice", channelId, `pointer modality ${stamp}`)
  const alice = await asUser("alice", { hasTouch: true })
  await installInputCapability(alice.page, false)
  await alice.page.setViewportSize({ width: 390, height: 844 })
  const aliceProxy = await proxyCommunityWebSockets(alice.context)
  await gotoAfterUserWsAuth(alice.page, `/c/channels/${serverId}/${channelId}`)
  await ignoreNextDevToolsPointerCapture(alice.page)

  const message = alice.page.getByTestId(tid.message(messageId))
  const body = message.getByText(`pointer modality ${stamp}`, { exact: true })
  await expect(body).toBeVisible()
  const originalBody = await body.elementHandle()
  expect(originalBody).not.toBeNull()
  const beforeSeq = await latestSeq(alice.page, channelId)
  const messageCreatesBefore = aliceProxy.frames.filter((frame) => (
    communityFrameEvents(frame).some((event) => event.type === "community:message.create")
  )).length

  await body.click()
  await expect(alice.page.getByRole("menuitem")).toHaveCount(0, { timeout: 3_000 })
  expect(await body.evaluate((element, original) => element === original, originalBody)).toBe(true)
  await body.tap()
  const copyAction = await expectTouchActionMenu(alice.page, message, "Copy")
  expect(await body.evaluate((element, original) => element === original, originalBody)).toBe(true)
  await alice.page.keyboard.press("Escape")
  await expect(copyAction).toBeHidden({ timeout: 3_000 })
  expect(await body.evaluate((element, original) => element === original, originalBody)).toBe(true)

  expect(await latestSeq(alice.page, channelId)).toBe(beforeSeq)
  expect(aliceProxy.frames.filter((frame) => (
    communityFrameEvents(frame).some((event) => event.type === "community:message.create")
  ))).toHaveLength(messageCreatesBefore)
})

test("Message row recovers after a swipe loses pointer capture before finger-up", async ({ caseActors }) => {
  const actors = await caseActors(["alice", "bob"])
  const { seedChannel, seedJoinServer, seedMessage, seedServer } = actors.seed
  const serverId = await seedServer("alice", "Interrupted touch")
  await seedJoinServer("alice", "bob", serverId)
  const channelId = await seedChannel("alice", serverId, "interrupted-touch")
  const body = "Check this draft."
  const messageId = await seedMessage("bob", channelId, body)
  const { context, page } = await actors.asUser("alice", { hasTouch: true, viewport: { width: 390, height: 844 } })
  await installInputCapability(page, false)
  await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)

  const row = page.getByTestId(tid.message(messageId)).locator("[data-page-swipe-reply-row]")
  const list = page.getByTestId(tid.messageScroller).locator("[data-message-list-content]")
  await expect(list).toHaveAttribute("data-read-position-ready", "true")
  await expect(row.locator('[data-message-renderer="current"]')).toBeVisible()
  await expect(row.getByText(body)).toBeInViewport()
  await expect(row).toHaveCSS("transform", "none")
  const [box, text] = await Promise.all([row.boundingBox(), row.getByText(body).boundingBox()])
  if (!box || !text) throw new Error("The swipe target has no layout box")
  const start = { x: box.x + box.width * 0.75, y: text.y + text.height / 2, id: 1 }
  expect(await row.evaluate((element, point) => element.contains(document.elementFromPoint(point.x, point.y)), start)).toBe(true)
  const end = { ...start, x: start.x - 76 }
  const captures = await row.evaluateHandle(element => {
    // Let the capture-loss probe run without native scroll cancelling the touch.
    element.addEventListener("touchmove", event => { event.preventDefault() }, { passive: false })
    const events = { got: [] as number[], lost: [] as number[] }
    element.addEventListener("gotpointercapture", (event) => {
      if (event.target === element) events.got.push((event as PointerEvent).pointerId)
    })
    element.addEventListener("lostpointercapture", (event) => {
      if (event.target === element) events.lost.push((event as PointerEvent).pointerId)
    })
    return events
  })
  const reply = page.locator('[data-slot="composer-reply-preview"]')
  const input = await context.newCDPSession(page)
  const beginSwipe = async () => {
    await input.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [start] })
    await input.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ ...start, x: start.x - 12 }] })
    await input.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [end] })
    await input.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ ...end, x: end.x - 2 }] })
    await expect.poll(() => row.evaluate(element => (element as HTMLElement).style.transform)).toMatch(/^translate3d\(-/)
  }
  try {
    await beginSwipe()
    await expect.poll(() => captures.evaluate(events => events.got.length)).toBe(1)
    const pointerId = await captures.evaluate(events => events.got[0])
    await row.evaluate((element, id) => {
      if (!element.hasPointerCapture(id)) throw new Error("The row did not capture the swipe pointer")
      element.releasePointerCapture(id)
    }, pointerId)
    await input.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ ...end, x: end.x - 4 }] })
    await expect.poll(() => captures.evaluate(events => events.lost)).toEqual([pointerId])
    await expect(row).toHaveCSS("transform", "none")
    await expect(reply).toHaveCount(0)
    await input.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
    await expect(reply).toHaveCount(0)

    await beginSwipe()
    await expect.poll(() => captures.evaluate(events => events.got.length)).toBe(2)
    await expect(reply).toHaveCount(0)
    await input.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
    await expect.poll(() => captures.evaluate(events => events.lost.length)).toBe(2)
    await expect(row).toHaveCSS("transform", "none")
    await expect(reply).toHaveCount(1)
    await expect(reply).toContainText(body)
    await expect(composerEditable(page).locator(`[data-type="mention"][data-id="${actors.userId("bob")}"]`)).toHaveCount(1)
  } finally {
    await input.detach()
    await captures.dispose()
  }
})

test("mobile reply, avatar mention, and typing rail keep exact backend and WS identity", async ({ caseActors }, testInfo) => {
  test.setTimeout(240_000)
  const actors = await caseActors(["alice", "bob"])
  const { asUser, userId } = actors
  const { memberInfo, seedChannel, seedDm, seedJoinServer, seedMessage, seedServer, seedThread } = actors.seed

  const stamp = Date.now()
  const serverName = `Mobile-interactions-${stamp}`
  const serverId = await seedServer("alice", serverName)
  const channelId = await seedChannel("alice", serverId, "mobile-interactions")
  await seedJoinServer("alice", "bob", serverId)
  const channelBobMessageId = await seedMessage("bob", channelId, `channel **target** ${stamp}`)
  const channelBobSecondMessageId = await seedMessage("bob", channelId, `channel _alternate_ ${stamp}`)
  const channelScrollLines = Array.from({ length: 80 }, (_, index) => `scroll restoration line ${index} ${stamp}`)
  const channelScrollMessageId = await seedMessage("alice", channelId, channelScrollLines.join("\n\n"))
  const openerId = await seedMessage("bob", channelId, `thread opener ${stamp}`)
  const threadId = await seedThread("alice", openerId, `mobile-thread-${stamp}`)
  const threadBobMessageId = await seedMessage("bob", threadId, `thread **target** ${stamp}`)
  const dmId = await seedDm("alice", userId("bob"))
  for (let index = 0; index < 24; index += 1) {
    await seedMessage(index % 2 === 0 ? "alice" : "bob", dmId, `dm scroll row ${index} ${stamp}`)
  }
  const dmScrollLines = Array.from({ length: 70 }, (_, index) => `dm scroll line ${index} ${stamp}`)
  const dmScrollMessageId = await seedMessage("bob", dmId, dmScrollLines.join("\n\n"))
  const bobInfo = await memberInfo("alice", serverId, userId("bob"))
  const aliceInfo = await memberInfo("alice", serverId, userId("alice"))
  const replyAuthorMention = `@${bobInfo.name}#${bobInfo.discriminator}`

  const alice = await asUser("alice", { hasTouch: true })
  const bob = await asUser("bob")
  await installInputCapability(alice.page, false)
  await alice.page.setViewportSize({ width: 390, height: 844 })
  await bob.page.setViewportSize({ width: 390, height: 844 })
  const aliceProxy = await proxyCommunityWebSockets(alice.context)
  const bobProxy = await proxyCommunityWebSockets(bob.context)
  await gotoAfterUserWsAuth(alice.page, `/c/channels/${serverId}/${channelId}`)
  await gotoAfterUserWsAuth(bob.page, `/c/channels/${serverId}/${channelId}`)
  await ignoreNextDevToolsPointerCapture(alice.page)
  await ignoreNextDevToolsPointerCapture(bob.page)
  await expect(composerEditable(alice.page)).toBeVisible()
  await expect(composerEditable(bob.page)).toBeVisible()
  await expect(alice.page.getByTestId(tid.message(channelBobMessageId))).toBeVisible()
  const channelWsReadyId = await seedMessage("alice", channelId, `channel ws ready ${stamp}`)
  await expect.poll(() => bobProxy.frames.some((frame) => (
    frameHasMessage(frame, channelId, channelWsReadyId)
  )), { timeout: 20_000 }).toBe(true)

  const channelTarget = alice.page.getByTestId(tid.message(channelBobMessageId))
  const beforeTapSeq = await latestSeq(alice.page, channelId)
  const channelAvatar = channelTarget.getByRole("button", {
    name: `Open ${bobInfo.name} profile; long press to mention`,
  })
  await dispatchCancelledAvatarPress(channelAvatar, "move")
  await expect(alice.page.getByTestId(tid.profileCard)).toBeHidden()
  await dispatchCancelledAvatarPress(channelAvatar, "cancel")
  await expect(alice.page.getByTestId(tid.profileCard)).toBeHidden()
  const profileCard = alice.page.getByTestId(tid.profileCard)
  await expect(async () => {
    await channelAvatar.click({ timeout: 5_000 })
    await expect(profileCard).toBeVisible({ timeout: 5_000 })
  }).toPass({ timeout: 30_000 })
  const mobileProfileSheet = alice.page.locator('[data-slot="sheet-content"][data-side="bottom"]')
  await expect(mobileProfileSheet).toHaveCSS("border-top-width", "0px")
  await alice.page.keyboard.press("Escape")
  await expect(alice.page.getByTestId(tid.profileCard)).toBeHidden()
  const manualMentionEditable = composerEditable(alice.page)
  await manualMentionEditable.click()
  await manualMentionEditable.pressSequentially(`@${bobInfo.name.slice(0, 3)}`)
  await alice.page.getByTestId(tid.mentionOption(bobInfo.id)).click()
  await expect(manualMentionEditable).toContainText(`@${bobInfo.name}`)
  await manualMentionEditable.fill("")
  expect(await latestSeq(alice.page, channelId)).toBe(beforeTapSeq)

  const beforeRejectedSwipeSeq = await latestSeq(alice.page, channelId)
  const beforeRejectedSwipeFrames = bobProxy.frames.length
  await dispatchSwipePathAndClick(alice.page, channelBobMessageId, [
    { x: -76, y: 1 },
    { x: 0, y: 1 },
  ])
  await expect(alice.page.getByText("Replying to", { exact: false })).toHaveCount(0)
  await expect(alice.page.getByRole("menuitem")).toHaveCount(0)
  await dispatchSwipePathAndClick(alice.page, channelBobMessageId, [{ x: -32, y: 1 }])
  await expect(alice.page.getByText("Replying to", { exact: false })).toHaveCount(0)
  await expect(alice.page.getByRole("menuitem")).toHaveCount(0)
  await dispatchSwipe(alice.page, channelBobMessageId, { x: 6, y: 48 })
  await expect(alice.page.getByText("Replying to", { exact: false })).toHaveCount(0)
  await dispatchSwipe(alice.page, channelBobMessageId, { x: 72, y: 2 })
  await expect(alice.page.getByText("Replying to", { exact: false })).toHaveCount(0)
  expect(await latestSeq(alice.page, channelId)).toBe(beforeRejectedSwipeSeq)
  expect(bobProxy.frames).toHaveLength(beforeRejectedSwipeFrames)

  await dispatchSwipe(alice.page, channelBobMessageId, { x: -72, y: 2 })
  const replyPreview = alice.page.locator('[data-slot="composer-reply-preview"]')
  await expect(replyPreview).toHaveText(`Replying to ${bobInfo.name} · channel target ${stamp}`)
  await expect(composerEditable(alice.page).locator(`[data-type="mention"][data-id="${userId("bob")}"]`)).toHaveCount(1)
  await alice.page.getByRole("button", { name: "Cancel reply" }).click()
  await expect(replyPreview).toHaveCount(0)
  expect(await latestSeq(alice.page, channelId)).toBe(beforeRejectedSwipeSeq)

  await dispatchSwipe(alice.page, channelBobSecondMessageId, { x: -72, y: 2 })
  await expect(replyPreview).toHaveText(`Replying to ${bobInfo.name} · channel alternate ${stamp}`)
  await expect(composerEditable(alice.page).locator(`[data-type="mention"][data-id="${userId("bob")}"]`)).toHaveCount(1)
  const replyBody = `swipe reply ${stamp}`
  const replyContent = `${replyAuthorMention} ${replyBody}`
  const replyResponsePromise = alice.page.waitForResponse((response) => (
    response.request().method() === "POST"
    && new URL(response.url()).pathname === `/api/community/channels/${channelId}/messages`
  ))
  await typeReplyAfterAuthorMention(alice.page, userId("bob"), bobInfo, replyBody)
  await alice.page.getByTestId(tid.composerSend).click()
  const replyResponse = await replyResponsePromise
  expect(replyResponse.status()).toBe(201)
  const replyPayload = await replyResponse.json() as {
    message: { id: string; content: string; replyToId: string | null }
  }
  expect(replyPayload.message.replyToId).toBe(channelBobSecondMessageId)
  expect(replyPayload.message.content).toBe(replyContent)
  await expect.poll(() => bobProxy.frames.some((frame) => (
    communityFrameEvents(frame).some((event) => (
      event.type === "community:message.create"
      && event.channelId === channelId
      && event.message?.id === replyPayload.message.id
      && event.message.content === replyContent
      && (event.message as { replyTo?: { id: string } }).replyTo?.id === channelBobSecondMessageId
    ))
  )), { timeout: 20_000 }).toBe(true)
  await expectMessageVisible(bob.page, replyBody)
  await expect(bob.page.getByTestId(tid.message(replyPayload.message.id))).toContainText(`@${bobInfo.name}`)

  const aliceBeforeThread = aliceProxy.connectionCount()
  const bobBeforeThread = bobProxy.connectionCount()
  await alice.page.goto(`/c/channels/${serverId}/${threadId}`, { waitUntil: "commit" })
  await bob.page.goto(`/c/channels/${serverId}/${threadId}`, { waitUntil: "commit" })
  await Promise.all([waitForCurrentCommunityAuth(aliceProxy, aliceBeforeThread), waitForCurrentCommunityAuth(bobProxy, bobBeforeThread)])
  await ignoreNextDevToolsPointerCapture(alice.page)
  await ignoreNextDevToolsPointerCapture(bob.page)
  const aliceThread = alice.page.getByTestId(tid.threadSplitPanel)
  const bobThread = bob.page.getByTestId(tid.threadSplitPanel)
  const aliceThreadComposer = composerEditable(alice.page, aliceThread)
  await expect(async () => {
    expect(await aliceThreadComposer.count()).toBe(1)
    expect(await aliceThreadComposer.isVisible()).toBe(true)
  }).toPass({ timeout: 10_000 })
  const bobThreadComposer = composerEditable(bob.page, bobThread)
  await expect(async () => {
    expect(await bobThreadComposer.count()).toBe(1)
    expect(await bobThreadComposer.isVisible()).toBe(true)
  }).toPass({ timeout: 10_000 })
  const threadTarget = alice.page.getByTestId(tid.message(threadBobMessageId))
  await expect(async () => {
    expect(await threadTarget.count()).toBe(1)
    expect(await threadTarget.isVisible()).toBe(true)
  }).toPass({ timeout: 10_000 })
  const restingThreadGap = await alice.page.evaluate(({ targetId, composerId, threadPanelTestId }) => {
    const target = document.querySelector(`[data-testid="${threadPanelTestId}"]`)?.querySelector(`[data-testid="${targetId}"]`)?.getBoundingClientRect()
    const composer = document.querySelector(`[data-testid="${threadPanelTestId}"]`)?.querySelector(`[data-testid="${composerId}"]`)?.getBoundingClientRect()
    return target && composer ? composer.top - target.bottom : null
  }, {
    targetId: tid.message(threadBobMessageId),
    composerId: tid.channelComposerShell,
    threadPanelTestId: tid.threadSplitPanel,
  })
  expect(restingThreadGap).not.toBeNull()
  expect(restingThreadGap!).toBeGreaterThanOrEqual(39)
  expect(restingThreadGap!).toBeLessThanOrEqual(41)
  const threadWsReadyId = await seedMessage("alice", threadId, `thread ws ready ${stamp}`)
  await expect.poll(() => bobProxy.frames.some((frame) => (
    frameHasMessage(frame, threadId, threadWsReadyId)
  )), { timeout: 20_000 }).toBe(true)
  const editable = composerEditable(alice.page, aliceThread)
  await editable.fill("openerhere")
  await editable.click()
  for (let index = 0; index < 4; index += 1) await alice.page.keyboard.press("ArrowLeft")
  await dispatchLongPress(
    alice.page,
    alice.page.locator("[data-thread-opener]").getByRole("button", {
      name: `Open ${bobInfo.name} profile; long press to mention`,
    }),
  )
  await expect(editable).toHaveText(`opener @${bobInfo.name} here`)
  await expect(editable.locator(".mention-highlight")).toHaveText(`@${bobInfo.name}`)

  const ownThreadAvatar = aliceThread.getByTestId(tid.message(threadWsReadyId)).getByRole("button", {
    name: `Open ${aliceInfo.name} profile`,
    exact: true,
  })
  await expect(ownThreadAvatar).toBeVisible()
  await editable.fill("selfcheck")
  await dispatchLongPress(alice.page, ownThreadAvatar)
  await expect(editable).toHaveText("selfcheck")
  await expect(editable.locator(".mention-highlight")).toHaveCount(0)
  await ownThreadAvatar.click()
  await expect(alice.page.getByTestId(tid.profileCard)).toBeVisible()
  await alice.page.keyboard.press("Escape")
  await expect(alice.page.getByTestId(tid.profileCard)).toBeHidden()

  await editable.fill("helloworld")
  await editable.click()
  for (let index = 0; index < 5; index += 1) await alice.page.keyboard.press("ArrowLeft")
  const avatar = threadTarget.getByRole("button", {
    name: `Open ${bobInfo.name} profile; long press to mention`,
  })
  await dispatchLongPress(alice.page, avatar)
  const mentionBody = `hello @${bobInfo.name}#${bobInfo.discriminator} world`
  await expect(editable).toHaveText(`hello @${bobInfo.name} world`)
  const insertedMention = editable.locator(".mention-highlight")
  await expect(insertedMention).toHaveText(`@${bobInfo.name}`)
  await expect(insertedMention).toHaveAttribute("data-id", userId("bob"))
  await expect(insertedMention).toHaveAttribute(
    "data-label",
    `${bobInfo.name}#${bobInfo.discriminator}`,
  )

  const mentionResponsePromise = alice.page.waitForResponse((response) => (
    response.request().method() === "POST"
    && new URL(response.url()).pathname === `/api/community/channels/${threadId}/messages`
  ))
  await aliceThread.getByTestId(tid.composerSend).click()
  const mentionResponse = await mentionResponsePromise
  expect(mentionResponse.status()).toBe(201)
  const mentionPayload = await mentionResponse.json() as {
    message: { id: string; content: string; replyToId: string | null }
  }
  expect(mentionPayload.message).toMatchObject({ content: mentionBody, replyToId: null })
  await expect.poll(() => bobProxy.frames.some((frame) => (
    frameHasMessage(frame, threadId, mentionPayload.message.id)
    && communityFrameEvents(frame).some((event) => event.type === "community:mention.create")
  )), { timeout: 20_000 }).toBe(true)
  await expect(bob.page.getByTestId(tid.message(mentionPayload.message.id))).toBeVisible()

  await dispatchSwipe(alice.page, threadBobMessageId, { x: -72, y: 1 })
  await expect(replyPreview).toHaveText(`Replying to ${bobInfo.name} · thread target ${stamp}`)
  await expect(composerEditable(alice.page, aliceThread).locator(`[data-type="mention"][data-id="${userId("bob")}"]`)).toHaveCount(1)
  const threadReplyBody = `thread swipe reply ${stamp}`
  const threadReplyContent = `${replyAuthorMention} ${threadReplyBody}`
  const threadReplyResponsePromise = alice.page.waitForResponse((response) => (
    response.request().method() === "POST"
    && new URL(response.url()).pathname === `/api/community/channels/${threadId}/messages`
  ))
  await typeReplyAfterAuthorMention(alice.page, userId("bob"), bobInfo, threadReplyBody, aliceThread)
  await aliceThread.getByTestId(tid.composerSend).click()
  const threadReplyResponse = await threadReplyResponsePromise
  expect(threadReplyResponse.status()).toBe(201)
  const threadReplyPayload = await threadReplyResponse.json() as {
    message: { id: string; content: string; replyToId: string | null }
  }
  expect(threadReplyPayload.message.replyToId).toBe(threadBobMessageId)
  expect(threadReplyPayload.message.content).toBe(threadReplyContent)
  await expect.poll(() => bobProxy.frames.some((frame) => (
    communityFrameEvents(frame).some((event) => (
      event.type === "community:message.create"
      && event.channelId === threadId
      && event.message?.id === threadReplyPayload.message.id
      && event.message.content === threadReplyContent
      && (event.message as { replyTo?: { id: string } }).replyTo?.id === threadBobMessageId
    ))
  )), { timeout: 20_000 }).toBe(true)
  const receivedThreadReply = bob.page.getByTestId(tid.message(threadReplyPayload.message.id))
  await expect(receivedThreadReply).toContainText(threadReplyBody)
  await expect(receivedThreadReply).toContainText(`@${bobInfo.name}`)

  const aliceBeforeReturn = aliceProxy.connectionCount()
  const bobBeforeReturn = bobProxy.connectionCount()
  await alice.page.goto(`/c/channels/${serverId}/${channelId}`, { waitUntil: "commit" })
  await bob.page.goto(`/c/channels/${serverId}/${channelId}`, { waitUntil: "commit" })
  await Promise.all([waitForCurrentCommunityAuth(aliceProxy, aliceBeforeReturn), waitForCurrentCommunityAuth(bobProxy, bobBeforeReturn)])
  await ignoreNextDevToolsPointerCapture(alice.page)
  await ignoreNextDevToolsPointerCapture(bob.page)
  const aliceReturnedComposer = composerEditable(alice.page)
  await expect(async () => {
    expect(await aliceReturnedComposer.count()).toBe(1)
    expect(await aliceReturnedComposer.isVisible()).toBe(true)
  }).toPass({ timeout: 10_000 })
  const bobReturnedComposer = composerEditable(bob.page)
  await expect(async () => {
    expect(await bobReturnedComposer.count()).toBe(1)
    expect(await bobReturnedComposer.isVisible()).toBe(true)
  }).toPass({ timeout: 10_000 })
  const returnedReply = alice.page.getByTestId(tid.message(replyPayload.message.id))
  await expect(async () => {
    expect(await returnedReply.count()).toBe(1)
    expect(await returnedReply.isVisible()).toBe(true)
  }).toPass({ timeout: 10_000 })
  const typingWsReadyId = await seedMessage("bob", channelId, `typing ws ready ${stamp}`)
  await expect.poll(() => aliceProxy.frames.some((frame) => (
    frameHasMessage(frame, channelId, typingWsReadyId)
  )), { timeout: 20_000 }).toBe(true)
  await expect(alice.page.getByTestId(tid.message(typingWsReadyId))).toBeVisible()
  await alice.page.getByTestId(tid.messageScroller).evaluate((element) => {
    element.scrollTop = element.scrollHeight
    element.dispatchEvent(new Event("scroll"))
  })
  const channelScrollerBeforeTyping = await settledScrollerGeometry(alice.page)
  const beforeTypingSeq = await latestSeq(alice.page, channelId)
  const bobEditable = composerEditable(bob.page)
  await expect(async () => {
    await bobEditable.fill("")
    await bobEditable.pressSequentially("typing geometry")
    await expect(alice.page.getByTestId(tid.typingIndicator)).toBeVisible({ timeout: 4_000 })
  }).toPass({ timeout: 20_000 })
  await expect.poll(() => aliceProxy.frames.some((frame) => (
    communityFrameEvents(frame).some((event) => (
      event.type === "community:typing.start" && event.channelId === channelId
    ))
  )), { timeout: 20_000 }).toBe(true)
  const channelScrollerDuringTyping = await settledScrollerGeometry(alice.page)
  expectStableScroller(channelScrollerBeforeTyping, channelScrollerDuringTyping)

  const geometry = await alice.page.evaluate(({
    scrollerId,
    railId,
    composerId,
    indicatorId,
    replyMessageTestId,
  }) => {
    const rect = (element: Element | null) => element?.getBoundingClientRect() ?? null
    return {
      scroller: rect(document.querySelector(`[data-testid="${scrollerId}"]`)),
      occlusion: Number(document.querySelector<HTMLElement>(`[data-testid="${scrollerId}"]`)!.dataset.composerOcclusion ?? 0),
      rail: rect(document.querySelector(`[data-testid="${railId}"]`)),
      indicator: rect(document.querySelector(`[data-testid="${indicatorId}"]`)),
      composer: rect(document.querySelector(`[data-testid="${composerId}"]`)),
      finalMessage: rect(document.querySelector(`[data-testid="${replyMessageTestId}"]`)),
      contentPaddingBottom: Number.parseFloat(getComputedStyle(
        document.querySelector<HTMLElement>("[data-message-list-content]")!,
      ).paddingBottom),
      horizontalOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  }, {
    scrollerId: tid.messageScroller,
    railId: tid.composerAccessoryRail,
    composerId: tid.channelComposerShell,
    indicatorId: tid.typingIndicator,
    replyMessageTestId: tid.message(typingWsReadyId),
  })
  expect(geometry.contentPaddingBottom).toBe(0)
  const readableBottom = geometry.scroller!.bottom - geometry.occlusion
  expect(geometry.occlusion).toBeGreaterThan(0)
  expect(Math.abs(geometry.scroller!.bottom - geometry.composer!.top)).toBeLessThanOrEqual(1)
  expect(Math.abs(readableBottom - (geometry.composer!.top - 40))).toBeLessThanOrEqual(1)
  expect(geometry.rail!.bottom).toBeLessThanOrEqual(geometry.composer!.top + 1)
  expect(geometry.indicator!.height).toBe(32)
  expect(Math.abs(geometry.composer!.top - geometry.indicator!.bottom - 4)).toBeLessThanOrEqual(1)
  expect(geometry.composer!.top - geometry.finalMessage!.bottom).toBeGreaterThanOrEqual(39)
  expect(geometry.composer!.top - geometry.finalMessage!.bottom).toBeLessThanOrEqual(41)
  expect(geometry.finalMessage!.bottom).toBeLessThanOrEqual(readableBottom + 1)
  expect(geometry.horizontalOverflow).toBeLessThanOrEqual(0)

  const scroller = alice.page.getByTestId(tid.messageScroller)
  await scroller.evaluate((element) => {
    element.scrollTop = 0
    element.dispatchEvent(new Event("scroll"))
  })
  await expect(alice.page.getByTestId(tid.scrollToPresent)).toBeVisible()
  const scrollTypingGeometry = await alice.page.evaluate((ids) => {
    const rect = (element: Element | null) => element?.getBoundingClientRect() ?? null
    return {
      scroller: rect(document.querySelector(`[data-testid="${ids.scroller}"]`)),
      occlusion: Number(document.querySelector<HTMLElement>(`[data-testid="${ids.scroller}"]`)!.dataset.composerOcclusion ?? 0),
      rail: rect(document.querySelector(`[data-testid="${ids.rail}"]`)),
      scroll: rect(document.querySelector(`[data-testid="${ids.scroll}"]`)),
      indicator: rect(document.querySelector(`[data-testid="${ids.indicator}"]`)),
    }
  }, {
    scroller: tid.messageScroller,
    rail: tid.composerAccessoryRail,
    scroll: tid.scrollToPresent,
    indicator: tid.typingIndicator,
  })
  expect(scrollTypingGeometry.rail!.bottom).toBeLessThanOrEqual(scrollTypingGeometry.scroller!.bottom + 1)
  expect(scrollTypingGeometry.scroll!.bottom).toBeLessThanOrEqual(scrollTypingGeometry.scroller!.bottom + 1)
  expect(Math.abs(scrollTypingGeometry.scroller!.bottom - scrollTypingGeometry.indicator!.bottom - 4))
    .toBeLessThanOrEqual(1)

  await alice.page.getByTestId(tid.scrollToPresent).click()
  await expect(alice.page.getByTestId(tid.scrollToPresent)).toHaveCount(0)
  await bobEditable.pressSequentially(" selection")
  await expect(alice.page.getByTestId(tid.typingIndicator)).toBeVisible({ timeout: 4_000 })
  const channelScrollerBeforeSelection = await settledScrollerGeometry(alice.page)
  const finalChannelMessage = alice.page.getByTestId(tid.message(typingWsReadyId))
  await finalChannelMessage.getByText(`typing ws ready ${stamp}`, { exact: true }).tap()
  const shareAsImage = await expectTouchActionMenu(
    alice.page,
    finalChannelMessage,
    "Share as Image",
  )
  await shareAsImage.click({ timeout: 3_000 })
  await expect(alice.page.getByTestId(tid.messageSelectionToolbar)).toBeVisible()
  const channelScrollerDuringSelection = await settledScrollerGeometry(alice.page)
  expectSelectionScroller(channelScrollerBeforeSelection, channelScrollerDuringSelection)
  const selectionTypingGeometry = await alice.page.evaluate((ids) => {
    const rect = (element: Element | null) => element?.getBoundingClientRect() ?? null
    const typingIndicator = document.querySelector<HTMLElement>(`[data-testid="${ids.indicator}"]`)
    return {
      finalMessage: rect(document.querySelector(`[data-testid="${ids.finalMessage}"]`)),
      scroller: rect(document.querySelector(`[data-testid="${ids.scroller}"]`)),
      occlusion: Number(document.querySelector<HTMLElement>(`[data-testid="${ids.scroller}"]`)!.dataset.composerOcclusion ?? 0),
      rail: rect(document.querySelector(`[data-testid="${ids.rail}"]`)),
      selection: rect(document.querySelector(`[data-testid="${ids.selection}"]`)),
      indicator: rect(typingIndicator),
      composer: rect(document.querySelector(`[data-testid="${ids.composer}"]`)),
    }
  }, {
    finalMessage: tid.message(typingWsReadyId),
    scroller: tid.messageScroller,
    rail: tid.composerAccessoryRail,
    selection: tid.messageSelectionToolbar,
    indicator: tid.typingIndicator,
    composer: tid.channelComposerShell,
  })
  expect(selectionTypingGeometry.rail).toBeNull()
  expect(selectionTypingGeometry.selection!.top).toBeGreaterThanOrEqual(selectionTypingGeometry.composer!.top - 1)
  expect(selectionTypingGeometry.selection!.bottom).toBeLessThanOrEqual(selectionTypingGeometry.composer!.bottom + 1)
  expect(selectionTypingGeometry.scroller!.bottom).toBeLessThanOrEqual(selectionTypingGeometry.composer!.top + 1)
  expect(selectionTypingGeometry.finalMessage!.bottom).toBeLessThanOrEqual(selectionTypingGeometry.scroller!.bottom + 1)
  expect(selectionTypingGeometry.indicator).toBeNull()
  await alice.page.getByRole("button", { name: "Cancel message selection" }).click()
  const channelScrollerAfterSelection = await settledScrollerGeometry(alice.page)
  expectStableScroller(channelScrollerBeforeSelection, channelScrollerAfterSelection)

  await bobEditable.fill("")
  await expect(alice.page.getByTestId(tid.typingIndicator)).toBeHidden({ timeout: 15_000 })
  expect(await latestSeq(alice.page, channelId)).toBe(beforeTypingSeq)

  const dmSeqBeforeDirect = await latestSeq(alice.page, dmId)
  const directDmBody = `profile direct dm ${stamp}`
  await finalChannelMessage.getByRole("button", {
    name: `Open ${bobInfo.name} profile; long press to mention`,
  }).click()
  const directProfileCard = alice.page.getByTestId(tid.profileCard)
  await expect(directProfileCard).toBeVisible()
  await directProfileCard.getByPlaceholder(`Message @${bobInfo.name}`).fill(directDmBody)
  const directPostPath = `/api/community/channels/${dmId}/messages`
  let directStatus: number | undefined
  let directPayload: { message: { id: string } } | undefined
  const captureDirectResponse = async (route: Route) => {
    if (route.request().method() !== "POST") {
      await route.continue()
      return
    }
    const response = await route.fetch()
    directPayload = await response.json() as { message: { id: string } }
    directStatus = response.status()
    await route.fulfill({ response })
  }
  await alice.page.route(`**${directPostPath}`, captureDirectResponse)
  await directProfileCard.getByRole("button", { name: "Send message" }).click()
  await expect.poll(() => directStatus).toBe(201)
  await alice.page.unroute(`**${directPostPath}`, captureDirectResponse)
  expect(directPayload).toMatchObject({ message: { id: expect.any(String) } })
  await expect.poll(() => new URL(alice.page.url()).pathname).toBe(`/c/me/${dmId}`)
  expect(await latestSeq(alice.page, dmId)).toBe(dmSeqBeforeDirect + 1)
  await expect.poll(() => bobProxy.frames.filter((frame) => (
    frameHasMessage(frame, dmId, directPayload!.message.id)
  )).length).toBe(1)
  const bobBeforeDm = bobProxy.connectionCount()
  await bob.page.goto(`/c/me/${dmId}`, { waitUntil: "commit" })
  await waitForCurrentCommunityAuth(bobProxy, bobBeforeDm)
  await ignoreNextDevToolsPointerCapture(alice.page)
  await ignoreNextDevToolsPointerCapture(bob.page)
  await expect(composerEditable(alice.page)).toBeVisible()
  const bobColdDmComposer = composerEditable(bob.page)
  await expect(async () => {
    expect(await bobColdDmComposer.count()).toBe(1)
    expect(await bobColdDmComposer.isVisible()).toBe(true)
  }).toPass({ timeout: 10_000 })
  const dmWsReadyId = await seedMessage("bob", dmId, `dm **reply target** ${stamp}`)
  await expect.poll(() => aliceProxy.frames.some((frame) => (
    frameHasMessage(frame, dmId, dmWsReadyId)
  )), { timeout: 20_000 }).toBe(true)
  const dmReplyTarget = alice.page.getByTestId(tid.message(dmWsReadyId))
  const dmScrollToPresent = alice.page.getByTestId(tid.scrollToPresent)
  await expect(dmReplyTarget.or(dmScrollToPresent).first()).toBeVisible()
  if (!(await dmReplyTarget.isVisible())) {
    try {
      await dmScrollToPresent.click({ timeout: 3_000 })
    } catch (error) {
      if (!(await dmReplyTarget.isVisible())) throw error
    }
  }
  await expect(dmReplyTarget).toBeVisible()
  const dmEditable = composerEditable(alice.page)
  const manualDmDraft = `before @${bobInfo.name}#${bobInfo.discriminator} after`
  await dmEditable.fill(manualDmDraft)
  await dispatchSwipe(alice.page, dmWsReadyId, { x: -72, y: 1 })
  await expect(replyPreview).toHaveText(`Replying to ${bobInfo.name} · dm reply target ${stamp}`)
  await expect(dmEditable).toHaveText(manualDmDraft)
  await expect(dmEditable.locator('[data-type="mention"]')).toHaveCount(0)
  await alice.page.getByRole("button", { name: "Cancel reply", exact: true }).click()
  await expect(replyPreview).toHaveCount(0)
  await expect(dmEditable).toHaveText(manualDmDraft)
  await dmEditable.fill("")
  await dispatchSwipe(alice.page, dmWsReadyId, { x: -72, y: 1 })
  await expect(replyPreview).toHaveText(`Replying to ${bobInfo.name} · dm reply target ${stamp}`)
  await expect(dmEditable).toHaveText("")
  await expect(dmEditable.locator('[data-type="mention"]')).toHaveCount(0)
  await expect(dmEditable).toBeFocused()
  const dmReplyBody = `dm swipe reply ${stamp}`
  const dmReplyContent = dmReplyBody
  const dmReplyResponsePromise = alice.page.waitForResponse((response) => (
    response.request().method() === "POST"
    && new URL(response.url()).pathname === `/api/community/channels/${dmId}/messages`
  ))
  await dmEditable.pressSequentially(dmReplyBody)
  await expect(dmEditable).toHaveText(dmReplyBody)
  await expect(dmEditable.locator('[data-type="mention"]')).toHaveCount(0)
  await alice.page.getByTestId(tid.composerSend).click()
  const dmReplyResponse = await dmReplyResponsePromise
  expect(dmReplyResponse.status()).toBe(201)
  const dmReplyPayload = await dmReplyResponse.json() as {
    message: { id: string; content: string; replyToId: string | null }
  }
  expect(dmReplyPayload.message.replyToId).toBe(dmWsReadyId)
  expect(dmReplyPayload.message.content).toBe(dmReplyContent)
  await expect.poll(() => bobProxy.frames.some((frame) => (
    communityFrameEvents(frame).some((event) => (
      event.type === "community:message.create"
      && event.channelId === dmId
      && event.message?.id === dmReplyPayload.message.id
      && event.message.content === dmReplyContent
      && (event.message as { replyTo?: { id: string } }).replyTo?.id === dmWsReadyId
    ))
  )), { timeout: 20_000 }).toBe(true)
  const receivedDmReply = bob.page.getByTestId(tid.message(dmReplyPayload.message.id))
  await expect(receivedDmReply).toContainText(dmReplyBody)
  const beforeDmTypingSeq = await latestSeq(alice.page, dmId)
  const dmScrollerBeforeTyping = await settledScrollerGeometry(alice.page)
  const bobDmEditable = composerEditable(bob.page)
  await expect(async () => {
    await bobDmEditable.fill("")
    await bobDmEditable.pressSequentially("dm typing geometry")
    await expect(alice.page.getByTestId(tid.typingIndicator)).toBeVisible({ timeout: 4_000 })
  }).toPass({ timeout: 20_000 })
  const dmScrollerDuringTyping = await settledScrollerGeometry(alice.page)
  expectStableScroller(dmScrollerBeforeTyping, dmScrollerDuringTyping)
  const dmGeometry = await alice.page.evaluate(({ scrollerId, railId, indicatorId }) => {
    const rect = (element: Element | null) => element?.getBoundingClientRect() ?? null
    return {
      scroller: rect(document.querySelector(`[data-testid="${scrollerId}"]`)),
      occlusion: Number(document.querySelector<HTMLElement>(`[data-testid="${scrollerId}"]`)!.dataset.composerOcclusion ?? 0),
      rail: rect(document.querySelector(`[data-testid="${railId}"]`)),
      indicator: rect(document.querySelector(`[data-testid="${indicatorId}"]`)),
      composer: rect(document.querySelector('[data-onboarding-target="dm-composer"]')),
      contentPaddingBottom: Number.parseFloat(getComputedStyle(
        document.querySelector<HTMLElement>("[data-message-list-content]")!,
      ).paddingBottom),
      horizontalOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  }, {
    scrollerId: tid.messageScroller,
    railId: tid.composerAccessoryRail,
    indicatorId: tid.typingIndicator,
  })
  expect(dmGeometry.contentPaddingBottom).toBe(0)
  const dmReadableBottom = dmGeometry.scroller!.bottom - dmGeometry.occlusion
  expect(dmGeometry.occlusion).toBeGreaterThan(0)
  expect(Math.abs(dmGeometry.scroller!.bottom - dmGeometry.composer!.top)).toBeLessThanOrEqual(1)
  expect(Math.abs(dmReadableBottom - (dmGeometry.composer!.top - 40))).toBeLessThanOrEqual(1)
  expect(dmGeometry.rail!.bottom).toBeLessThanOrEqual(dmGeometry.composer!.top + 1)
  expect(dmGeometry.indicator!.height).toBe(32)
  expect(Math.abs(dmGeometry.composer!.top - dmGeometry.indicator!.bottom - 4)).toBeLessThanOrEqual(1)
  expect(dmGeometry.horizontalOverflow).toBeLessThanOrEqual(0)
  await bobDmEditable.fill("")
  await expect(alice.page.getByTestId(tid.typingIndicator)).toBeHidden({ timeout: 15_000 })
  const dmScrollerAfterTyping = await settledScrollerGeometry(alice.page)
  expectStableScroller(dmScrollerBeforeTyping, dmScrollerAfterTyping)
  expect(await latestSeq(alice.page, dmId)).toBe(beforeDmTypingSeq)

  const dmScroller = alice.page.getByTestId(tid.messageScroller)
  await test.step("qualify a fresh DM entry after the sender-confirmed read projection", async () => {
    const confirmed = await settledReadState(alice.page, dmId)
    expect(confirmed.lastReadMessageId).toBe(dmReplyPayload.message.id)
    expect(confirmed.lastReadSeq).toBe(beforeDmTypingSeq)
    const gets = trackSurfaceGets(alice.page, dmId)
    await alice.page.getByRole("button", { name: "Back" }).click()
    await expect.poll(() => new URL(alice.page.url()).pathname).toBe("/c/me")
    await alice.page.getByTestId(tid.dmRow(dmId)).click()
    await expect.poll(() => new URL(alice.page.url()).pathname).toBe(`/c/me/${dmId}`)
    await expectCanonicalTail(dmScroller, dmReplyPayload.message.id)
    await expect(dmScroller.locator("[data-new-divider]")).toHaveCount(0)
    await expectReturnReadsAndGets(alice.page, dmId, confirmed, gets)
    gets.stop()
  })
  await expect.poll(() => dmScroller.evaluate((element) => (
    element.scrollHeight - element.clientHeight
  ))).toBeGreaterThan(1600)
  const dmDeparture = await dmScroller.evaluate((element, messageId) => {
    const message = Array.from(element.querySelectorAll<HTMLElement>("[data-msg-id]"))
      .find(row => row.dataset.msgId === messageId)
    const body = message?.querySelector<HTMLElement>("[data-community-message-body]")
    if (!body) throw new Error(`Missing departure fixture body: ${messageId}`)
    const rect = body.getBoundingClientRect()
    const requested = Math.round(element.scrollTop + rect.top - element.getBoundingClientRect().top
      + Math.min(900, rect.height / 2))
    element.scrollTop = requested
    element.dispatchEvent(new Event("scroll"))
    return { requested, actual: element.scrollTop }
  }, dmScrollMessageId)
  expect(dmDeparture.actual).toBe(dmDeparture.requested)
  const dmReadState = await settledReadState(alice.page, dmId)
  const dmReadingPosition = await settledReadingPosition(dmScroller)
  const departedDmFixture = dmReadingPosition.rows.find(row => row.id === dmScrollMessageId)
  expect(departedDmFixture, `visible departure fixture ${dmScrollMessageId}`).toBeDefined()
  expect(departedDmFixture?.paragraphs).toEqual(dmScrollLines)
  expect(Math.abs(dmReadingPosition.scrollTop - dmDeparture.actual)).toBeLessThanOrEqual(1)
  expect(dmReadingPosition.scrollHeight - dmReadingPosition.clientHeight - dmReadingPosition.scrollTop).toBeGreaterThan(1)
  const departedDmRoot = await readingRoot(dmScroller)
  const dmReturnGets = trackSurfaceGets(alice.page, dmId)
  await alice.page.getByRole("button", { name: "Back" }).click()
  await expect.poll(() => new URL(alice.page.url()).pathname).toBe("/c/me")
  await expectReadingRootDetached(departedDmRoot)
  await alice.page.getByTestId(tid.dmRow(dmId)).click()
  await expect.poll(() => new URL(alice.page.url()).pathname).toBe(`/c/me/${dmId}`)
  await expectOrdinaryReentry(dmScroller, dmReadingPosition, { id: dmScrollMessageId, paragraphs: dmScrollLines }, dmReplyPayload.message.id)
  await expectReadingRootRecreated(departedDmRoot, dmScroller)
  await expectReturnReadsAndGets(alice.page, dmId, dmReadState, dmReturnGets)
  dmReturnGets.stop()

  await test.step("DM reload creates a new document and lands at its confirmed canonical tail", async () => {
    const departedDmReloadScrollTop = await dmScroller.evaluate((element) => {
      element.scrollTop = 700
      element.dispatchEvent(new Event("scroll"))
      return element.scrollTop
    })
    expect(departedDmReloadScrollTop).toBe(700)
    const beforeReload = await settledReadingPosition(dmScroller)
    expect(beforeReload.scrollHeight - beforeReload.clientHeight - beforeReload.scrollTop).toBeGreaterThan(1)
    const dmReloadReadState = await settledReadState(alice.page, dmId)
    expect(dmReloadReadState.lastReadMessageId).toBe(dmReplyPayload.message.id)
    expect(dmReloadReadState.lastReadSeq).toBe(beforeDmTypingSeq)
    const documentTimeOrigin = await alice.page.evaluate(() => performance.timeOrigin)
    const dmReloadGets = trackSurfaceGets(alice.page, dmId)
    await alice.page.reload({ waitUntil: "commit" })
    await expect.poll(() => new URL(alice.page.url()).pathname).toBe(`/c/me/${dmId}`)
    expect(await alice.page.evaluate(() => performance.timeOrigin)).toBeGreaterThan(documentTimeOrigin)
    await expectCanonicalTail(dmScroller, dmReplyPayload.message.id)
    await expectReturnReadsAndGets(alice.page, dmId, dmReloadReadState, dmReloadGets)
    dmReloadGets.stop()
    expect(await latestSeq(alice.page, dmId)).toBe(beforeDmTypingSeq)
  })

  await alice.page.emulateMedia({ reducedMotion: "reduce" })
  await alice.page.evaluate(() => {
    const original = Element.prototype.animate
    type SurfaceMotion = { surface: string; transforms: string[]; opacities: string[]; duration: number }
    const state = window as typeof window & { __mobileSurfaceAnimations?: SurfaceMotion[] }
    state.__mobileSurfaceAnimations = []
    Element.prototype.animate = function (...args) {
      const animation = original.apply(this, args)
      if ((this as HTMLElement).dataset.communityMobileSurface) {
        const frames = (animation.effect as KeyframeEffect).getKeyframes()
        state.__mobileSurfaceAnimations!.push({
          surface: (this as HTMLElement).dataset.communityMobileSurface!,
          transforms: frames.map(frame => String(frame.transform ?? "none")),
          opacities: frames.map(frame => String(frame.opacity)),
          duration: Number(animation.effect!.getTiming().duration),
        })
      }
      return animation
    }
  })
  await alice.page.getByRole("button", { name: "Back" }).click()
  await expect.poll(() => new URL(alice.page.url()).pathname).toBe("/c/me")
  await alice.page.getByTestId(tid.serverIcon(serverId)).click()
  await expect.poll(() => new URL(alice.page.url()).pathname).toBe(`/c/channels/${serverId}`)
  await clickAuthoritativeOwnerChannelRow(alice.page, channelId)
  await expect.poll(() => new URL(alice.page.url()).pathname).toBe(`/c/channels/${serverId}/${channelId}`)
  await expect(composerEditable(alice.page)).toBeVisible()
  expect(await alice.page.evaluate(() => (
    window as typeof window & { __mobileSurfaceAnimations?: unknown[] }
  ).__mobileSurfaceAnimations)).toEqual([{
    surface: "detail",
    transforms: ["none", "none"],
    opacities: ["0", "1"],
    duration: 100,
  }])
  await expect.poll(() => alice.page.locator('[data-community-mobile-surface="detail"]')
    .evaluate(element => getComputedStyle(element).transform)).toBe("none")

  const navigationDraft = `navigation draft ${stamp}`
  const navigationEditable = composerEditable(alice.page)
  await navigationEditable.fill(navigationDraft)
  await expect(scroller.locator("[data-message-list-content]")).toHaveAttribute("data-read-position-ready", "true")
  await expect.poll(() => scroller.evaluate((element) => (
    element.scrollHeight - element.clientHeight
  ))).toBeGreaterThanOrEqual(2200)
  const readingSample = await scroller.evaluate((element) => {
    const before = { time: performance.now(), top: element.scrollTop, height: element.scrollHeight, client: element.clientHeight }
    const target = Math.min(2200, Math.max(0, element.scrollHeight - element.clientHeight))
    element.scrollTop = target
    const assigned = element.scrollTop
    element.dispatchEvent(new Event("scroll"))
    const after = { time: performance.now(), top: element.scrollTop, height: element.scrollHeight, client: element.clientHeight }
    return { before, target, assigned, after }
  })
  const readingPosition = readingSample.after.top
  if (readingPosition !== 2200) await testInfo.attach("channel-reading-position", {
    body: JSON.stringify(readingSample), contentType: "application/json",
  })
  expect(readingPosition).toBe(2200)
  const channelReadState = await settledReadState(alice.page, channelId)
  const channelSequence = await latestSeq(alice.page, channelId)
  expect(channelReadState.lastReadSeq).toBe(channelSequence)
  const channelReadingPosition = await settledReadingPosition(scroller)
  expect(Math.abs(channelReadingPosition.scrollTop - readingPosition)).toBeLessThanOrEqual(1)
  expect(channelReadingPosition.scrollHeight - channelReadingPosition.clientHeight - channelReadingPosition.scrollTop).toBeGreaterThan(1)
  const departedChannelRoot = await readingRoot(scroller)
  const channelReturnGets = trackSurfaceGets(alice.page, channelId)
  await alice.page.getByRole("banner").getByRole("button", { name: "Back" }).click()
  await expect.poll(() => new URL(alice.page.url()).pathname).toBe(`/c/channels/${serverId}`)
  await expectReadingRootDetached(departedChannelRoot)
  await clickAuthoritativeOwnerChannelRow(alice.page, channelId)
  await expect.poll(() => new URL(alice.page.url()).pathname).toBe(`/c/channels/${serverId}/${channelId}`)
  await expect(composerEditable(alice.page)).toContainText(navigationDraft)
  await expectOrdinaryReentry(scroller, channelReadingPosition, { id: channelScrollMessageId, paragraphs: channelScrollLines }, typingWsReadyId)
  await expectReadingRootRecreated(departedChannelRoot, scroller)
  await expectReturnReadsAndGets(alice.page, channelId, channelReadState, channelReturnGets)
  channelReturnGets.stop()
  expect(await latestSeq(alice.page, channelId)).toBe(channelSequence)
})

test("mobile thread return recreates its list at the ordinary tail and retains its parent", async ({ caseActors }) => {
  const actors = await caseActors(["alice"])
  const { asUser } = actors
  const { seedChannel, seedMessage, seedServer, seedThread } = actors.seed

  const stamp = Date.now()
  const serverName = `Mobile-scroll-${stamp}`
  const serverId = await seedServer("alice", serverName)
  const channelId = await seedChannel("alice", serverId, "mobile-scroll")
  for (let index = 0; index < 24; index += 1) {
    await seedMessage("alice", channelId, `scroll row ${index} ${stamp}`)
  }
  const longMessageId = await seedMessage("alice", channelId, Array.from(
    { length: 95 },
    (_, index) => `scroll line ${index} ${stamp}`,
  ).join("\n\n"))
  const openerId = await seedMessage("alice", channelId, `scroll thread opener ${stamp}`)
  const threadId = await seedThread("alice", openerId, `scroll-thread-${stamp}`)
  for (let index = 0; index < 24; index += 1) {
    await seedMessage("alice", threadId, `thread scroll row ${index} ${stamp}`)
  }
  const threadScrollLines = Array.from({ length: 70 }, (_, index) => `thread scroll line ${index} ${stamp}`)
  const threadScrollMessageId = await seedMessage("alice", threadId, threadScrollLines.join("\n\n"))
  const threadReplyId = await seedMessage("alice", threadId, `scroll thread reply ${stamp}`)

  const alice = await asUser("alice")
  await alice.page.setViewportSize({ width: 390, height: 844 })
  await alice.page.goto(`/c/channels/${serverId}/${channelId}`, { waitUntil: "commit" })
  await alice.page.waitForLoadState("domcontentloaded")
  await ignoreNextDevToolsPointerCapture(alice.page)
  const editable = composerEditable(alice.page)
  const scroller = alice.page.getByTestId(tid.messageScroller)
  await expect(async () => {
    expect(await editable.count()).toBe(1)
    expect(await editable.isVisible()).toBe(true)
  }).toPass({ timeout: 10_000 })
  await scroller.hover()
  await expect.poll(async () => {
    if (await alice.page.getByTestId(tid.message(longMessageId)).count()) return true
    await alice.page.mouse.wheel(0, 600)
    return false
  }).toBe(true)
  await expect(alice.page.getByTestId(tid.message(longMessageId))).toBeVisible()
  await expect.poll(() => scroller.evaluate((element) => (
    element.scrollHeight - element.clientHeight
  ))).toBeGreaterThanOrEqual(2200)

  const draft = `stable navigation draft ${stamp}`
  await editable.fill(draft)
  const scrollToPresent = alice.page.getByTestId(tid.scrollToPresent)
  if (await scrollToPresent.isVisible()) await scrollToPresent.click()
  const threadIndicator = alice.page.getByTestId(tid.threadIndicator(openerId))
  await expect(threadIndicator).toBeVisible()
  const parentRoot = await readingRoot(scroller)
  await threadIndicator.click()
  await expect.poll(() => new URL(alice.page.url()).pathname).toBe(`/c/channels/${serverId}/${threadId}`)
  await expect(alice.page.getByTestId(tid.message(threadReplyId))).toBeVisible()
  expect(await parentRoot.evaluate(element => element.isConnected)).toBe(true)
  const threadScroller = alice.page.getByTestId(tid.threadSplitPanel).getByTestId(tid.messageScroller)
  await expect.poll(() => threadScroller.evaluate((element) => (
    element.scrollHeight - element.clientHeight
  ))).toBeGreaterThan(1600)
  const departedThreadScrollTop = await threadScroller.evaluate((element) => {
    element.scrollTop = 900
    element.dispatchEvent(new Event("scroll"))
    return element.scrollTop
  })
  expect(departedThreadScrollTop).toBe(900)
  const threadReadState = await settledReadState(alice.page, threadId)
  expect(threadReadState.lastReadMessageId).toBe(threadReplyId)
  const threadReadingPosition = await settledReadingPosition(threadScroller)
  expect(Math.abs(threadReadingPosition.scrollTop - departedThreadScrollTop)).toBeLessThanOrEqual(1)
  expect(threadReadingPosition.scrollHeight - threadReadingPosition.clientHeight - threadReadingPosition.scrollTop).toBeGreaterThan(1)
  const departedThreadRoot = await readingRoot(threadScroller)
  const threadReturnGets = trackSurfaceGets(alice.page, threadId)
  await alice.page.goBack({ waitUntil: "commit" })
  await expect.poll(() => new URL(alice.page.url()).pathname).toBe(`/c/channels/${serverId}/${channelId}`)
  await expect(composerEditable(alice.page)).toContainText(draft)
  await expectReadingRootDetached(departedThreadRoot)
  await expectReadingRootRetained(parentRoot, scroller)
  await alice.page.goForward({ waitUntil: "commit" })
  await expect.poll(() => new URL(alice.page.url()).pathname).toBe(`/c/channels/${serverId}/${threadId}`)
  await expectOrdinaryReentry(threadScroller, threadReadingPosition, { id: threadScrollMessageId, paragraphs: threadScrollLines }, threadReplyId)
  await expectReadingRootRecreated(departedThreadRoot, threadScroller)
  await expectReturnReadsAndGets(alice.page, threadId, threadReadState, threadReturnGets)
  threadReturnGets.stop()
})

test("mobile fresh entry uses the canonical tail at unchanged and changed widths", async ({ caseActors }) => {
  test.setTimeout(120_000)
  const actors = await caseActors(["alice"])
  const { seedChannel, seedMessage, seedServer } = actors.seed
  const stamp = Date.now()
  const serverId = await seedServer("alice", `Mobile-width-${stamp}`)
  const channelId = await seedChannel("alice", serverId, "width-fallback")
  for (let index = 0; index < 24; index += 1) {
    await seedMessage("alice", channelId, `width row ${index} ${stamp}`)
  }
  const widthScrollLines = Array.from({ length: 80 }, (_, index) => `width layout line ${index} ${stamp}`)
  const widthScrollMessageId = await seedMessage("alice", channelId, widthScrollLines.join("\n\n"))
  const tailId = await seedMessage("alice", channelId, `width canonical tail ${stamp}`)
  const alice = await actors.asUser("alice")
  await alice.page.setViewportSize({ width: 390, height: 844 })
  const href = `/c/channels/${serverId}/${channelId}`
  await gotoAfterUserWsAuth(alice.page, href)
  await ignoreNextDevToolsPointerCapture(alice.page)
  const scroller = alice.page.getByTestId(tid.messageScroller)
  await expectCanonicalTail(scroller, tailId)
  const sequence = await latestSeq(alice.page, channelId)
  const read = await settledReadState(alice.page, channelId)
  expect(read.lastReadMessageId).toBe(tailId)
  expect(read.lastReadSeq).toBe(sequence)
  await expect.poll(() => scroller.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(2200)
  await scroller.evaluate(element => {
    element.scrollTop = 1200
    element.dispatchEvent(new Event("scroll"))
  })
  const departure = await settledReadingPosition(scroller)
  expect(departure.scrollTop).toBe(1200)
  expect(departure.scrollHeight - departure.clientHeight - departure.scrollTop).toBeGreaterThan(1)

  await test.step("the unchanged viewport recreates the node at the canonical tail", async () => {
    const original = await readingRoot(scroller)
    const gets = trackSurfaceGets(alice.page, channelId)
    await alice.page.getByRole("banner").getByRole("button", { name: "Back" }).click()
    await expect.poll(() => new URL(alice.page.url()).pathname).toBe(`/c/channels/${serverId}`)
    await expectReadingRootDetached(original)
    await clickAuthoritativeOwnerChannelRow(alice.page, channelId)
    await expect.poll(() => new URL(alice.page.url()).pathname).toBe(href)
    await expectOrdinaryReentry(scroller, departure, { id: widthScrollMessageId, paragraphs: widthScrollLines }, tailId)
    await expectReadingRootRecreated(original, scroller)
    await expectReturnReadsAndGets(alice.page, channelId, read, gets)
    gets.stop()
  })

  await test.step("a changed viewport also enters at the confirmed read tail", async () => {
    await scroller.evaluate(element => {
      element.scrollTop = 1200
      element.dispatchEvent(new Event("scroll"))
    })
    const qualified = await settledReadingPosition(scroller)
    expect(qualified.scrollTop).toBe(1200)
    expect(qualified.clientWidth).toBe(departure.clientWidth)
    const original = await readingRoot(scroller)
    const gets = trackSurfaceGets(alice.page, channelId)
    await alice.page.getByRole("banner").getByRole("button", { name: "Back" }).click()
    await expect.poll(() => new URL(alice.page.url()).pathname).toBe(`/c/channels/${serverId}`)
    await expectReadingRootDetached(original)
    await alice.page.setViewportSize({ width: 430, height: 844 })
    await clickAuthoritativeOwnerChannelRow(alice.page, channelId)
    await expect.poll(() => new URL(alice.page.url()).pathname).toBe(href)
    await expectCanonicalTail(scroller, tailId)
    expect(await scroller.evaluate(element => element.clientWidth)).not.toBe(qualified.clientWidth)
    await expectReadingRootRecreated(original, scroller)
    await expectReturnReadsAndGets(alice.page, channelId, read, gets)
    gets.stop()
  })
  expect(await settledReadState(alice.page, channelId)).toEqual(read)
  expect(await latestSeq(alice.page, channelId)).toBe(sequence)
})

test.describe("mobile composer send", () => {
  test.use({ viewport: { width: 390, height: 844 } })

  function hasMessageFrame(
    frames: CapturedCommunityFrame[],
    channelId: string,
    messageId: string,
  ) {
    return frames.flatMap(communityFrameEvents).some((event) => (
      event.type === "community:message.create"
      && event.channelId === channelId
      && event.message?.id === messageId
    ))
  }

  async function expectHoverKeyboardSend({
    page,
    route,
    channelId,
    frames,
  }: {
    page: Page
    route: string
    channelId: string
    frames: CapturedCommunityFrame[]
  }) {
    let messagePosts = 0
    page.on("request", (request) => {
      if (
        request.method() === "POST"
        && new URL(request.url()).pathname === `/api/community/channels/${channelId}/messages`
      ) messagePosts += 1
    })
    await gotoAfterUserWsAuth(page, route)
    await ignoreNextDevToolsPointerCapture(page)

    const editable = composerEditable(page)
    const send = page.getByTestId(tid.composerSend)
    await expect(editable).toBeVisible({ timeout: 20_000 })
    await expect(editable).toHaveAttribute("enterkeyhint", "send")
    await expect(send).toBeVisible()
    await expect(send).toBeDisabled()
    await expect(page.getByTestId(tid.composerInput).locator("..").getByRole("button", { name: "Emoji picker" })).toHaveCount(0)

    await editable.evaluate((element) => {
      ;(element as HTMLElement).dataset.e2eEditorIdentity = "stable"
    })
    await page.setViewportSize({ width: 1280, height: 844 })
    await expect(editable).toHaveAttribute("data-e2e-editor-identity", "stable")
    await expect(editable).toHaveAttribute("enterkeyhint", "send")
    await expect(send).toBeVisible()
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(editable).toHaveAttribute("data-e2e-editor-identity", "stable")
    await expect(editable).toHaveAttribute("enterkeyhint", "send")
    await expect(send).toBeVisible()

    const firstLine = `narrow PC first ${Date.now()}`
    const secondLine = "narrow PC second"
    await editable.click()
    await editable.pressSequentially(firstLine)
    await page.keyboard.press("Shift+Enter")
    await editable.pressSequentially(secondLine)
    await expect(editable.locator("br")).toHaveCount(1)
    await expect(editable).toContainText(firstLine)
    await expect(editable).toContainText(secondLine)
    expect(messagePosts).toBe(0)

    const responsePromise = page.waitForResponse((response) => (
      response.request().method() === "POST"
      && new URL(response.url()).pathname === `/api/community/channels/${channelId}/messages`
    ))
    await page.keyboard.press("Enter")
    const response = await responsePromise
    expect(response.status()).toBe(201)
    const payload = await response.json() as { message: { id: string } }
    await expect(page.getByTestId(tid.message(payload.message.id))).toHaveCount(1)
    await expect(page.getByTestId(tid.message(payload.message.id))).toContainText(firstLine)
    await expect(page.getByTestId(tid.message(payload.message.id))).toContainText(secondLine)
    await expect(editable).toHaveText("")
    expect(messagePosts).toBe(1)
    await expect.poll(() => hasMessageFrame(frames, channelId, payload.message.id)).toBe(true)

    await page.reload({ waitUntil: "commit" })
    const reloadedComposer = composerEditable(page)
    await expect(async () => {
      expect(await reloadedComposer.count()).toBe(1)
      expect(await reloadedComposer.isVisible()).toBe(true)
    }).toPass({ timeout: 20_000 })
    await expect(page.getByTestId(tid.message(payload.message.id))).toContainText(firstLine)
    expect(messagePosts).toBe(1)
  }

  async function expectExplicitTouchSend({
    page,
    root = page,
    parentRoot,
    route,
    channelId,
    label,
    frames,
    exerciseResize = false,
    testInfo,
  }: {
    page: Page
    root?: Page | Locator
    parentRoot?: Locator
    route: string
    channelId: string
    label: string
    frames: CapturedCommunityFrame[]
    exerciseResize?: boolean
    testInfo?: TestInfo
  }) {
    let messagePosts = 0
    page.on("request", (request) => {
      if (
        request.method() === "POST"
        && new URL(request.url()).pathname === `/api/community/channels/${channelId}/messages`
      ) messagePosts += 1
    })
    await gotoAfterUserWsAuth(page, route)
    await ignoreNextDevToolsPointerCapture(page)

    const editable = composerEditable(page, root)
    const send = root.getByTestId(tid.composerSend)
    await expect(editable).toBeVisible({ timeout: 20_000 })
    await expect(editable).toHaveAttribute("enterkeyhint", "enter")
    await expect(send).toBeVisible()
    await expect(send).toBeDisabled()
    await expect(send).toHaveCSS("width", "44px")
    await expect(send).toHaveCSS("height", "44px")
    await expect.poll(() => send.evaluate((button) => {
      const size = button.getBoundingClientRect()
      return Number.parseFloat(getComputedStyle(button).borderRadius) >= size.width / 2
    })).toBe(true)
    const composer = root.getByTestId(tid.composerInput).locator("..")
    await expect(composer).toHaveCSS("border-radius", "24px")
    await expect(composer.getByRole("button", { name: "Emoji picker" })).toHaveCount(0)
    const singleLineHeight = await composer.evaluate((element) => element.getBoundingClientRect().height)
    await expect(send).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
    await expect(send.locator('[data-slot="composer-send-fill"]')).toHaveCSS("opacity", "0")
    await expect(send.locator("svg")).toHaveAttribute("viewBox", "0 0 24 24")

    if (testInfo) {
      await testInfo.attach("390-touch-send-disabled.png", {
        body: await page.screenshot(),
        contentType: "image/png",
      })
    }

    if (exerciseResize) {
      await editable.evaluate((element) => {
        ;(element as HTMLElement).dataset.e2eEditorIdentity = "stable"
      })
      await page.setViewportSize({ width: 1280, height: 844 })
      await expect(editable).toHaveAttribute("data-e2e-editor-identity", "stable")
      await expect(editable).toHaveAttribute("enterkeyhint", "enter")
      await expect(send).toBeVisible()
      await page.setViewportSize({ width: 390, height: 844 })
      await expect(editable).toHaveAttribute("data-e2e-editor-identity", "stable")
      await expect(editable).toHaveAttribute("enterkeyhint", "enter")
      await expect(send).toBeVisible()
    }

    if (parentRoot) {
      await expect(parentRoot).toHaveCount(0)
      await expect(root.getByTestId(tid.composerFileInput)).toHaveCount(1)
      await expect(page.getByTestId(tid.composerFileInput)).toHaveCount(2)
      await expect.poll(() => page.getByTestId(tid.composerFileInput).evaluateAll(inputs => (
        inputs.filter(input => input.closest('[data-mobile-page-active="false"][inert][aria-hidden="true"]')).length
      ))).toBe(1)
    }

    await root.getByTestId(tid.composerFileInput).setInputFiles({
      name: `${label}.txt`,
      mimeType: "text/plain",
      buffer: Buffer.from("pending attachment eligibility"),
    })
    await expect(root.getByRole("button", { name: "Remove file" })).toBeVisible()
    await expect(send).toBeEnabled()
    await root.getByRole("button", { name: "Remove file" }).click()
    await expect(send).toBeDisabled()

    const firstLine = `${label} first ${Date.now()}`
    const secondLine = `${label} second`
    await editable.click()
    await editable.pressSequentially(firstLine)
    await page.keyboard.press("Enter")
    await editable.pressSequentially(secondLine)
    await expect(editable.locator("p")).toHaveCount(2)
    await expect(composer).toHaveCSS("border-radius", "24px")
    await expect.poll(() => composer.evaluate((element) => element.getBoundingClientRect().height))
      .toBeGreaterThan(singleLineHeight)
    await expect(editable).toContainText(firstLine)
    await expect(editable).toContainText(secondLine)
    await expect(send).toBeEnabled()
    // The enabled send is a filled keycap: its gradient face lives on the
    // inner fill layer so ghost <-> active fades smoothly without snapping.
    const sendFill = send.locator('[data-slot="composer-send-fill"]')
    await expect.poll(() => sendFill.evaluate((layer) => getComputedStyle(layer).backgroundImage))
      .toContain("gradient")
    await expect(sendFill).toHaveCSS("opacity", "1")
    await expect(send).toHaveCSS("width", "56px")
    await expect(send).toHaveCSS("height", "44px")
    // Keycaps have no border ring: the key face fills the whole 56x44 target.
    await expect(send).toHaveCSS("border-right-width", "0px")
    await expect(send.locator("svg")).toHaveCSS("width", "24px")
    expect(messagePosts).toBe(0)
    await expect(page.locator("[data-msg-id]").filter({ hasText: firstLine })).toHaveCount(0)

    if (testInfo) {
      await testInfo.attach("390-touch-send-active.png", {
        body: await page.screenshot(),
        contentType: "image/png",
      })
    }

    const responsePromise = page.waitForResponse((response) => (
      response.request().method() === "POST"
      && new URL(response.url()).pathname === `/api/community/channels/${channelId}/messages`
    ))
    await send.evaluate((button) => {
      const sendButton = button as HTMLButtonElement
      sendButton.click()
      sendButton.click()
    })
    const response = await responsePromise
    expect(response.status()).toBe(201)
    const payload = await response.json() as { message: { id: string } }
    await expect(page.getByTestId(tid.message(payload.message.id))).toHaveCount(1)
    await expect(page.getByTestId(tid.message(payload.message.id))).toContainText(firstLine)
    await expect(page.getByTestId(tid.message(payload.message.id))).toContainText(secondLine)
    await expect(editable).toHaveText("")
    await expect(send).toBeDisabled()
    expect(messagePosts).toBe(1)
    await expect.poll(() => hasMessageFrame(frames, channelId, payload.message.id)).toBe(true)

    await page.reload({ waitUntil: "commit" })
    const reloadedComposer = composerEditable(page, root)
    await expect(async () => {
      expect(await reloadedComposer.count()).toBe(1)
      expect(await reloadedComposer.isVisible()).toBe(true)
    }).toPass({ timeout: 20_000 })
    await expect(page.getByTestId(tid.message(payload.message.id))).toContainText(firstLine)
    expect(messagePosts).toBe(1)
  }

  test.describe("composer send by input capability", () => {
    async function prepareCase1(actors: CaseActors) {
      const { userId } = actors
      const { seedChannel, seedDm, seedMessage, seedServer, seedThread } = actors.seed
      const serverId: string = await seedServer("alice", `capability-send-${Date.now()}`)
      const channelId: string = await seedChannel("alice", serverId, "capability-send")
      const openerId = await seedMessage("alice", channelId, "capability send thread opener")
      const threadId: string = await seedThread("alice", openerId, "capability-send-thread")
      const dmId: string = await seedDm("alice", userId("bob"))
      return { serverId, channelId, threadId, dmId }
    }

    test("narrow hover-capable PC keeps Enter send and Shift+Enter newline through resize", async ({ caseActors }) => {
      const actors = await caseActors(["alice", "bob"])
      const { asUser } = actors
      const { serverId, channelId } = await prepareCase1(actors)

      const { page, context } = await asUser("alice")
      await installInputCapability(page, true)
      const proxy = await proxyCommunityWebSockets(context)
      await expectHoverKeyboardSend({
        page,
        route: `/c/channels/${serverId}/${channelId}`,
        channelId,
        frames: proxy.frames,
      })
    })

    test("touch channel keeps multiline Enter and the explicit button sends once", async ({ caseActors }, testInfo) => {
      const actors = await caseActors(["alice", "bob"])
      const { asUser } = actors
      const { serverId, channelId } = await prepareCase1(actors)

      const { page, context } = await asUser("alice", { hasTouch: true })
      await installInputCapability(page, false)
      const proxy = await proxyCommunityWebSockets(context)
      await expectExplicitTouchSend({
        page,
        route: `/c/channels/${serverId}/${channelId}`,
        channelId,
        label: "channel",
        frames: proxy.frames,
        exerciseResize: true,
        testInfo,
      })
    })

    test("touch child thread button targets the child", async ({ caseActors }) => {
      const actors = await caseActors(["alice", "bob"])
      const { asUser } = actors
      const { serverId, threadId } = await prepareCase1(actors)

      const { page, context } = await asUser("alice", { hasTouch: true })
      await installInputCapability(page, false)
      const proxy = await proxyCommunityWebSockets(context)
      await expectExplicitTouchSend({
        page,
        root: page.getByTestId(tid.threadSplitPanel),
        parentRoot: page.getByTestId(tid.threadSplitParent),
        route: `/c/channels/${serverId}/${threadId}`,
        channelId: threadId,
        label: "thread",
        frames: proxy.frames,
      })
    })

    test("touch DM button targets the DM channel", async ({ caseActors }) => {
      const actors = await caseActors(["alice", "bob"])
      const { asUser } = actors
      const { dmId } = await prepareCase1(actors)

      const { page, context } = await asUser("alice", { hasTouch: true })
      await installInputCapability(page, false)
      const proxy = await proxyCommunityWebSockets(context)
      await expectExplicitTouchSend({
        page,
        route: `/c/me/${dmId}`,
        channelId: dmId,
        label: "dm",
        frames: proxy.frames,
      })
    })
  })

  test("mobile touch short-tap toggles reaction chips across pointerup → lostpointercapture → click", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { seedChannel, seedJoinServer, seedMessage, seedReaction, seedServer } = actors.seed
    const stamp = Date.now()
    const serverId = await seedServer("alice", `Mobile reaction tap ${stamp}`)
    await seedJoinServer("alice", "bob", serverId)
    const channelId = await seedChannel("alice", serverId, `mobile-reaction-tap-${stamp}`)
    const messageId = await seedMessage("bob", channelId, `Tap this reaction chip ${stamp}`)
    await seedReaction("bob", messageId, "👍")

    const { context, page } = await actors.asUser("alice", {
      hasTouch: true,
      isMobile: true,
      viewport: { width: 390, height: 844 },
    })
    await installInputCapability(page, false)
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)
    await ignoreNextDevToolsPointerCapture(page)

    const chip = page.getByTestId(tid.reactionChip(messageId, "👍"))
    await expect(chip).toBeVisible()
    await expect(chip).toHaveAttribute("aria-pressed", "false")
    await expect(chip).toHaveAttribute("aria-label", /1 reaction/)

    // Record the real browser pointer/capture/click order on the reaction chip.
    const eventsHandle = await chip.evaluateHandle((button) => {
      const events: string[] = []
      for (const name of ["pointerdown", "gotpointercapture", "pointerup", "lostpointercapture", "click"]) {
        button.addEventListener(name, () => events.push(name))
      }
      return events
    })

    const reactionPath = `/api/community/messages/${messageId}/reactions/${encodeURIComponent("👍")}`
    const input = await context.newCDPSession(page)

    const tapChip = async () => {
      const box = await chip.boundingBox()
      expect(box).not.toBeNull()
      const x = box!.x + box!.width / 2
      const y = box!.y + box!.height / 2
      await input.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x, y, id: 1 }],
      })
      await input.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      })
    }

    try {
      // 1) Short touch tap adds the viewer's reaction (even with implicit lostpointercapture between pointerup and click)
      const addResponse = page.waitForResponse((response) => (
        response.request().method() === "PUT"
        && new URL(response.url()).pathname === reactionPath
      ))
      await tapChip()
      expect((await addResponse).ok()).toBe(true)
      await expect(chip).toHaveAttribute("aria-pressed", "true")
      await expect(chip).toHaveAttribute("aria-label", /2 reactions/)
      await expect(page.getByTestId(tid.reactionDialog(messageId))).toHaveCount(0)

      const firstTapEvents = await eventsHandle.evaluate((events) => [...events])
      const upIdx = firstTapEvents.indexOf("pointerup")
      const lostIdx = firstTapEvents.indexOf("lostpointercapture")
      const clickIdx = firstTapEvents.indexOf("click")
      expect(upIdx, `expected pointerup in ${JSON.stringify(firstTapEvents)}`).toBeGreaterThanOrEqual(0)
      expect(lostIdx, `expected implicit touch lostpointercapture after pointerup in ${JSON.stringify(firstTapEvents)}`).toBeGreaterThan(upIdx)
      expect(clickIdx, `expected click after lostpointercapture in ${JSON.stringify(firstTapEvents)}`).toBeGreaterThan(lostIdx)

      // 2) Second short touch tap removes the viewer's reaction cleanly
      const removeResponse = page.waitForResponse((response) => (
        response.request().method() === "DELETE"
        && new URL(response.url()).pathname === reactionPath
      ))
      await tapChip()
      expect((await removeResponse).ok()).toBe(true)
      await expect(chip).toHaveAttribute("aria-pressed", "false")
      await expect(chip).toHaveAttribute("aria-label", /1 reaction/)
      await expect(page.getByTestId(tid.reactionDialog(messageId))).toHaveCount(0)
    } finally {
      await input.detach()
      await eventsHandle.dispose()
    }
  })
})
