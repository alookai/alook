import { CURRENT_COMMUNITY_FIXTURE_HEADERS, confirmCommunityFixtureApiResponse } from "./_fixtures/business-contract"
import { devices, type Locator, type Page } from "@playwright/test"
import { expect, test } from "./_fixtures/case-fixture"

import { composerEditable, waitForElementMotion } from "./_fixtures/actions"
import { tid } from "./_fixtures/testids"

const RAIL_ENDPOINT = "/api/community/users/me/server-rail"

type RailGeometry = {
  rootScrollTop: number
  railScrollTop: number
  railMaxScrollTop: number
  railClientHeight: number
  railScrollHeight: number
  target: { top: number; bottom: number }
  userBar: { top: number; bottom: number }
  add: { top: number; bottom: number }
  targetOwnsCenter: boolean
}

async function railGeometry(page: Page, serverId: string): Promise<RailGeometry> {
  return page.getByTestId(tid.serverIcon(serverId)).evaluate((target, ids) => {
    const nav = target.closest("nav")
    const rail = nav?.querySelector<HTMLElement>(`[data-testid='${ids.rail}']`)
    const userBar = document.querySelector<HTMLElement>("[data-slot='community-user-bar-overlay']")
      ?.firstElementChild as HTMLElement | null
    const add = nav?.querySelector<HTMLElement>(`[data-testid='${ids.add}']`)
    let root = nav?.parentElement ?? null
    while (root && getComputedStyle(root).position !== "fixed") root = root.parentElement
    if (!root || !rail || !userBar || !add) throw new Error("missing server rail geometry node")
    const targetRect = target.getBoundingClientRect()
    const userBarRect = userBar.getBoundingClientRect()
    const addRect = add.getBoundingClientRect()
    const hit = document.elementFromPoint(
      targetRect.left + targetRect.width / 2,
      targetRect.top + targetRect.height / 2,
    )
    return {
      rootScrollTop: root.scrollTop,
      railScrollTop: rail.scrollTop,
      railMaxScrollTop: rail.scrollHeight - rail.clientHeight,
      railClientHeight: rail.clientHeight,
      railScrollHeight: rail.scrollHeight,
      target: { top: targetRect.top, bottom: targetRect.bottom },
      userBar: { top: userBarRect.top, bottom: userBarRect.bottom },
      add: { top: addRect.top, bottom: addRect.bottom },
      targetOwnsCenter: target.contains(hit),
    }
  }, { rail: tid.serverRailScroll, add: tid.serverAdd })
}

