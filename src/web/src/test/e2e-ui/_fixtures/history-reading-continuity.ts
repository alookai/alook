import { CONVERSATION_TAIL_SPACE_PX } from "@/lib/community/navigation/conversation-layout"
import type { Locator, Page, Request, Response, TestInfo } from "@playwright/test"
import { CommunityConversationEntryReadSchema, CommunityMessagesReadSchema, communityReadSchemas } from "@alook/shared"
import { test, expect, type CaseActors } from "./case-fixture"
import { composerEditable, gotoAfterUserWsAuth } from "./actions"
import { communityFixtureFetch, confirmCommunityFixtureApiResponse } from "./business-contract"
import { proxyCommunityWebSockets, communityFrameEvents } from "./community-ws-proxy"
import { beginScrollTraceAnalysis, endScrollTraceAnalysis, withScrollTraceAnalysis, installScrollTrace, installScrollTraceInCurrentDocument, startScrollTrace, markScrollTrace } from "./scroll-trace"
import { finishAndAttach, holdNextRequest, identity, seedResizableHtmlPreview, waitForCommittedGeometry, waitForStableTail } from "./message-scroll-characterization"
import { tid } from "./testids"
import { WEB_URL } from "../_setup/paths"
import type { HistoricalRow } from "./historical-profile"


export async function prepare(actors: CaseActors, kind: "channel" | "dm", html = false, htmlOptions?: { measuredResize: true }) {
  let opened = kind === "channel" ? await actors.asUser("alice") : undefined
  let serverId: string | undefined
  let channelId: string
  if (kind === "channel") {
    serverId = await actors.seed.seedServer("alice", `Reading continuity ${Date.now()}`)
    await actors.seed.seedJoinServer("alice", "bob", serverId)
    channelId = await actors.seed.seedChannel("alice", serverId, "reading-continuity")
  } else channelId = await actors.seed.seedDm("alice", actors.userId("bob"))
  let preview: Awaited<ReturnType<typeof seedResizableHtmlPreview>> | undefined
  const profile: HistoricalRow[] = Array.from({ length: 300 }, (_, index) => html && index === 145
    ? { author: "alice", create: async () => {
      if (!opened) throw new Error("HTML preparation requires the existing channel actor")
      preview = await seedResizableHtmlPreview(opened.page, channelId, htmlOptions)
      return preview
    } }
    : { author: "bob", content: `reading ${index}\n\ncontext ${index}\n\nthird line${index % 7 === 0 ? "\n\nvariable fourth line" : ""}` })
  const ids = await actors.seedHistory(channelId, profile)
  const path = kind === "channel" ? `/c/channels/${serverId}/${channelId}` : `/c/me/${channelId}`
  const endpoint = `/api/community/channels/${channelId}/messages`
  let checkpointSeq: number | null = null
  if (kind === "dm") {
    const response = await communityFixtureFetch(`${WEB_URL}/api/community/channels/${channelId}/read`, {
      method: "PUT", headers: { Cookie: actors.sessionCookie("alice"), "Content-Type": "application/json", Origin: WEB_URL },
      body: JSON.stringify({ lastReadMessageId: ids[149] }),
    })
    expect(response.status).toBe(200)
    const checkpoint = communityReadSchemas().readAdvance.parse(await response.json())
    expect(checkpoint.channelId).toBe(channelId)
    expect(checkpoint.targetSeq).toBe(150)
    checkpointSeq = checkpoint.targetSeq
  }
  const response = await communityFixtureFetch(`${WEB_URL}${endpoint}?entry=1&anchor=${ids[150]}`, {
    headers: { Cookie: actors.sessionCookie("alice"), Origin: WEB_URL },
  })
  expect(response.status).toBe(200)
  const middle = CommunityConversationEntryReadSchema.parse(await response.json())
  expect(middle.selection.anchorMessageId).toBe(ids[150])
  expect(middle.page.hasMoreOlder).toBe(true)
  expect(middle.page.hasMoreNewer).toBe(true)
  opened ??= await actors.asUser("alice")
  return { ...opened, channelId, serverId, ids, path, endpoint, preview, kind, checkpointSeq, middle }
}

