import type { Locator, Page, TestInfo } from "@playwright/test"
import { type CaseActors, expect, test } from "./_fixtures/case-fixture"
import { composerEditable, gotoAfterUserWsAuth, ignoreNextDevToolsPointerCapture, installInputCapability } from "./_fixtures/actions"
import { type CapturedCommunityFrame, communityFrameEvents, proxyCommunityWebSockets } from "./_fixtures/community-ws-proxy"
import { tid } from "./_fixtures/testids"

import { clickAuthoritativeOwnerChannelRow, expectCanonicalTail, expectOrdinaryReentry, expectReadingRootDetached, expectReadingRootRecreated, expectReadingRootRetained, expectReturnReadsAndGets, latestSeq, readingRoot, settledReadState, settledReadingPosition, trackSurfaceGets } from "./39-mobile-message-interactions.helpers"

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
    const memesTrigger = page.getByTestId(tid.composerMemesTrigger)
    const send = page.getByTestId(tid.composerSend)
    await expect(editable).toBeVisible({ timeout: 20_000 })
    await expect(editable).toHaveAttribute("enterkeyhint", "send")
    await expect(memesTrigger).toBeVisible()
    await expect(memesTrigger).toBeEnabled()
    await expect(send).toBeVisible()
    await expect(send).toBeDisabled()
    await expect(page.locator('[data-slot="community-composer-base"]').getByRole("button", { name: "Emoji picker" })).toHaveCount(0)

    await editable.evaluate((element) => {
      ;(element as HTMLElement).dataset.e2eEditorIdentity = "stable"
    })
    await page.setViewportSize({ width: 1280, height: 844 })
    await expect(editable).toHaveAttribute("data-e2e-editor-identity", "stable")
    await expect(editable).toHaveAttribute("enterkeyhint", "send")
    await expect(memesTrigger).toBeVisible()
    await expect(send).toBeVisible()
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(editable).toHaveAttribute("data-e2e-editor-identity", "stable")
    await expect(editable).toHaveAttribute("enterkeyhint", "send")
    await expect(memesTrigger).toBeVisible()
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
    const memesTrigger = root.getByTestId(tid.composerMemesTrigger)
    const send = root.getByTestId(tid.composerSend)
    await expect(editable).toBeVisible({ timeout: 20_000 })
    await expect(editable).toHaveAttribute("enterkeyhint", "enter")
    await expect(memesTrigger).toBeVisible()
    await expect(memesTrigger).toBeEnabled()
    await expect(send).toBeVisible()
    await expect(send).toBeDisabled()
    await expect(send).toHaveCSS("width", "44px")
    await expect(send).toHaveCSS("height", "44px")
    await expect.poll(() => send.evaluate((button) => {
      const size = button.getBoundingClientRect()
      return Number.parseFloat(getComputedStyle(button).borderRadius) >= size.width / 2
    })).toBe(true)
    const composer = root.locator('[data-slot="community-composer-base"]')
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
      await expect(memesTrigger).toBeVisible()
      await expect(send).toBeVisible()
      await page.setViewportSize({ width: 390, height: 844 })
      await expect(editable).toHaveAttribute("data-e2e-editor-identity", "stable")
      await expect(editable).toHaveAttribute("enterkeyhint", "enter")
      await expect(memesTrigger).toBeVisible()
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
    await expect(memesTrigger).toBeVisible()
    await expect(send).toBeEnabled()
    await root.getByRole("button", { name: "Remove file" }).click()
    await expect(send).toBeDisabled()
    await expect(memesTrigger).toBeVisible()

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
    await expect(memesTrigger).toBeVisible()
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