async function dispatchTouchGesture(
  page: Page,
  origin: Locator,
  start: { x: number; y: number },
  end: { x: number; y: number },
  holdMs: number,
  probe?: { source: Locator; target: Locator; expectsMenu: boolean },
  liveTargetRatio = 0.5,
  previewScreenshotPath?: string,
) {
  await page.evaluate(() => {
    Reflect.set(window, "__railTouchEvents", [])
    if (Reflect.get(window, "__railTouchProbeInstalled")) return
    Reflect.set(window, "__railTouchProbeInstalled", true)
    for (const type of ["touchstart", "touchmove", "touchend", "touchcancel", "contextmenu"]) {
      document.addEventListener(type, () => {
        const events = Reflect.get(window, "__railTouchEvents") as string[] | undefined
        events?.push(type)
      }, { capture: true })
    }
  })
  const dispatch = (type: "touchstart" | "touchmove" | "touchend", point: { x: number; y: number }) =>
    origin.evaluate((element, args) => {
      const pointer = (type: "pointerdown" | "pointerup") => new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        pointerId: 1,
        pointerType: "touch",
        isPrimary: true,
        button: 0,
        buttons: type === "pointerdown" ? 1 : 0,
        clientX: args.point.x,
        clientY: args.point.y,
      })
      if (args.type === "touchstart") element.dispatchEvent(pointer("pointerdown"))
      const touch = new Touch({
        identifier: 1,
        target: element,
        clientX: args.point.x,
        clientY: args.point.y,
        screenX: args.point.x,
        screenY: args.point.y,
      })
      element.dispatchEvent(new TouchEvent(args.type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        touches: args.type === "touchend" ? [] : [touch],
        targetTouches: args.type === "touchend" ? [] : [touch],
        changedTouches: [touch],
      }))
      if (args.type === "touchend") element.dispatchEvent(pointer("pointerup"))
    }, { type, point })
  await dispatch("touchstart", start)
  await page.waitForTimeout(20)
  if (holdMs > 0) await page.waitForTimeout(holdMs)
  let sawHeldMenu = false
  let sawMenuUnmounted = false
  if (probe?.expectsMenu) {
    await expect(page.getByRole("menu")).toBeVisible()
    sawHeldMenu = true
  }
  let sawDragging = false
  let sawFeedback = false
  let capturedPreview = false
  let currentEnd = end
  for (let step = 1; step <= 8; step += 1) {
    const ratio = step / 8
    if (probe) {
      const liveTarget = await probe.target.boundingBox()
      if (liveTarget) {
        currentEnd = {
          x: liveTarget.x + liveTarget.width / 2,
          y: liveTarget.y + liveTarget.height * liveTargetRatio,
        }
      }
    }
    const currentPoint = {
      x: start.x + (currentEnd.x - start.x) * ratio,
      y: start.y + (currentEnd.y - start.y) * ratio,
    }
    await dispatch("touchmove", currentPoint)
    await page.waitForTimeout(20)
    if (probe) {
      const dragging = await probe.source.getAttribute("data-dragging") === "true"
      sawDragging ||= dragging
      if (dragging && probe.expectsMenu && !sawMenuUnmounted) {
        await expect(page.getByRole("menu")).toHaveCount(0)
        await expect(page.locator('[data-slot="context-menu-content"]')).toHaveCount(0)
        await expect.poll(() => probe.target.evaluate((element) => {
          const rect = element.getBoundingClientRect()
          return element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
        })).toBe(true)
        sawMenuUnmounted = true
      }
      sawFeedback ||= await probe.target.evaluate((element) => !!element.closest("[data-rail-preview]"))
      if (sawFeedback && previewScreenshotPath && !capturedPreview) {
        capturedPreview = true
        await page.screenshot({ path: previewScreenshotPath })
      }
    }
  }
  await dispatch("touchend", currentEnd)
  await page.waitForTimeout(20)
  await expect(page.locator("[data-rail-floating-preview]")).toHaveCount(0)
  if (probe?.expectsMenu) {
    expect(sawHeldMenu).toBe(true)
    expect(sawMenuUnmounted).toBe(true)
    await expect(page.getByRole("menu")).toHaveCount(0)
    await expect(page.locator('[data-slot="context-menu-content"]')).toHaveCount(0)
  }
  return {
    events: await page.evaluate(() => Reflect.get(window, "__railTouchEvents") as string[]),
    sawDragging,
    sawFeedback,
    sawHeldMenu,
    sawMenuUnmounted,
  }
}

async function dispatchNativeTouchSwipe(
  page: Page,
  start: { x: number; y: number },
  end: { x: number; y: number },
) {
  const session = await page.context().newCDPSession(page)
  try {
    const point = (x: number, y: number) => [{
      x,
      y,
      radiusX: 1,
      radiusY: 1,
      force: 1,
      id: 1,
    }]
    await session.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: point(start.x, start.y),
    })
    for (let step = 1; step <= 8; step += 1) {
      const ratio = step / 8
      await session.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: point(
          start.x + (end.x - start.x) * ratio,
          start.y + (end.y - start.y) * ratio,
        ),
      })
      await page.waitForTimeout(20)
    }
    await session.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    })
  } finally {
    await session.detach()
  }
}

async function touchDrag(
  page: Page,
  source: Locator,
  target: Locator,
  targetRatio = 0.5,
  previewScreenshotPath?: string,
) {
  const scrollIntoView = async (locator: Locator) => {
    let lastError: unknown
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await locator.scrollIntoViewIfNeeded()
        await expect(locator).toBeVisible()
        return
      } catch (error) {
        lastError = error
        await page.waitForTimeout(50)
      }
    }
    throw lastError
  }
  await scrollIntoView(source)
  await scrollIntoView(target)
  await waitForElementMotion(source)
  const sourceTestId = await source.getAttribute("data-testid")
  expect(sourceTestId).not.toBeNull()
  const sourceBox = await source.boundingBox()
  const targetBox = await target.boundingBox()
  if (!sourceBox || !targetBox) throw new Error("touch drag target is outside the viewport")
  const result = await dispatchTouchGesture(
    page,
    source,
    { x: sourceBox.x + sourceBox.width / 2, y: sourceBox.y + sourceBox.height / 2 },
    { x: targetBox.x + targetBox.width / 2, y: targetBox.y + targetBox.height * targetRatio },
    660,
    { source, target, expectsMenu: sourceTestId!.startsWith(tid.serverIcon("")) },
    targetRatio,
    previewScreenshotPath,
  )
  expect(result.sawDragging).toBe(true)
  return { ...result, sourceTestId }
}