type ReadingCase = Awaited<ReturnType<typeof prepare>>
type ReadingPositions = Array<{ time: number; top: number; height: number; total: number; admission: string | undefined }>

export async function enterDmMiddle(actors: CaseActors, value: ReadingCase) {
  const { page, path, endpoint, channelId, ids, checkpointSeq } = value
  if (checkpointSeq === null) throw new Error("A qualified DM checkpoint is required")
  const entryResponse = confirmCommunityFixtureApiResponse(page.waitForResponse(response => {
    const url = new URL(response.url())
    return response.request().method() === "GET" && url.pathname === endpoint
      && url.searchParams.get("entry") === "1" && url.searchParams.get("window") === "tail"
  }))
  void entryResponse.catch(() => undefined)
  await gotoAfterUserWsAuth(page, path)
  const entryRead = await entryResponse
  expect(entryRead.status()).toBe(200)
  const entry = CommunityConversationEntryReadSchema.parse(await entryRead.json())
  expect(entry.channelId).toBe(channelId)
  expect(entry.viewerId).toBe(actors.userId("alice"))
  expect(entry.selection).toEqual({ reason: "tail", anchorMessageId: null })
  expect(entry.newBoundary.afterSeq).toBe(checkpointSeq)
  expect(entry.newBoundary.target?.id).toBe(ids[150])
  const root = page.getByTestId(tid.messageScroller)
  await expect(root.locator('[data-read-position-ready="true"]')).toBeVisible()
  const button = page.getByTestId(tid.scrollToNew)
  await expect(button).toBeVisible()
  await expect(button).toBeEnabled()
  const anchorResponse = confirmCommunityFixtureApiResponse(page.waitForResponse(response => {
    const url = new URL(response.url())
    return response.request().method() === "GET" && url.pathname === endpoint
      && !url.searchParams.has("entry") && url.searchParams.get("anchor") === ids[150]
  }))
  void anchorResponse.catch(() => undefined)
  await button.click()
  const anchorRead = await anchorResponse
  expect(anchorRead.status()).toBe(200)
  const middle = CommunityMessagesReadSchema.parse(await anchorRead.json())
  expect(middle.channelId).toBe(channelId)
  expect(middle.messages.some(message => message.id === ids[150])).toBe(true)
  expect(middle.page.hasMoreOlder).toBe(true)
  expect(middle.page.hasMoreNewer).toBe(true)
  expect(middle.page.olderCursor).toEqual(expect.any(String))
  expect(middle.page.newerCursor).toEqual(expect.any(String))
  await expect(page.getByTestId(tid.message(ids[150]))).toBeInViewport()
  await expect(root.locator('[data-read-position-ready="true"]')).toBeVisible()
  await waitForCommittedGeometry(root)
}

