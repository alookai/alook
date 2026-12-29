import type { Route } from "@playwright/test"
import { expect, test } from "./_fixtures/case-fixture"
import { composerEditable, expectMessageVisible, gotoAfterUserWsAuth, ignoreNextDevToolsPointerCapture, installInputCapability } from "./_fixtures/actions"
import { communityFrameEvents, proxyCommunityWebSockets } from "./_fixtures/community-ws-proxy"
import { tid } from "./_fixtures/testids"

import { clickAuthoritativeOwnerChannelRow, dispatchCancelledAvatarPress, dispatchLongPress, dispatchSwipe, dispatchSwipePathAndClick, expectCanonicalTail, expectOrdinaryReentry, expectReadingRootDetached, expectReadingRootRecreated, expectReturnReadsAndGets, expectSelectionScroller, expectStableScroller, expectTouchActionMenu, frameHasMessage, latestSeq, readingRoot, settledReadState, settledReadingPosition, settledScrollerGeometry, trackSurfaceGets, typeReplyAfterAuthorMention, waitForCurrentCommunityAuth } from "./39-mobile-message-interactions.helpers"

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
  const wideTableBody = [
    "| Service | Primary Endpoint | Region Cluster | Health Status | Deployment Version |",
    "| --- | --- | --- | --- | --- |",
    "| gateway-edge | https://gateway-edge.internal.alook.example/v2/health | us-west-2-primary | healthy | v2026.12.08-rc1 |",
  ].join("\n")
  const wideCodeBody = [
    "```ts",
    "export const horizontallyScrollablePayload = 'alpha_beta_gamma_delta_epsilon_zeta_eta_theta_iota_kappa_lambda_mu_nu_xi_omicron'",
    "```",
  ].join("\n")
  const tableMessageId = await seedMessage("bob", channelId, wideTableBody)
  const codeMessageId = await seedMessage("bob", channelId, wideCodeBody)
  const body = "Check this draft."
  const messageId = await seedMessage("bob", channelId, body)
  const { context, page } = await actors.asUser("alice", { hasTouch: true, viewport: { width: 390, height: 844 } })
  await installInputCapability(page, false)
  await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)

  const row = page.getByTestId(tid.message(messageId)).locator("[data-page-swipe-reply-row]")
  const tableRow = page.getByTestId(tid.message(tableMessageId)).locator("[data-page-swipe-reply-row]")
  const codeRow = page.getByTestId(tid.message(codeMessageId)).locator("[data-page-swipe-reply-row]")
  const list = page.getByTestId(tid.messageScroller).locator("[data-message-list-content]")
  await expect(list).toHaveAttribute("data-read-position-ready", "true")
  await expect(row.locator('[data-message-renderer="current"]')).toBeVisible()
  await expect(row.getByText(body)).toBeInViewport()
  await expect(row).toHaveCSS("transform", "none")

  const reply = page.locator('[data-slot="composer-reply-preview"]')
  const touchMenu = page.locator('[data-message-touch-menu][data-open]')
  const input = await context.newCDPSession(page)

  const verifyHorizontalBlockYieldsSwipeReply = async (
    targetRow: ReturnType<typeof page.locator>,
    scroller: ReturnType<typeof page.locator>,
  ) => {
    await scroller.scrollIntoViewIfNeeded()
    await expect(scroller).toBeVisible()
    await expect.poll(() => scroller.evaluate(el => el.scrollWidth - el.clientWidth)).toBeGreaterThan(40)
    const box = await scroller.boundingBox()
    if (!box) throw new Error("Horizontal scroller has no layout box")
    const drag = async () => {
      const startX = box.x + box.width * 0.78
      const startY = box.y + box.height / 2
      await input.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: startX, y: startY, id: 9 }] })
      for (let step = 1; step <= 8; step += 1) {
        await input.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x: startX - step * 16, y: startY, id: 9 }],
        })
      }
      await input.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
    }
    const rowProbe = await targetRow.evaluateHandle((el) => {
      const state = { sawTransform: false, sawCapture: false }
      const observer = new MutationObserver(() => {
        if ((el as HTMLElement).style.transform) state.sawTransform = true
      })
      observer.observe(el, { attributes: true, attributeFilter: ["style"] })
      const onCapture = (event: Event) => {
        if (event.target === el) state.sawCapture = true
      }
      el.addEventListener("gotpointercapture", onCapture)
      return {
        state,
        dispose: () => {
          observer.disconnect()
          el.removeEventListener("gotpointercapture", onCapture)
        },
      }
    })
    try {
      await drag()
      await expect.poll(() => scroller.evaluate(el => el.scrollLeft)).toBeGreaterThan(20)
      await expect(targetRow).toHaveCSS("transform", "none")
      await expect(reply).toHaveCount(0)
      await expect(touchMenu).toHaveCount(0)

      // Dragging further at the right scroll boundary must still yield swipe-to-reply and avoid opening the touch menu.
      await scroller.evaluate(el => { el.scrollLeft = el.scrollWidth })
      await drag()
      await expect(targetRow).toHaveCSS("transform", "none")
      await expect(reply).toHaveCount(0)
      await expect(touchMenu).toHaveCount(0)

      const probeResult = await rowProbe.evaluate(probe => probe.state)
      expect(probeResult).toEqual({ sawTransform: false, sawCapture: false })
    } finally {
      await rowProbe.evaluate(probe => probe.dispose())
      await rowProbe.dispose()
    }
  }

  try {
    await verifyHorizontalBlockYieldsSwipeReply(
      tableRow,
      tableRow.locator('[data-streamdown="table-wrapper"] [data-slot="scroll-area-viewport"]'),
    )
    await verifyHorizontalBlockYieldsSwipeReply(
      codeRow,
      codeRow.locator('[data-streamdown="code-block-body"]'),
    )

    await row.scrollIntoViewIfNeeded()
    await expect(row.getByText(body)).toBeInViewport()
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
      await captures.dispose()
    }
  } finally {
    await input.detach()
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
  const shareMessages = await expectTouchActionMenu(
    alice.page,
    finalChannelMessage,
    "Select messages",
  )
  await shareMessages.click({ timeout: 3_000 })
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