async function startStationaryTouch(page: Page, origin: Locator) {
  const box = await origin.boundingBox()
  if (!box) throw new Error("touch target is outside the viewport")
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  const session = await page.context().newCDPSession(page)
  try {
    await session.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ ...point, radiusX: 1, radiusY: 1, force: 1, id: 2 }],
    })
  } catch (error) {
    await session.detach()
    throw error
  }
  return async () => {
    try {
      await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
    } finally { await session.detach() }
  }
}

async function expectTouchPatch(
  page: Page,
  action: () => Promise<{ sourceTestId: string | null }>,
) {
  const response = page.waitForResponse((candidate) => (
    candidate.request().method() === "PATCH"
    && new URL(candidate.url()).pathname === RAIL_ENDPOINT
  ), { timeout: 15_000 })
  const reconcile = Promise.all([
    page.waitForResponse((candidate) => candidate.request().method() === "GET"
      && new URL(candidate.url()).pathname === "/api/community/servers"),
    page.waitForResponse((candidate) => candidate.request().method() === "GET"
      && new URL(candidate.url()).pathname === "/api/community/users/me/server-folders"),
  ])
  const { sourceTestId } = await action()
  expect((await response).status()).toBe(200)
  expect((await reconcile).every((candidate) => candidate.status() === 200)).toBe(true)
  if (sourceTestId) await expect(page.getByTestId(sourceTestId)).toBeFocused()
  return (await response).json() as Promise<{ createdFolderIds: Record<string, string> }>
}

async function dragUntilNativeDrop(
  page: Page,
  source: Locator,
  target: Locator,
  hasCommitted: () => boolean,
  targetPosition: { x: number; y: number } = { x: 28, y: 34 },
): Promise<void> {
  await page.evaluate(() => {
    const events = Reflect.get(window, "__railDragEvents") as string[] | undefined
    events?.splice(0)
  })
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await source.dragTo(target, {
      targetPosition,
      force: true,
    })
    await page.waitForTimeout(250)
    const dropped = await page.evaluate(() => (
      ((Reflect.get(window, "__railDragEvents") as string[] | undefined) ?? []).includes("drop")
    ))
    // A commit without our capture listener seeing `drop` should still fail
    // the assertions below, but it must never trigger a second PATCH.
    if (dropped || hasCommitted()) return
  }
}

async function expectFirstNativeServerTap(
  page: Page,
  serverId: string,
  railPatches: string[],
) {
  const target = page.getByTestId(tid.serverIcon(serverId))
  const targetTestId = tid.serverIcon(serverId)
  const destination = `/c/channels/${serverId}`
  await expect(target).toBeVisible({ timeout: 30_000 })
  const patchesBeforeTap = railPatches.length
  await target.evaluate((element, args) => {
    const state = {
      touchStarts: 0,
      clicks: 0,
      pushes: [] as string[],
      sameNodeAtTouchStart: false,
      sameNodeAtClick: false,
    }
    Reflect.set(window, "__railFirstTapProbe", state)
    element.addEventListener("touchstart", () => {
      state.touchStarts += 1
      state.sameNodeAtTouchStart = element.isConnected
        && document.querySelector(`[data-testid="${args.testId}"]`) === element
    }, { once: true })
    element.addEventListener("click", () => {
      state.clicks += 1
      state.sameNodeAtClick = element.isConnected
        && document.querySelector(`[data-testid="${args.testId}"]`) === element
    }, { once: true })
    const pushState = history.pushState
    history.pushState = function (data, unused, url) {
      const pathname = url === undefined || url === null
        ? location.pathname
        : new URL(String(url), location.href).pathname
      if (pathname === args.destination) state.pushes.push(pathname)
      return pushState.call(history, data, unused, url)
    }
  }, { destination, testId: targetTestId })

  await target.tap()
  await expect.poll(
    () => new URL(page.url()).pathname,
    { timeout: 30_000 },
  ).toBe(destination)
  expect(await page.evaluate(() => {
    const state = Reflect.get(window, "__railFirstTapProbe") as {
      touchStarts: number
      clicks: number
      pushes: string[]
      sameNodeAtTouchStart: boolean
      sameNodeAtClick: boolean
    }
    return {
      touchStarts: state.touchStarts,
      clicks: state.clicks,
      pushes: state.pushes,
      sameNodeAtTouchStart: state.sameNodeAtTouchStart,
      sameNodeAtClick: state.sameNodeAtClick,
    }
  })).toEqual({
    touchStarts: 1,
    clicks: 1,
    pushes: [destination],
    sameNodeAtTouchStart: true,
    sameNodeAtClick: true,
  })
  expect(railPatches).toHaveLength(patchesBeforeTap)
}