async function returnToDmMiddle(value: ReadingCase, fast: boolean): Promise<ReadingPositions> {
  const { page, ids } = value
  const root = page.getByTestId(tid.messageScroller)
  const positions: ReadingPositions = []
  await root.hover()
  for (let step = 0; step < 100; step++) {
    const current = await root.evaluate((element, ids) => {
      const viewport = element.getBoundingClientRect()
      const bottom = viewport.bottom - Number((element as HTMLElement).dataset.composerOcclusion ?? 0)
      const rows = Array.from(element.querySelectorAll<HTMLElement>("[data-msg-id]"))
      const body = rows.find(row => row.dataset.msgId === ids[150])
      const rect = body?.getBoundingClientRect()
      const first = rows.find(row => row.getBoundingClientRect().bottom > viewport.top + 1)
      return { visible: !!rect && rect.height > 0 && rect.bottom > viewport.top + 1 && rect.top < bottom - 1,
        targetOffset: rect && rect.height > 0 ? rect.top - viewport.top : null,
        firstIndex: ids.indexOf(first?.dataset.msgId ?? ""), height: element.clientHeight }
    }, ids)
    if (current.visible) break
    expect(current.height).toBeGreaterThan(0)
    const limit = current.height * (fast ? 3 : 0.35)
    const delta = current.targetOffset === null ? (current.firstIndex > 150 ? -limit : limit)
      : Math.max(-limit, Math.min(limit, current.targetOffset - current.height * 0.25))
    await page.mouse.wheel(0, delta)
    positions.push(await root.evaluate(element => ({ time: Date.now(), top: element.scrollTop,
      height: element.clientHeight, total: element.scrollHeight, admission: (element as HTMLElement).dataset.paginationEnabled })))
    await page.waitForTimeout(fast ? 8 : 32)
  }
  await expect(page.getByTestId(tid.message(ids[150]))).toBeInViewport()
  await expect(root.locator('[data-read-position-ready="true"]')).toBeVisible()
  await waitForCommittedGeometry(root)
  return positions
}

async function readAuthoritativeState(actors: CaseActors, value: ReadingCase) {
  const response = await communityFixtureFetch(`${WEB_URL}${value.endpoint}?entry=1&window=tail`, {
    headers: { Cookie: actors.sessionCookie("alice"), Origin: WEB_URL },
  })
  expect(response.status).toBe(200)
  const entry = CommunityConversationEntryReadSchema.parse(await response.json())
  expect(entry.channelId).toBe(value.channelId)
  expect(entry.viewerId).toBe(actors.userId("alice"))
  return { state: entry.readState, revision: entry.readStateRevision }
}

type PageReceipt = { direction: "older" | "newer"; cursor: string; status: number; time: number; timing: ReturnType<ReturnType<Response["request"]>["timing"]>; ids: string[]; page?: ReturnType<typeof CommunityMessagesReadSchema.parse>["page"] }
type PageRequest = { direction: "older" | "newer"; cursor: string; time: number; finished: boolean; failure?: string }
type PageTraffic = { receipts: PageReceipt[]; requests: PageRequest[] }
export function observePages(actors: CaseActors, page: Page, endpoint: string) {
  const receipts: PageReceipt[] = []
  const requests: PageRequest[] = []
  const requestEntries = new Map<Request, PageRequest>()
  const requestListener = (request: Request) => {
    const url = new URL(request.url())
    if (request.method() !== "GET" || url.pathname !== endpoint
      || !url.searchParams.has("cursor") && !url.searchParams.has("since")) return
    const entry: PageRequest = { direction: url.searchParams.has("cursor") ? "older" : "newer",
      cursor: url.searchParams.get("cursor") ?? url.searchParams.get("since")!, time: Date.now(), finished: false }
    requests.push(entry)
    requestEntries.set(request, entry)
  }
  const pending = new Set<Promise<void>>()
  const failures: unknown[] = []
  const listener = (response: Response) => {
    const url = new URL(response.url())
    if (response.request().method() !== "GET" || url.pathname !== endpoint
      || !url.searchParams.has("cursor") && !url.searchParams.has("since")) return
    const operation = (async () => {
      const receipt: PageReceipt = { direction: url.searchParams.has("cursor") ? "older" : "newer",
        cursor: url.searchParams.get("cursor") ?? url.searchParams.get("since")!, status: response.status(), time: Date.now(), timing: response.request().timing(), ids: [] }
      if (response.ok()) {
        const packet = CommunityMessagesReadSchema.parse(await response.json())
        receipt.ids = packet.messages.map(message => message.id)
        receipt.page = packet.page
      }
      await response.finished()
      receipt.timing = response.request().timing()
      receipts.push(receipt)
      const request = requestEntries.get(response.request())
      if (request) request.finished = true
    })()
    pending.add(operation)
    void operation.catch(error => failures.push(error)).finally(() => pending.delete(operation))
  }
  const failedListener = (request: Request) => {
    const entry = requestEntries.get(request)
    if (entry) { entry.finished = true; entry.failure = request.failure()?.errorText ?? "Request failed" }
  }
  page.on("requestfailed", failedListener)
  page.on("request", requestListener)
  page.on("response", listener)
  actors.onCleanup(async () => { page.off("requestfailed", failedListener); page.off("request", requestListener); page.off("response", listener); await Promise.allSettled([...pending]); if (failures.length) throw new AggregateError(failures, "Page receipt validation failed") })
  return { receipts, requests }
}