test("first native Server tap is one root push with a stable handle and zero rail PATCH", async ({ caseActors }) => {
  test.setTimeout(120_000)

  const actors = await caseActors(["alice", "bob"])
  const { asUser, userId } = actors
  const { seedChannel, seedDm, seedJoinServer, seedServer } = actors.seed

  const stamp = Date.now()
  const serverId = await seedServer("alice", `First tap ${stamp}`)
  await seedChannel("alice", serverId, `first-tap-${stamp}`)
  await seedJoinServer("alice", "bob", serverId)
  const dmId = await seedDm("alice", userId("bob"))

  const cold = await asUser("alice", devices["Pixel 7"])
  const coldPatches: string[] = []
  cold.page.on("request", (request) => {
    if (request.method() === "PATCH" && new URL(request.url()).pathname === RAIL_ENDPOINT) {
      coldPatches.push(request.postData() ?? "")
    }
  })
  await cold.page.goto("/c/me")
  await expectFirstNativeServerTap(cold.page, serverId, coldPatches)

  const warm = await asUser("bob", devices["Pixel 7"])
  const warmPatches: string[] = []
  warm.page.on("request", (request) => {
    if (request.method() === "PATCH" && new URL(request.url()).pathname === RAIL_ENDPOINT) {
      warmPatches.push(request.postData() ?? "")
    }
  })
  await warm.page.goto(`/c/channels/${serverId}`)
  await expect(warm.page.getByTestId(tid.serverIcon(serverId))).toBeVisible({ timeout: 30_000 })
  await warm.page.getByTestId(tid.homeButton).click()
  await expect.poll(
    () => new URL(warm.page.url()).pathname,
    { timeout: 30_000 },
  ).toBe("/c/me")
  await warm.page.getByTestId(tid.dmRow(dmId)).click()
  await expect.poll(() => new URL(warm.page.url()).pathname).toBe(`/c/me/${dmId}`)
  await warm.page.reload()
  await expect.poll(() => new URL(warm.page.url()).pathname).toBe(`/c/me/${dmId}`)
  await warm.page.getByRole("banner").getByRole("button", { name: "Back" }).click()
  await expect.poll(() => new URL(warm.page.url()).pathname).toBe("/c/me")
  await expect(warm.page.getByTestId(tid.serverIcon(serverId))).toBeVisible({ timeout: 30_000 })
  await expectFirstNativeServerTap(warm.page, serverId, warmPatches)
})