export async function bodyOffset(root: Locator, id: string) {
  return root.locator(`[data-msg-id="${id}"]`).evaluate((body, rootId) => {
    const scroller = body.closest<HTMLElement>(`[data-testid="${rootId}"]`)!
    return body.getBoundingClientRect().top - scroller.getBoundingClientRect().top
  }, tid.messageScroller)
}

export function expectedHtmlPreviewHeight(naturalHeight: number) {
  return Math.max(80, Math.min(2000, naturalHeight))
}

async function settledPages(root: Locator, traffic: PageTraffic) {
  await expect(root).toHaveAttribute("data-pagination-enabled", "true")
  await expect.poll(() => traffic.requests.every(request => request.finished)).toBe(true)
  const before = await waitForCommittedGeometry(root)
  expect(before.firstVisibleId).not.toBeNull()
  const requestCount = traffic.requests.length
  const after = await waitForCommittedGeometry(root)
  expect(traffic.requests).toHaveLength(requestCount)
  expect(Math.abs(await bodyOffset(root, before.firstVisibleId!) - before.firstVisibleOffset!)).toBeLessThanOrEqual(1)
  return { requestCount, before, after }
}

async function twoPages(page: Page, root: Locator, traffic: PageTraffic, direction: "older" | "newer", fast: boolean,
  phase?: { initial: number; startedAt: number; returnToMiddle: () => Promise<ReadingPositions> },
  settledBefore?: Awaited<ReturnType<typeof settledPages>>) {
  const stoppedBefore = settledBefore ?? await settledPages(root, traffic)
  expect(traffic.requests).toHaveLength(stoppedBefore.requestCount)
  const { receipts, requests } = traffic
  const requestBaseline = requests.length
  const initial = phase?.initial ?? receipts.filter(receipt => receipt.direction === direction && receipt.status === 200).length
  const positions: Array<{ time: number; top: number; height: number; total: number; admission: string | undefined }> = []
  return withScrollTraceAnalysis(page, `${direction}-two-real-pages`, async () => {
    if (phase) positions.push(...await phase.returnToMiddle())
    await root.hover()
    for (let step = 0; step < 100; step++) {
      if (receipts.filter(receipt => receipt.direction === direction && receipt.status === 200).length >= initial + 2) break
      const height = await root.evaluate(element => element.clientHeight)
      await page.mouse.wheel(0, (direction === "older" ? -1 : 1) * height * (fast ? 3 : 0.35))
      positions.push(await root.evaluate(element => ({ time: Date.now(), top: element.scrollTop, height: element.clientHeight, total: element.scrollHeight, admission: (element as HTMLElement).dataset.paginationEnabled })))
      await page.waitForTimeout(fast ? 8 : 32)
    }
    await expect.poll(() => receipts.filter(receipt => receipt.direction === direction && receipt.status === 200).length).toBeGreaterThanOrEqual(initial + 2)
    const accepted = receipts.filter(receipt => receipt.direction === direction && receipt.status === 200).slice(initial)
    if (phase) expect(accepted.every(receipt => receipt.timing.startTime >= phase.startedAt)).toBe(true)
    expect(new Set(accepted.map(receipt => receipt.cursor)).size).toBe(accepted.length)
    expect(new Set(accepted.flatMap(receipt => receipt.ids)).size).toBeGreaterThan(50)
    await expect(root).toHaveAttribute("data-pagination-enabled", "true")
    const stoppedAfter = await settledPages(root, traffic)
    const issued = requests.slice(requestBaseline).filter(request => request.direction === direction)
    expect(issued.length).toBeGreaterThanOrEqual(2)
    for (const request of issued) {
      expect(request.failure).toBeUndefined()
      expect(request.finished).toBe(true)
      const source = receipts.find(receipt => receipt.status === 200
        && (direction === "older" ? receipt.page?.olderCursor : receipt.page?.newerCursor) === request.cursor)
      expect(source, `${direction}: actual cursor producer`).toBeDefined()
      expect(receipts.find(receipt => receipt.direction === direction && receipt.cursor === request.cursor)?.status,
        `${direction}: actual cursor response`).toBe(200)
    }
    await markScrollTrace(page, `${direction}-page-owner-settled`, { detail: { observedAt: Date.now(), stoppedBefore, stoppedAfter, issued } })
    return positions
  }, { dataTransitionSource: direction === "older" ? "older-page" : "newer-page", commandDirection: direction === "older" ? "backward" : "forward" })
}

export async function trace(actors: CaseActors, page: Page, info: TestInfo, channelId: string) {
  await installScrollTrace(page)
  await installScrollTraceInCurrentDocument(page)
  await startScrollTrace(page, { scenario: info.title, identity: identity(channelId) })
  await markScrollTrace(page, "clock-calibration", { detail: await page.evaluate(() => ({ timeOrigin: performance.timeOrigin, performanceNow: performance.now(), epoch: Date.now() })) })
  await beginScrollTraceAnalysis(page, "reading-continuity-journey")
  let active = true
  const finish = async () => { if (active && !page.isClosed()) { active = false; await endScrollTraceAnalysis(page, "reading-continuity-journey"); await finishAndAttach(page, info) } }
  actors.onCleanup(finish)
  return finish
}


export async function moveToEdge(root: Locator, edge: "start" | "end") {
  await root.evaluate((element, target) => {
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: target === "start" ? -400 : 400, bubbles: true }))
    element.scrollTop = target === "start" ? 0 : element.scrollHeight
    element.dispatchEvent(new Event("scroll"))
  }, edge)
}

export async function prepareReadableRetry(actors: CaseActors, page: Page, root: Locator, retry: Locator, info: TestInfo, direction: "older" | "newer") {
  await retry.scrollIntoViewIfNeeded()
  await expect(retry).toBeEnabled()
  const read = () => retry.evaluate((button, scrollerId) => {
    const scroller = button.closest<HTMLElement>(`[data-testid="${scrollerId}"]`)
    if (!scroller) return { readable: false, hit: false, root: null }
    const rect = button.getBoundingClientRect(), viewport = scroller.getBoundingClientRect()
    const top = viewport.top + scroller.clientTop, left = viewport.left + scroller.clientLeft
    const right = left + scroller.clientWidth
    const capsuleHeight = Math.max(0, Number(scroller.dataset.composerOcclusion ?? 0))
    const bottom = top + scroller.clientHeight - capsuleHeight
    const hit = button.ownerDocument.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
    return {
      readable: button.isConnected && rect.width > 0 && rect.height > 0 && rect.top >= top && rect.bottom <= bottom && rect.left >= left && rect.right <= right,
      hit: button.contains(hit),
      bounds: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: rect.width, height: rect.height },
      viewport: { top, bottom, left, right },
      hitElement: hit ? { tag: hit.tagName, testId: hit.getAttribute("data-testid"), slot: hit.getAttribute("data-slot"),
        role: hit.getAttribute("role"), ownerTestId: hit.closest(`[data-testid="${scrollerId}"]`)?.getAttribute("data-testid") ?? null } : null,
      root: { tag: scroller.tagName, testId: scroller.dataset.testid, connected: scroller.isConnected,
        scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight,
        clientWidth: scroller.clientWidth, clientTop: scroller.clientTop, clientLeft: scroller.clientLeft, capsuleHeight,
        ready: scroller.querySelector("[data-read-position-ready]")?.getAttribute("data-read-position-ready"),
        pagination: scroller.dataset.paginationEnabled },
    }
  }, tid.messageScroller)
  let sample: Awaited<ReturnType<typeof read>> | undefined
  actors.onCleanup(async () => { await info.attach(`${direction}-retry-preparation.json`, {
    body: JSON.stringify(sample ?? null, null, 2), contentType: "application/json",
  }) })
  sample = await read()
  if (sample.bounds && sample.viewport) {
    const delta = sample.bounds.bottom > sample.viewport.bottom ? Math.ceil(sample.bounds.bottom - sample.viewport.bottom)
      : sample.bounds.top < sample.viewport.top ? Math.floor(sample.bounds.top - sample.viewport.top) : 0
    if (delta !== 0) {
      await root.hover()
      await page.mouse.wheel(0, delta)
    }
  }
  await expect.poll(async () => { sample = await read(); return sample }).toMatchObject({ readable: true, hit: true })
}