test("server rail keeps scroll separate from React DnD native and touch drag", async ({ caseActors, caseResources }, testInfo) => {
  test.setTimeout(150_000)

  const actors = await caseActors(["alice"])
  const { asUser } = actors
  const { seedChannel, seedServer } = actors.seed

  const stamp = Date.now()
  const first = await seedServer("alice", `Rail first ${stamp}`)
  const second = await seedServer("alice", `Rail second ${stamp}`)
  const overflowServers: string[] = []
  for (let index = 0; index < 18; index++) {
    overflowServers.push(await seedServer("alice", `Rail overflow ${index} ${stamp}`))
  }
  const tail = overflowServers.at(-1)!
  const swipeServer = overflowServers.at(-2)!
  const scrollSwipeServer = overflowServers.at(-5)!
  const channel = await seedChannel("alice", first, `rail-${stamp}`)
  const { page } = await asUser("alice", {
    ...devices["Pixel 7"],
    viewport: { width: 1280, height: 900 },
  })
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`/c/channels/${first}/${channel}`)
  await expect(page.getByTestId(tid.serverIcon(first))).toBeVisible({ timeout: 30_000 })

  const railRequests: Array<{ body: unknown; status?: number }> = []
  page.on("request", (request) => {
    if (request.method() !== "PATCH" || new URL(request.url()).pathname !== RAIL_ENDPOINT) return
    railRequests.push({ body: request.postDataJSON() })
  })
  page.on("response", (response) => {
    if (response.request().method() !== "PATCH" || new URL(response.url()).pathname !== RAIL_ENDPOINT) return
    const current = railRequests.at(-1)
    if (current) current.status = response.status()
  })

  const source = page.getByTestId(tid.serverIcon(first))
  const target = page.getByTestId(tid.serverIcon(second))
  await source.focus()
  await expect(source.locator("xpath=ancestor::*[@data-slot='context-menu-trigger'][1]")).toBeVisible()
  await target.focus()
  await expect(target.locator("xpath=ancestor::*[@data-slot='context-menu-trigger'][1]")).toBeVisible()
  await page.evaluate(() => {
    const events: string[] = []
    Reflect.set(window, "__railDragEvents", events)
    for (const type of ["dragstart", "dragenter", "dragover", "drop", "dragend"]) {
      document.addEventListener(type, () => events.push(type), { capture: true })
    }
  })
  const sourceDraggable = source.locator("xpath=ancestor-or-self::*[@draggable='true'][1]")
  const targetDraggable = target.locator("xpath=ancestor-or-self::*[@draggable='true'][1]")
  await expect(sourceDraggable).toHaveCount(1)
  await expect(targetDraggable).toHaveCount(1)
  await dragUntilNativeDrop(page, sourceDraggable, targetDraggable, () => railRequests.length > 0)
  const dragEvents = await page.evaluate(() => Reflect.get(window, "__railDragEvents"))
  expect(dragEvents).toContain("dragstart")
  expect(dragEvents).toContain("drop")
  await expect.poll(() => railRequests.length, { timeout: 10_000 }).toBe(1)
  expect(railRequests).toHaveLength(1)
  expect(railRequests[0]?.body).toMatchObject({
    commands: [{ kind: "reorder-top-level" }],
  })
  await expect.poll(() => railRequests[0]?.status).toBe(200)

  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole("banner").getByRole("button", { name: "Back" }).click()
  await expect.poll(() => new URL(page.url()).pathname).toBe(`/c/channels/${first}`)
  const rail = page.getByTestId(tid.serverRailScroll)
  await rail.evaluate((element) => { element.scrollTop = element.scrollHeight })
  await expect.poll(async () => (await railGeometry(page, tail)).railScrollTop)
    .toBeGreaterThan(0)
  await expect.poll(async () => (await railGeometry(page, tail)).targetOwnsCenter)
    .toBe(true)
  const mobileTail = await railGeometry(page, tail)
  expect(mobileTail.rootScrollTop).toBe(0)
  expect(mobileTail.railScrollTop).toBe(mobileTail.railMaxScrollTop)
  expect(mobileTail.target.bottom).toBeLessThanOrEqual(mobileTail.userBar.top + 0.5)
  expect(mobileTail.targetOwnsCenter).toBe(true)
  await rail.evaluate((element) => { element.scrollTop = Math.max(0, element.scrollHeight - element.clientHeight - 120) })
  const beforeSwipe = await rail.evaluate((element) => element.scrollTop)
  const swipeTarget = page.getByTestId(tid.serverIcon(scrollSwipeServer))
  await expect(swipeTarget).toBeInViewport()
  const swipeBox = await swipeTarget.boundingBox()
  expect(swipeBox).not.toBeNull()
  await expect(swipeTarget).toHaveCSS("touch-action", "auto")
  await dispatchNativeTouchSwipe(
    page,
    { x: swipeBox!.x + 22, y: swipeBox!.y + 22 },
    { x: swipeBox!.x + 22, y: Math.max(20, swipeBox!.y - 120) },
  )
  expect(railRequests).toHaveLength(1)
  await expect.poll(() => rail.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(beforeSwipe)
  expect(new URL(page.url()).pathname).toBe(`/c/channels/${first}`)
  await page.waitForTimeout(300)

  await rail.evaluate((element) => { element.scrollTop = element.scrollHeight })
  await expect(page.getByTestId(tid.serverIcon(tail))).toBeInViewport()
  await expect(page.getByTestId(tid.serverIcon(swipeServer))).toBeInViewport()
  const tapTarget = page.getByTestId(tid.serverIcon(tail))
  await tapTarget.evaluate((element) => {
    Reflect.set(window, "__railTapClicks", 0)
    element.addEventListener("click", () => {
      Reflect.set(window, "__railTapClicks", Number(Reflect.get(window, "__railTapClicks")) + 1)
    })
  })
  await tapTarget.tap()
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "__railTapClicks"))).toBe(1)
  await expect.poll(() => new URL(page.url()).pathname).toBe(`/c/channels/${tail}`)
  expect(railRequests).toHaveLength(1)
  await page.goto(`/c/channels/${first}/${channel}`)
  await page.getByRole("banner").getByRole("button", { name: "Back" }).click()
  await expect.poll(() => new URL(page.url()).pathname).toBe(`/c/channels/${first}`)
  await expect(page.getByTestId(tid.serverIcon(first))).toBeVisible({ timeout: 30_000 })
  await rail.evaluate((element) => { element.scrollTop = element.scrollHeight })
  await expect(page.getByTestId(tid.serverIcon(tail))).toBeInViewport()
  await expect(page.getByTestId(tid.serverIcon(swipeServer))).toBeInViewport()
  const createResponsePromise = page.waitForResponse((response) => (
    response.request().method() === "PATCH"
    && new URL(response.url()).pathname === RAIL_ENDPOINT
  ), { timeout: 15_000 })
  const createReconcilePromise = Promise.all([
    page.waitForResponse((response) => response.request().method() === "GET"
      && new URL(response.url()).pathname === "/api/community/servers"),
    page.waitForResponse((response) => response.request().method() === "GET"
      && new URL(response.url()).pathname === "/api/community/users/me/server-folders"),
  ])
  const firstTouch = await touchDrag(
    page,
    page.getByTestId(tid.serverIcon(tail)),
    page.getByTestId(tid.serverIcon(swipeServer)),
    0.5,
    testInfo.outputPath("server-rail-touch-preview-390-light.png"),
  )
  expect(firstTouch.events).toContain("touchstart")
  expect(firstTouch.events).toContain("touchmove")
  expect(firstTouch.events).toContain("touchend")
  expect(firstTouch.events).toContain("contextmenu")
  expect(firstTouch.sawHeldMenu).toBe(true)
  expect(firstTouch.sawMenuUnmounted).toBe(true)
  expect(firstTouch.sawDragging).toBe(true)
  expect(firstTouch.sawFeedback).toBe(true)
  await expect(page.locator("[data-rail-preview]")).toHaveCount(0)
  const createResponse = await createResponsePromise
  expect(createResponse.status()).toBe(200)
  expect((await createReconcilePromise).every((response) => response.status() === 200)).toBe(true)
  if (firstTouch.sourceTestId) {
    await expect(page.getByTestId(firstTouch.sourceTestId)).toBeFocused()
  }
  expect(railRequests).toHaveLength(2)
  expect(railRequests[1]?.body).toMatchObject({
    commands: [
      { kind: "create-folder", name: "Group", serverIds: [swipeServer, tail] },
      { kind: "reorder-top-level" },
    ],
  })
  const createdFirst = await createResponse.json() as { createdFolderIds: Record<string, string> }
  const firstFolder = page.getByTestId(tid.serverRailFolder(Object.values(createdFirst.createdFolderIds)[0]!))
  await expect(firstFolder).toBeVisible()

  await expectTouchPatch(page, () => touchDrag(
    page,
    page.getByTestId(tid.serverIcon(tail)),
    page.getByTestId(tid.serverIcon(swipeServer)),
    0.15,
  ))
  expect(railRequests[2]?.body).toMatchObject({
    commands: [{ kind: "replace-folder-items" }],
  })

  const nearbyTopLevel = overflowServers.at(-3)!
  await expectTouchPatch(page, () => touchDrag(
    page,
    page.getByTestId(tid.serverIcon(tail)),
    page.getByTestId(tid.serverIcon(nearbyTopLevel)),
    0.15,
  ))
  expect(railRequests[3]?.body).toMatchObject({
    commands: [
      { kind: "replace-folder-items" },
      { kind: "reorder-top-level" },
    ],
  })

  await expectTouchPatch(page, () => touchDrag(
    page,
    page.getByTestId(tid.serverIcon(tail)),
    firstFolder,
  ))
  expect(railRequests[4]?.body).toMatchObject({
    commands: [{ kind: "replace-folder-items" }, { kind: "reorder-top-level" }],
  })

  const secondGroupSource = overflowServers.at(-4)!
  const createdSecond = await expectTouchPatch(page, () => touchDrag(
    page,
    page.getByTestId(tid.serverIcon(secondGroupSource)),
    page.getByTestId(tid.serverIcon(nearbyTopLevel)),
  ))
  expect(railRequests[5]?.body).toMatchObject({
    commands: [{ kind: "create-folder" }, { kind: "reorder-top-level" }],
  })
  const secondFolder = page.getByTestId(tid.serverRailFolder(Object.values(createdSecond.createdFolderIds)[0]!))
  await expect(secondFolder).toBeVisible()

  await expectTouchPatch(page, () => touchDrag(
    page,
    page.getByTestId(tid.serverIcon(tail)),
    secondFolder,
  ))
  expect(railRequests[6]?.body).toMatchObject({
    commands: [
      { kind: "replace-folder-items" },
      { kind: "replace-folder-items" },
    ],
  })

  const readFolderIds = async () => {
    const response = await confirmCommunityFixtureApiResponse(page.request.get("/api/community/users/me/server-folders", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS }))
    expect(response.status()).toBe(200)
    const body = await response.json() as { topOrder: Array<{ kind: "server" | "folder"; id: string }> }
    return body.topOrder.filter((entry) => entry.kind === "folder").map((entry) => entry.id)
  }
  const firstFolderId = Object.values(createdFirst.createdFolderIds)[0]!
  const secondFolderId = Object.values(createdSecond.createdFolderIds)[0]!
  expect(await readFolderIds()).toEqual([secondFolderId, firstFolderId])
  await expectTouchPatch(page, () => touchDrag(page, secondFolder, firstFolder, 0.85))
  expect(await readFolderIds()).toEqual([firstFolderId, secondFolderId])
  expect(railRequests[7]?.body).toMatchObject({
    commands: [{ kind: "reorder-top-level" }],
  })
  await expect(page.getByTestId(tid.serverIcon(tail))).toBeVisible()
  await rail.evaluate((element) => { element.scrollTop = 0 })
  await expect(page.getByTestId(tid.serverIcon(first))).toBeVisible()
  await expect(page.getByTestId(tid.serverIcon(second))).toBeVisible()
  const beforeLongPress = railRequests.length
  await rail.evaluate((element) => { element.scrollTop = element.scrollHeight })
  await firstFolder.scrollIntoViewIfNeeded()
  await firstFolder.evaluate((element) => {
    Reflect.set(window, "__railStationaryClicks", 0)
    element.addEventListener("click", () => {
      Reflect.set(
        window,
        "__railStationaryClicks",
        Number(Reflect.get(window, "__railStationaryClicks")) + 1,
      )
    })
  })
  const endLongPress = await startStationaryTouch(page, firstFolder)
  const stationaryFolderPreview = page.locator('[data-rail-floating-preview="folder"]')
  try {
    await page.waitForTimeout(700)
    await expect(firstFolder).not.toHaveAttribute("data-dragging", "true")
    await expect(stationaryFolderPreview).toHaveCount(0)
    await expect(page.getByRole("menuitem", { name: "Ungroup" })).toHaveCount(0)
    await expect(page.getByRole("menuitem", { name: "Move…" })).toHaveCount(0)
    await expect(page.getByRole("menuitem", { name: "Create group" })).toHaveCount(0)
  } finally { await endLongPress() }
  await expect(stationaryFolderPreview).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "__railStationaryClicks")))
    .toBe(1)
  expect(railRequests).toHaveLength(beforeLongPress)
  await firstFolder.click()
  await page.getByTestId(tid.serverIcon(tail)).scrollIntoViewIfNeeded()
  await expect.poll(async () => (await railGeometry(page, tail)).targetOwnsCenter)
    .toBe(true)
  const expandedTail = await railGeometry(page, tail)
  expect(expandedTail.rootScrollTop).toBe(0)
  expect(expandedTail.target.bottom).toBeLessThanOrEqual(expandedTail.userBar.top + 0.5)
  expect(expandedTail.targetOwnsCenter).toBe(true)
  await page.screenshot({ path: testInfo.outputPath("server-rail-touch-combine-390.png") })

  await expect(firstFolder).toBeFocused()
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.emulateMedia({ colorScheme: "dark" })
  await expect(page.locator("html")).toHaveClass(/dark/)
  await expect(page).toHaveURL(new RegExp(`/c/channels/${first}/[^/]+$`))
  const desktopComposer = composerEditable(page)
  await expect(desktopComposer).toBeVisible()
  await waitForElementMotion(desktopComposer)
  await expect(firstFolder).toBeFocused()
  const darkSource = page.getByTestId(tid.serverIcon(first))
  await darkSource.focus()
  const beforeKeyboard = railRequests.length
  await page.keyboard.press("Space")
  await expect(darkSource).not.toHaveAttribute("data-dragging", "true")
  await expect(darkSource).not.toHaveAttribute("aria-keyshortcuts")
  await page.keyboard.press("Escape")
  expect(railRequests).toHaveLength(beforeKeyboard)
  await page.screenshot({ path: testInfo.outputPath("server-rail-native-1280-dark.png") })
  await page.emulateMedia({ colorScheme: "light" })
  await expect(page.locator("html")).not.toHaveClass(/dark/)
  let releaseCommit!: () => void
  const commitGate = new Promise<void>((resolve) => { releaseCommit = resolve })
  caseResources.own(releaseCommit, async (captured) => { captured() })
  let delayed = false
  await page.route(`**${RAIL_ENDPOINT}`, async (route) => {
    if (route.request().method() === "PATCH" && !delayed) {
      delayed = true
      await commitGate
    }
    await route.continue()
  })
  const pendingResponse = page.waitForResponse((response) =>
    response.request().method() === "PATCH" && new URL(response.url()).pathname === RAIL_ENDPOINT,
  )
  try {
    const beforePending = railRequests.length
    expect(await readFolderIds()).toEqual([firstFolderId, secondFolderId])
    await dragUntilNativeDrop(
      page,
      secondFolder,
      firstFolder,
      () => railRequests.length > beforePending,
      { x: 22, y: 4 },
    )
    await expect.poll(() => railRequests.length).toBe(beforePending + 1)

    const existingFolder = page.locator(`[data-testid^="${tid.serverRailFolder("")}"]`).first()
    await existingFolder.click({ button: "right" })
    await expect(page.getByRole("menuitem", { name: "Move…" })).toHaveCount(0)
    await expect(page.getByRole("menuitem", { name: "Create group" })).toHaveCount(0)
    await expect(page.getByRole("menuitem", { name: "Ungroup" })).toHaveCount(0)
    await firstFolder.dragTo(secondFolder, { targetPosition: { x: 22, y: 4 } })
    await page.waitForTimeout(250)
    expect(railRequests).toHaveLength(beforePending + 1)
  } finally {
    releaseCommit()
  }
  expect((await pendingResponse).status()).toBe(200)
  expect(await readFolderIds()).toEqual([secondFolderId, firstFolderId])
  await page.unroute(`**${RAIL_ENDPOINT}`)
  await page.screenshot({ path: testInfo.outputPath("server-rail-native-1280.png") })
})