export async function lateNewGeometry(root: Locator, id: string) {
  return root.evaluate((element, target) => {
    const rootRect = element.getBoundingClientRect()
    const body = element.querySelector<HTMLElement>(`[data-msg-id="${target}"] [data-community-message-body]`)
    const divider = element.querySelector<HTMLElement>(`[data-message-divider-for="${target}"] [data-new-divider]`)
    const box = (node: HTMLElement | null) => {
      if (!node) return null
      const rect = node.getBoundingClientRect()
      return { connected: node.isConnected, width: rect.width, height: rect.height,
        top: rect.top, bottom: rect.bottom, offset: rect.top - rootRect.top }
    }
    return { top: element.scrollTop, height: element.scrollHeight,
      ids: Array.from(element.querySelectorAll<HTMLElement>("[data-msg-id]")).map(body => body.dataset.msgId),
      keys: Array.from(element.querySelectorAll<HTMLElement>("[data-message-row-key]")).map(row => row.dataset.messageRowKey),
      ready: element.querySelector('[data-read-position-ready]')?.getAttribute("data-read-position-ready"),
      body: box(body), divider: box(divider), dividerFor: divider?.closest("[data-message-divider-for]")?.getAttribute("data-message-divider-for") }
  }, id)
}


export type ReadingContinuityScenario = { readonly kind: "channel" | "dm"; readonly narrow: boolean; readonly fast: boolean }