test("short server rail keeps Add adjacent and desktop geometry stable", async ({ caseActors }) => {
  const actors = await caseActors(["carol"])
  const { asUser } = actors
  const { seedServer } = actors.seed

  const stamp = Date.now()
  const serverId = await seedServer("carol", `Rail short ${stamp}`)
  const { page } = await asUser("carol")
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`/c/channels/${serverId}`)
  await expect(page.getByTestId(tid.serverIcon(serverId))).toBeVisible({ timeout: 30_000 })

  const mobile = await railGeometry(page, serverId)
  expect(mobile.rootScrollTop).toBe(0)
  expect(mobile.railScrollHeight).toBeLessThanOrEqual(mobile.railClientHeight)
  expect(mobile.add.top - mobile.target.bottom).toBeGreaterThanOrEqual(0)
  expect(mobile.add.top - mobile.target.bottom).toBeLessThanOrEqual(16)
  expect(mobile.targetOwnsCenter).toBe(true)

  await page.setViewportSize({ width: 1280, height: 844 })
  await expect(page).toHaveURL(new RegExp(`/c/channels/${serverId}/[^/]+$`))
  const channelId = new URL(page.url()).pathname.split("/").at(-1)!
  await expect(page.locator(
    `[data-slot="community-conversation-surface"][data-channel-id="${channelId}"]`,
  ).getByTestId(tid.composerInput)).toBeVisible()
  const desktop = await railGeometry(page, serverId)
  expect(desktop.rootScrollTop).toBe(0)
  expect(desktop.target).toEqual(mobile.target)
  expect(desktop.add).toEqual(mobile.add)
  expect(desktop.targetOwnsCenter).toBe(true)

  let railPatchCount = 0
  page.on("request", (request) => {
    if (request.method() === "PATCH" && new URL(request.url()).pathname === RAIL_ENDPOINT) {
      railPatchCount += 1
    }
  })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole("banner").getByRole("button", { name: "Back" }).click()
  await expect.poll(() => new URL(page.url()).pathname).toBe(`/c/channels/${serverId}`)
  const onlyServer = page.getByTestId(tid.serverIcon(serverId))
  await expect(onlyServer).toBeVisible()
  await onlyServer.evaluate((element) => {
    Reflect.set(window, "__railOnlyServerClicks", 0)
    element.addEventListener("click", () => {
      Reflect.set(
        window,
        "__railOnlyServerClicks",
        Number(Reflect.get(window, "__railOnlyServerClicks")) + 1,
      )
    })
  })

  const endLongPress = await startStationaryTouch(page, onlyServer)
  try {
    await page.waitForTimeout(700)
    await expect(page.getByRole("menu")).toBeVisible()
    await expect(onlyServer).not.toHaveAttribute("data-dragging", "true")
    await expect(page.locator("[data-rail-floating-preview]")).toHaveCount(0)
  } finally { await endLongPress() }
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "__railOnlyServerClicks")))
    .toBe(0)
  await expect(page.getByRole("menu")).toBeVisible()
  expect(new URL(page.url()).pathname).toBe(`/c/channels/${serverId}`)
  expect(railPatchCount).toBe(0)
})