export function registerReadingContinuityJourneyTests(scenarios: readonly ReadingContinuityScenario[]) {
  for (const { kind, narrow, fast } of scenarios) {
  test(`${kind} ${narrow ? "narrow" : "desktop"} ${fast ? "fast" : "slow"} preserves reading across two real pages in both directions`, async ({ caseActors }, info) => {
        test.setTimeout(240_000)
        const actors = await caseActors(["alice", "bob"])
        const value = await prepare(actors, kind)
        const { page, context, path, ids, endpoint, channelId } = value
        await page.setViewportSize(narrow ? { width: 390, height: 844 } : { width: 1280, height: 800 })
        const traffic = observePages(actors, page, endpoint)
        const { receipts } = traffic
        const firstOlder = await holdNextRequest(actors, page, `**${endpoint}**`, url => url.searchParams.get("cursor") === value.middle.page.olderCursor)
        const proxy = await proxyCommunityWebSockets(context)
        const middleSeq = value.middle.messages.find((message) => message.id === ids[150])?.seq ?? 151
        if (kind === "dm") await enterDmMiddle(actors, value)
        else await gotoAfterUserWsAuth(page, `${path}?seq=${middleSeq}`)
        const root = page.getByTestId(tid.messageScroller)
        await expect(page.getByTestId(tid.message(ids[150]))).toBeInViewport()
        await expect(root.locator('[data-read-position-ready="true"]')).toBeVisible()
        const finishOlderTrace = await trace(actors, page, info, channelId)
        const draft = `retained ${kind} ${narrow} ${fast}`
        await composerEditable(page).fill(draft)
        expect((await firstOlder.matched).searchParams.get("cursor")).toBe(value.middle.page.olderCursor)
        expect(receipts.filter(receipt => receipt.cursor === value.middle.page.olderCursor && receipt.status === 200)).toHaveLength(0)
        const initialBody = await waitForCommittedGeometry(root)
        expect(initialBody.firstVisibleId).not.toBeNull()
        firstOlder.release()
        await expect.poll(() => receipts.filter(receipt => receipt.cursor === value.middle.page.olderCursor && receipt.status === 200).length).toBe(1)
        await expect.poll(() => receipts.filter(receipt => receipt.cursor === value.middle.page.newerCursor && receipt.status === 200).length).toBe(1)
        await expect(root).toHaveAttribute("data-pagination-enabled", "true")
        expect(Math.abs(await bodyOffset(root, initialBody.firstVisibleId!) - initialBody.firstVisibleOffset!)).toBeLessThanOrEqual(1)
        const initialNeighborhood = await settledPages(root, traffic)
        await markScrollTrace(page, "initial-current-page-and-two-neighbors", { detail: { initialBody, initialNeighborhood,
          olderCursor: value.middle.page.olderCursor, newerCursor: value.middle.page.newerCursor } })
        await firstOlder.dispose()
        const olderPositions = await twoPages(page, root, traffic, "older", fast, undefined, initialNeighborhood)
        await finishOlderTrace()
        let newerPositions: ReadingPositions
        let finishNewerTrace: Awaited<ReturnType<typeof trace>>
        let newerPhase: { initial: number; startedAt: number } | undefined
        if (kind === "channel") {
          await page.goto(`${path}?seq=${middleSeq}`, { waitUntil: "commit" })
          await expect(page.getByTestId(tid.message(ids[150]))).toBeInViewport()
          await expect(root.locator('[data-read-position-ready="true"]')).toBeVisible()
          await expect(composerEditable(page)).toHaveText(draft)
          finishNewerTrace = await trace(actors, page, info, channelId)
          newerPositions = await twoPages(page, root, traffic, "newer", fast)
        } else {
          await expect(root.locator('[data-read-position-ready="true"]')).toBeVisible()
          await expect(composerEditable(page)).toHaveText(draft)
          newerPhase = Object.freeze({ initial: receipts.filter(receipt => receipt.direction === "newer" && receipt.status === 200).length, startedAt: Date.now() })
          finishNewerTrace = await trace(actors, page, info, channelId)
          newerPositions = await twoPages(page, root, traffic, "newer", fast, {
            ...newerPhase,
            returnToMiddle: async () => {
              const positions = await returnToDmMiddle(value, fast)
              await expect(composerEditable(page)).toHaveText(draft)
              return positions
            },
          })
        }
        await root.hover()
        const returnLatestHeight = await root.evaluate(element => element.clientHeight)
        expect(returnLatestHeight).toBeGreaterThan(0)
        await page.mouse.wheel(0, -returnLatestHeight)
        await expect.poll(() => root.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeGreaterThan(CONVERSATION_TAIL_SPACE_PX)
        const returnLatestBefore = await waitForCommittedGeometry(root)
        expect(returnLatestBefore.firstVisibleId).not.toBeNull()
        expect(returnLatestBefore.distanceToEnd).toBeGreaterThan(CONVERSATION_TAIL_SPACE_PX)
        await expect(page.getByTestId(tid.scrollToPresent)).toBeVisible()
        await expect(page.getByTestId(tid.scrollToPresent)).toBeEnabled()
        await markScrollTrace(page, "return-latest-premise", { detail: { geometry: returnLatestBefore } })
        await page.getByTestId(tid.scrollToPresent).click()
        await expect(page.getByTestId(tid.message(ids.at(-1)!))).toBeVisible()
        await waitForStableTail(root, "return-latest")
        let before: Awaited<ReturnType<typeof waitForCommittedGeometry>> | undefined
        let dmReentry: unknown
        if (!fast) {
          const peer = await actors.seed.seedMessage("bob", channelId, `peer append ${info.title}`)
          await expect.poll(() => proxy.frames.flatMap(communityFrameEvents).filter(event =>
            event.type === "community:message.create" && event.channelId === channelId && event.message?.id === peer).length).toBe(1)
          await expect(page.getByTestId(tid.message(peer))).toBeVisible()
          await waitForStableTail(root, "peer-append")
          const html = await seedResizableHtmlPreview(page, channelId)
          const frame = page.getByTestId(tid.htmlPreviewFrame(html.attachmentId))
          await expect(page.getByTestId(tid.htmlPreview(html.attachmentId))).toHaveAttribute("data-html-preview-status", "ready")
          await frame.evaluate(element => (element as HTMLIFrameElement).contentWindow?.postMessage({ type: "scroll-fixture-height", height: 420 }, "*"))
          await expect(frame).toHaveCSS("height", `${expectedHtmlPreviewHeight(420)}px`)
          await waitForStableTail(root, "real-html-growth")
          await root.hover()
          await page.mouse.wheel(0, -300)
          await expect.poll(() => root.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeGreaterThan(1)
          const passiveBody = await waitForCommittedGeometry(root)
          before = passiveBody
          expect(passiveBody.firstVisibleId).not.toBeNull()
          const hiddenPeer = await actors.seed.seedMessage("bob", channelId, `history append ${info.title}`)
          await expect.poll(() => proxy.frames.flatMap(communityFrameEvents).some(event =>
            event.type === "community:message.create" && event.message?.id === hiddenPeer)).toBe(true)
          await expect.poll(async () => Math.abs(await bodyOffset(root, passiveBody.firstVisibleId!) - passiveBody.firstVisibleOffset!)).toBeLessThanOrEqual(1)
          await expect(composerEditable(page)).toHaveText(draft)
          if (kind === "dm") {
            await finishNewerTrace()
            const readBefore = await readAuthoritativeState(actors, value)
            const reentryResponse = confirmCommunityFixtureApiResponse(page.waitForResponse(response => {
              const url = new URL(response.url())
              return response.request().method() === "GET" && url.pathname === endpoint
                && url.searchParams.get("entry") === "1" && url.searchParams.get("window") === "tail"
            }))
            void reentryResponse.catch(() => undefined)
            await page.goto(path, { waitUntil: "commit" })
            const reloaded = await reentryResponse
            expect(reloaded.status()).toBe(200)
            const entry = CommunityConversationEntryReadSchema.parse(await reloaded.json())
            expect(entry.channelId).toBe(channelId)
            expect(entry.viewerId).toBe(actors.userId("alice"))
            expect(entry.selection).toEqual({ reason: "tail", anchorMessageId: null })
            expect(entry.readState.lastReadSeq).toBeGreaterThanOrEqual(readBefore.state.lastReadSeq)
            await expect(root.locator('[data-read-position-ready="true"]')).toBeVisible()
            await expect(composerEditable(page)).toHaveText(draft)
            await expect(page.getByTestId(tid.message(hiddenPeer))).toBeVisible()
            await waitForStableTail(root, "DM-hard-reentry-tail")
            const readAfter = await readAuthoritativeState(actors, value)
            expect(readAfter.state.lastReadSeq).toBeGreaterThanOrEqual(readBefore.state.lastReadSeq)
            dmReentry = { readBefore, selection: entry.selection, cutoff: entry.newBoundary.afterSeq,
              readAfter, geometry: await waitForCommittedGeometry(root) }
          }
        }
        await info.attach("reading-cursor-stages.json", { body: JSON.stringify({ kind, narrow, fast, receipts, requests: traffic.requests, olderPositions, newerPositions, newerPhase, returnLatestBefore, before, dmReentry }, null, 2), contentType: "application/json" })
  })
  }
}
