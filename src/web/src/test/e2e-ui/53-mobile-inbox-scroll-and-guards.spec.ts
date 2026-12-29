import { enrollBot, prepareCase } from "./_fixtures/bot-profile-audit"
import { connectMachine } from "./_fixtures/community-machine"
import { expect, test } from "./_fixtures/case-fixture"
import { composerEditable, gotoAfterUserWsAuth, ignoreNextDevToolsPointerCapture, installInputCapability, waitForElementMotion } from "./_fixtures/actions"
import { WEB_URL } from "./_setup/paths"
import { tid } from "./_fixtures/testids"


test.describe("mobile Inbox deck and navigation", () => {
  test.setTimeout(180_000)

  test("preserves Inbox scroll memory across tab switches and reopen, keeps Inbox open across in-card overlays and backdrops, and jumps cleanly from Unreads, Marked, and Todo on desktop and mobile", async ({ caseActors, caseResources }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { memberInfo, seedChannel, seedJoinServer, seedMark, seedMessage, seedServer } = actors.seed
    const { createBot, headersFor, joinBotToServer, jsonRequest, pairMachine } = await prepareCase(actors, caseResources)

    const stamp = Date.now()
    const serverId = await seedServer("alice", `Inbox sweep ${stamp}`)
    const homeId = await seedChannel("alice", serverId, `home-${stamp}`)
    const todoChannelName = `todo-jump-${stamp}`
    const todoChId = await seedChannel("alice", serverId, todoChannelName)
    const markedChId = await seedChannel("alice", serverId, `marked-jump-${stamp}`)
    const mediaChId = await seedChannel("alice", serverId, `media-overlay-${stamp}`)
    const scrollChId = await seedChannel("alice", serverId, `scroll-mem-${stamp}`)
    await seedJoinServer("alice", "bob", serverId)

    const markedMsgId = await seedMessage("alice", markedChId, `Marked jump target ${stamp}`)
    await seedMark("bob", markedChId, markedMsgId)

    // Seed a real bot DecisionCard (Todo) assigned to Bob in todoChId.
    const { credential, machineId } = await pairMachine()
    const machine = connectMachine(credential, caseResources, { machineId, headers: headersFor("alice") })
    await machine.opened
    const botId = await createBot(machineId, `InboxTodoBot-${stamp}`)
    const runnerKey = await enrollBot(credential, botId)
    await joinBotToServer(runnerKey, botId, serverId)
    const { servers } = await jsonRequest<{
      servers: Array<{ id: string; name: string; discriminator: string }>
    }>("alice", "/api/community/servers")
    const serverMeta = servers.find((candidate) => candidate.id === serverId)
    expect(serverMeta).toBeTruthy()
    const bobMember = await memberInfo("alice", serverId, actors.userId("bob"))
    const todoRes = await fetch(`${WEB_URL}/api/community/channels/resolve/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${runnerKey}`,
        "Content-Type": "application/json",
        Origin: WEB_URL,
      },
      body: JSON.stringify({
        channel: `/${serverMeta!.name}#${serverMeta!.discriminator}/${todoChannelName}`,
        content: { text: "" },
        question: {
          mentions: [`@${bobMember.name}#${bobMember.discriminator}`],
          summary: `Inbox Todo jump probe ${stamp}`,
          questions: [{ question: "Confirm Inbox Todo jump?", options: [{ label: "Yes" }, { label: "No" }] }],
        },
        attachments: [],
        seenUpToSeq: 0,
        nonce: `inbox-todo-sweep:${crypto.randomUUID()}`,
      }),
    })
    const todoRaw = await todoRes.text()
    expect(todoRes.status, todoRaw).toBe(200)
    const todoPayload = JSON.parse(todoRaw) as { state: string }
    expect(todoPayload.state).toBe("sent")
    const todoMessages = await jsonRequest<{ messages: Array<{ id: string }> }>(
      "alice",
      `/api/community/channels/${todoChId}/messages`,
    )
    const todoMsgId = todoMessages.messages.at(-1)?.id
    if (!todoMsgId) throw new Error("Expected seeded Todo message id")

    // Alice uploads a real 64x64 PNG image in mediaChId so Bob receives a visible image preview inside Inbox.
    const png64x64 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAeUlEQVR4nO3PwQkAIBDAsNvL7Rzat0P4CEKhA6Sz9vm64YIGtKABLWhACxrQgga0oAEtaEALGtCCBrSgAS1oQAsa0IIGtKABLWhACxrQgga0oAEtaEALGtCCBrSgAS1oQAsa0IIGtKABLWhACxrQgga0oAEtaEALHrvwQDGWF3tzjQAAAABJRU5ErkJggg==",
      "base64",
    )
    const alice = await asUser("alice", { viewport: { width: 1280, height: 800 } })
    await gotoAfterUserWsAuth(alice.page, `/c/channels/${serverId}/${mediaChId}`)
    await alice.page.getByTestId(tid.composerFileInput).setInputFiles({
      name: "inbox-lightbox-test.png",
      mimeType: "image/png",
      buffer: png64x64,
    })
    const aliceEditable = composerEditable(alice.page)
    await aliceEditable.click()
    await alice.page.keyboard.type(`Image overlay probe ${stamp}`)
    const uploadPost = alice.page.waitForResponse((response) => (
      response.request().method() === "POST"
      && response.url().includes(`/api/community/channels/${mediaChId}/messages`)
    ))
    await alice.page.keyboard.press("Enter")
    expect((await uploadPost).status()).toBe(201)

    // Seed scrollChId last so it starts at deck slot 0 with plenty of vertical overflow.
    for (let index = 1; index <= 16; index += 1) {
      await seedMessage(
        "alice",
        scrollChId,
        `Scroll memory message #${index} (${stamp}) — enough text to guarantee vertical overflow inside the Inbox card`,
      )
    }

    const bob = await asUser("bob", { viewport: { width: 1280, height: 800 } })
    await gotoAfterUserWsAuth(bob.page, `/c/channels/${serverId}/${homeId}`)

    const inboxTrigger = bob.page.getByTestId(tid.inboxTrigger)
    const inboxSurface = bob.page.getByTestId(tid.userBarExtension)
    await inboxTrigger.click()
    await expect(inboxSurface).toBeVisible()

    // 1) Todo card appears first in Unreads deck; advance to scrollChId for scroll-memory checks.
    const activeSlot = bob.page.getByTestId(tid.inboxUnreadDeck).locator('[data-deck-slot="0"]')
    const todoCard = activeSlot.getByTestId(tid.inboxTodoCard(todoMsgId))
    await expect(todoCard).toBeVisible()
    await bob.page.getByTestId(tid.inboxDeckNext).click()

    // Scroll memory across tab switches (Unreads -> Marked -> Unreads), close/reopen, and live WS update
    const scrollCard = activeSlot.getByTestId(tid.inboxUnreadCard(scrollChId))
    await expect(scrollCard).toBeVisible()
    const scrollViewport = scrollCard.locator('[data-slot="inbox-card-preview"] [data-slot="scroll-area-viewport"]')
    await expect.poll(() => scrollViewport.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(80)

    const savedTop = await scrollViewport.evaluate((el) => {
      const target = Math.min(el.scrollHeight - el.clientHeight, 160)
      el.scrollTop = target
      el.dispatchEvent(new Event("scroll", { bubbles: false }))
      return el.scrollTop
    })
    expect(savedTop).toBeGreaterThanOrEqual(80)

    await bob.page.getByRole("tab", { name: "Marked" }).click()
    await expect(bob.page.getByTestId(tid.inboxTabScroll("marked"))).toContainText(`Marked jump target ${stamp}`)
    await bob.page.getByRole("tab", { name: "Unreads" }).click()
    await expect(todoCard).toBeVisible()
    await bob.page.getByTestId(tid.inboxDeckNext).click()
    await expect(scrollCard).toBeVisible()
    await expect.poll(() => scrollViewport.evaluate((el) => el.scrollTop)).toBeGreaterThanOrEqual(savedTop - 4)

    // Close and reopen Inbox -> scroll offset is restored on scrollCard
    await inboxTrigger.click()
    await expect(inboxSurface).toHaveCount(0)
    await inboxTrigger.click()
    await expect(todoCard).toBeVisible()
    await bob.page.getByTestId(tid.inboxDeckNext).click()
    await expect(scrollCard).toBeVisible()
    await expect.poll(() => scrollViewport.evaluate((el) => el.scrollTop)).toBeGreaterThanOrEqual(savedTop - 4)

    // Live WS update does not reset scroll position
    const liveAfterRestore = `Live update preserves restored scroll ${stamp}`
    await seedMessage("alice", scrollChId, liveAfterRestore)
    await expect(scrollCard).toContainText(liveAfterRestore)
    const afterLiveTop = await scrollViewport.evaluate((el) => el.scrollTop)
    expect(Math.abs(afterLiveTop - savedTop)).toBeLessThanOrEqual(4)

    // 2) In-card overlays (Emoji picker, Image Lightbox + Escape + backdrop click) must keep Inbox open
    await bob.page.getByTestId(tid.inboxDeckNext).click()
    const mediaCard = activeSlot.getByTestId(tid.inboxUnreadCard(mediaChId))
    await expect(mediaCard).toBeVisible()
    await expect(mediaCard).toContainText(`Image overlay probe ${stamp}`)

    const mediaRow = mediaCard.locator("[data-message-renderer]").first()
    await mediaRow.hover()
    await mediaCard.getByRole("button", { name: "Add reaction" }).first().click()
    await expect(bob.page.locator('[data-slot="popover-content"]:not([data-alook-userbar-popover])')).toBeVisible()
    await bob.page.keyboard.press("Escape")
    await expect(bob.page.locator('[data-slot="popover-content"]:not([data-alook-userbar-popover])')).toHaveCount(0)
    await expect(inboxSurface).toBeVisible()

    // Open Image Lightbox from Inbox -> Escape closes only Lightbox, backdrop click closes only Lightbox
    const imageButton = mediaCard.getByRole("button", { name: "Open inbox-lightbox-test.png" })
    await expect(imageButton).toBeVisible()
    await imageButton.click()
    const lightbox = bob.page.locator('[data-slot="dialog-content"]')
    await expect(lightbox).toBeVisible()
    await expect.poll(() => lightbox.evaluate((el) => el.contains(document.activeElement))).toBe(true)
    await bob.page.keyboard.press("Escape")
    await expect(lightbox).toHaveCount(0)
    await expect(inboxSurface).toBeVisible()

    await imageButton.click()
    await expect(lightbox).toBeVisible()
    const backdrop = bob.page.locator('[data-slot="dialog-overlay"]')
    await backdrop.click({ position: { x: 12, y: 12 }, force: true })
    await expect(lightbox).toHaveCount(0)
    await expect(inboxSurface).toBeVisible()

    // With no child overlay open, Escape from inside desktop Inbox must dismiss Inbox cleanly
    await bob.page.keyboard.press("Escape")
    await expect(inboxSurface).toHaveCount(0)
    await inboxTrigger.click()
    await expect(inboxSurface).toBeVisible()

    // 3) Desktop Todo jump + Marked jump close Inbox and land on their target messages
    await bob.page.getByTestId(tid.inboxDeckDots).locator("button").first().click()
    await expect(todoCard).toBeVisible()
    await bob.page.getByTestId(tid.inboxTodoOpen(todoMsgId)).click()
    await expect(inboxSurface).toHaveCount(0)
    await expect(bob.page).toHaveURL(new RegExp(`/c/channels/${serverId}/${todoChId}(\\?seq=\\d+)?$`))
    await expect(bob.page.getByTestId(tid.message(todoMsgId))).toBeVisible()

    await inboxTrigger.click()
    await expect(inboxSurface).toBeVisible()
    await bob.page.getByRole("tab", { name: "Marked" }).click()
    const markedCard = bob.page.getByTestId(tid.inboxTabScroll("marked")).locator('[data-deck-slot="0"]').getByRole("article")
    await expect(markedCard).toBeVisible()
    await markedCard.locator("header a, header button").first().click()
    await expect(inboxSurface).toHaveCount(0)
    await expect(bob.page).toHaveURL(new RegExp(`/c/channels/${serverId}/${markedChId}(\\?seq=\\d+)?$`))
    await expect(bob.page.getByTestId(tid.message(markedMsgId))).toBeVisible()

    // 4) Mobile viewport Todo jump + Marked jump + Unreads channel jump (Inbox lives on the mobile drawer route /c/channels/:serverId)
    await bob.page.setViewportSize({ width: 390, height: 844 })
    await gotoAfterUserWsAuth(bob.page, `/c/channels/${serverId}`)
    await inboxTrigger.click()
    await expect(inboxSurface).toBeVisible()
    await bob.page.getByRole("tab", { name: "Unreads" }).click()
    await expect(activeSlot.getByTestId(tid.inboxTodoCard(todoMsgId))).toBeVisible()
    await bob.page.getByTestId(tid.inboxTodoOpen(todoMsgId)).click()
    await expect(inboxSurface).toHaveCount(0)
    await expect(bob.page).toHaveURL(new RegExp(`/c/channels/${serverId}/${todoChId}(\\?seq=\\d+)?$`))
    await expect(bob.page.getByTestId(tid.message(todoMsgId))).toBeVisible()

    await gotoAfterUserWsAuth(bob.page, `/c/channels/${serverId}`)
    await inboxTrigger.click()
    await expect(inboxSurface).toBeVisible()
    await bob.page.getByRole("tab", { name: "Marked" }).click()
    const mobileMarkedCard = bob.page.getByTestId(tid.inboxTabScroll("marked")).locator('[data-deck-slot="0"]').getByRole("article")
    await expect(mobileMarkedCard).toBeVisible()
    await mobileMarkedCard.locator("header a, header button").first().click()
    await expect(inboxSurface).toHaveCount(0)
    await expect(bob.page).toHaveURL(new RegExp(`/c/channels/${serverId}/${markedChId}(\\?seq=\\d+)?$`))
    await expect(bob.page.getByTestId(tid.message(markedMsgId))).toBeVisible()

    await gotoAfterUserWsAuth(bob.page, `/c/channels/${serverId}`)
    await inboxTrigger.click()
    await expect(inboxSurface).toBeVisible()
    await bob.page.getByRole("tab", { name: "Unreads" }).click()
    await expect(activeSlot.getByTestId(tid.inboxTodoCard(todoMsgId))).toBeVisible()
    await bob.page.getByTestId(tid.inboxDeckDots).locator("button").nth(1).click()
    const activeUnreadCard = activeSlot.getByTestId(tid.inboxUnreadCard(scrollChId))
    await expect(activeUnreadCard).toBeVisible()
    await bob.page.getByTestId(tid.inboxUnreadChannel(scrollChId)).click()
    await expect(inboxSurface).toHaveCount(0)
    await expect(bob.page).toHaveURL(new RegExp(`/c/channels/${serverId}/${scrollChId}$`))
  })

  test("interrupts an in-flight mobile Inbox deck settle on rapid back-to-back touch swipes without stalling", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { seedChannel, seedJoinServer, seedMessage, seedServer } = actors.seed

    const stamp = Date.now()
    const serverId = await seedServer("alice", `Inbox fast interrupt ${stamp}`)
    const ch1 = await seedChannel("alice", serverId, `fast-1-${stamp}`)
    const ch2 = await seedChannel("alice", serverId, `fast-2-${stamp}`)
    const ch3 = await seedChannel("alice", serverId, `fast-3-${stamp}`)
    const ch4 = await seedChannel("alice", serverId, `fast-4-${stamp}`)
    await seedJoinServer("alice", "bob", serverId)

    await seedMessage("alice", ch1, `Fast card 1 ${stamp}`)
    await seedMessage("alice", ch2, `Fast card 2 ${stamp}`)
    await seedMessage("alice", ch3, `Fast card 3 ${stamp}`)
    await seedMessage("alice", ch4, `Fast card 4 ${stamp}`)

    const bob = await asUser("bob", {
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    })
    await installInputCapability(bob.page, false)
    await gotoAfterUserWsAuth(bob.page, `/c/channels/${serverId}`)
    await ignoreNextDevToolsPointerCapture(bob.page)

    await bob.page.getByTestId(tid.inboxTrigger).tap()
    const extension = bob.page.getByTestId(tid.userBarExtension)
    await expect(extension).toBeVisible()
    await waitForElementMotion(extension)
    const deck = bob.page.getByTestId(tid.inboxUnreadDeck)
    await expect(deck).toBeVisible()
    await expect(bob.page.getByTestId(tid.inboxDeckDots).locator("button")).toHaveCount(4)

    const activeDotIndex = () => bob.page.getByTestId(tid.inboxDeckDots).evaluate((pill) => {
      const buttons = Array.from(pill.querySelectorAll("button"))
      return buttons.findIndex((button) => button.getAttribute("aria-current") === "true")
    })
    const viewport = deck.locator("[data-deck-phase]")
    const input = await bob.context.newCDPSession(bob.page)

    const fireQuickSwipeNext = async () => {
      const preview = deck.locator('[data-deck-slot="0"] [data-slot="inbox-card-preview"]')
      const box = await preview.boundingBox()
      expect(box).not.toBeNull()
      const startX = box!.x + box!.width * 0.82
      const endX = box!.x + box!.width * 0.12
      const y = box!.y + box!.height * 0.5
      // Supply monotonic 60fps CDP timestamps so CI IPC latency never dilutes flick velocity.
      const t0 = Date.now() / 1000
      await input.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        timestamp: t0,
        touchPoints: [{ x: startX, y, id: 1 }],
      })
      for (let step = 1; step <= 4; step += 1) {
        const x = startX + ((endX - startX) * step) / 4
        await input.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          timestamp: t0 + step * 0.016,
          touchPoints: [{ x, y, id: 1 }],
        })
      }
      await input.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        timestamp: t0 + 5 * 0.016,
        touchPoints: [],
      })
    }

    try {
      await expect.poll(activeDotIndex).toBe(0)
      // Swipe #1 enters settling; immediately fire swipe #2 mid-settle without waiting for idle.
      await fireQuickSwipeNext()
      await expect(viewport).toHaveAttribute("data-deck-phase", "settling")
      await fireQuickSwipeNext()

      await expect.poll(activeDotIndex).toBe(2)
      await expect(viewport).toHaveAttribute("data-deck-phase", "idle")
    } finally {
      await input.detach()
    }
  })

  test("guards Inbox @mention click, outside-link non-navigation, mobile touch menu, Marked scroll memory, and non-message swipe-down dismiss", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { memberInfo, seedChannel, seedJoinServer, seedMark, seedMessage, seedServer } = actors.seed

    const stamp = Date.now()
    const serverId = await seedServer("alice", `Inbox mention gaps ${stamp}`)
    const homeId = await seedChannel("alice", serverId, `home-${stamp}`)
    const otherChId = await seedChannel("alice", serverId, `outside-click-${stamp}`)
    const targetChName = `mention-target-${stamp}`
    const targetChId = await seedChannel("alice", serverId, targetChName)
    const markedChId = await seedChannel("alice", serverId, `marked-scroll-${stamp}`)
    await seedJoinServer("alice", "bob", serverId)

    const aliceMember = await memberInfo("alice", serverId, actors.userId("alice"))
    await seedMessage("alice", targetChId, `Ping me back with @mention ${stamp}`)
    const longMarkedBody = Array.from(
      { length: 24 },
      (_, idx) => `Marked scroll line #${idx + 1} (${stamp}) — enough vertical content to overflow the Inbox Marked card viewport.`,
    ).join("\n\n")
    const markedMsgId = await seedMessage("alice", markedChId, longMarkedBody)
    await seedMark("bob", markedChId, markedMsgId)

    // 1) Desktop Inbox: @mention autocomplete Escape + click insertion must keep Inbox open
    const bob = await asUser("bob", { viewport: { width: 1280, height: 800 } })
    await gotoAfterUserWsAuth(bob.page, `/c/channels/${serverId}/${homeId}`)

    const inboxTrigger = bob.page.getByTestId(tid.inboxTrigger)
    const inboxSurface = bob.page.getByTestId(tid.userBarExtension)
    await inboxTrigger.click()
    await expect(inboxSurface).toBeVisible()

    const activeSlot = bob.page.getByTestId(tid.inboxUnreadDeck).locator('[data-deck-slot="0"]')
    await expect(activeSlot).toBeVisible()
    if (await activeSlot.getByTestId(tid.inboxUnreadCard(targetChId)).count() === 0) {
      await bob.page.getByTestId(tid.inboxDeckNext).click()
    }
    const replyCard = activeSlot.getByTestId(tid.inboxUnreadCard(targetChId))
    await expect(replyCard).toBeVisible()

    const replyComposer = replyCard.getByTestId(tid.inboxReplyInput(targetChId))
    const replyEditable = replyComposer.locator("[contenteditable='true']")
    await replyEditable.click()
    await expect(replyEditable).toBeFocused()

    // Typing @ opens portaled mention popup; Escape closes ONLY the popup and keeps Inbox open
    await bob.page.keyboard.type("@")
    const mentionPopup = bob.page.getByTestId(tid.mentionPopup)
    await expect(mentionPopup).toBeVisible()
    await bob.page.keyboard.press("Escape")
    await expect(mentionPopup).toHaveCount(0)
    await expect(inboxSurface).toBeVisible()

    // Re-open @mention popup and CLICK a suggestion item -> inserts mention AND keeps Inbox open
    await bob.page.keyboard.press("Backspace")
    await bob.page.keyboard.type(`@${aliceMember.name.slice(0, 6)}`)
    await expect(mentionPopup).toBeVisible()
    const aliceOption = mentionPopup.getByRole("option", { name: new RegExp(aliceMember.name) }).first()
    await expect(aliceOption).toBeVisible()
    await aliceOption.click()
    await expect(mentionPopup).toHaveCount(0)
    await expect(inboxSurface).toBeVisible()
    await expect(replyEditable).toContainText(`@${aliceMember.name}`)

    // Sending the composed reply with @mention succeeds cleanly
    const replyPost = bob.page.waitForResponse((response) => (
      response.request().method() === "POST"
      && response.url().includes(`/api/community/channels/${targetChId}/messages`)
    ))
    await replyCard.getByTestId(tid.inboxReplySend(targetChId)).click()
    expect((await replyPost).status()).toBe(201)

    // Clicking an outside sidebar channel link (including a >450ms slow press) dismisses Inbox WITHOUT navigating
    const desktopOtherChannel = bob.page.getByTestId(tid.channelRow(otherChId))
    await expect(desktopOtherChannel).toBeVisible()
    const otherBox = await desktopOtherChannel.boundingBox()
    expect(otherBox).not.toBeNull()
    await bob.page.mouse.move(otherBox!.x + otherBox!.width / 2, otherBox!.y + otherBox!.height / 2)
    await bob.page.mouse.down()
    await bob.page.waitForTimeout(500)
    await bob.page.mouse.up()
    await expect(inboxSurface).toHaveCount(0)
    await expect(bob.page).toHaveURL(new RegExp(`/c/channels/${serverId}/${homeId}$`))

    // 2) Mobile Inbox: touch menu, Marked scroll memory, outside-link non-navigation, non-message swipe-down dismiss, and swipe-up mark-read
    await seedMessage("alice", targetChId, `Mobile touch menu probe ${stamp}`)
    for (let i = 1; i <= 12; i += 1) {
      await seedMessage(
        "alice",
        targetChId,
        `Mobile swipe-up scroll isolation filler #${i} (${stamp}) — enough text to guarantee vertical overflow in card preview`,
      )
    }
    const mobileBob = await asUser("bob", {
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    })
    await installInputCapability(mobileBob.page, false)
    await gotoAfterUserWsAuth(mobileBob.page, `/c/channels/${serverId}`)
    await ignoreNextDevToolsPointerCapture(mobileBob.page)

    const mobileTrigger = mobileBob.page.getByTestId(tid.inboxTrigger)
    const mobileSurface = mobileBob.page.getByTestId(tid.userBarExtension)
    await mobileTrigger.tap()
    await expect(mobileSurface).toBeVisible()
    await waitForElementMotion(mobileSurface)

    const mobileActiveSlot = mobileBob.page.getByTestId(tid.inboxUnreadDeck).locator('[data-deck-slot="0"]')
    await expect(mobileActiveSlot).toBeVisible()
    if (await mobileActiveSlot.getByTestId(tid.inboxUnreadCard(targetChId)).count() === 0) {
      await mobileBob.page.getByTestId(tid.inboxDeckNext).click()
    }
    const mobileUnreadCard = mobileActiveSlot.getByTestId(tid.inboxUnreadCard(targetChId))
    await expect(mobileUnreadCard).toBeVisible()

    // Tap message body inside mobile Inbox card -> touch menu opens; tapping Reply keeps Inbox open
    const probeText = mobileUnreadCard.getByText(`Mobile touch menu probe ${stamp}`)
    await expect(probeText).toBeVisible()
    await probeText.tap()

    const touchMenu = mobileBob.page.locator("[data-message-touch-menu][data-open]")
    await expect(touchMenu).toBeVisible()
    await expect(mobileSurface).toBeVisible()
    const touchReplyAction = touchMenu.getByRole("menuitem", { name: "Reply", exact: true })
    await expect(touchReplyAction).toBeVisible()
    await touchReplyAction.click()
    await expect(touchMenu).toHaveCount(0)
    await expect(mobileSurface).toBeVisible()
    await expect(mobileUnreadCard.locator("[data-slot='composer-reply-preview']")).toBeVisible()

    // Switch to Marked tab -> scroll Marked card -> switch tabs & reopen Inbox -> Marked scrollTop restored
    await mobileBob.page.getByRole("tab", { name: "Marked" }).click()
    const markedViewport = mobileBob.page
      .getByTestId(tid.inboxTabScroll("marked"))
      .locator('[data-deck-slot="0"] [data-slot="inbox-card-preview"] [data-slot="scroll-area-viewport"]')
    await expect(markedViewport).toBeVisible()
    await expect.poll(() => markedViewport.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(80)
    const savedMarkedTop = await markedViewport.evaluate((el) => {
      const target = Math.min(el.scrollHeight - el.clientHeight, 160)
      el.scrollTop = target
      el.dispatchEvent(new Event("scroll", { bubbles: false }))
      return el.scrollTop
    })
    expect(savedMarkedTop).toBeGreaterThanOrEqual(80)

    await mobileBob.page.getByRole("tab", { name: "Unreads" }).click()
    await expect(mobileUnreadCard).toBeVisible()
    await mobileBob.page.getByRole("tab", { name: "Marked" }).click()
    await expect(markedViewport).toBeVisible()
    await expect.poll(() => markedViewport.evaluate((el) => el.scrollTop)).toBeGreaterThanOrEqual(savedMarkedTop - 4)

    await mobileTrigger.tap()
    await expect(mobileSurface).toHaveCount(0)
    await mobileTrigger.tap()
    await expect(mobileSurface).toBeVisible()
    await waitForElementMotion(mobileSurface)
    // Reopening Inbox always defaults back to Unreads (never remembering Marked), while preserving Marked scroll memory.
    await expect(mobileBob.page.getByRole("tab", { name: "Unreads" })).toHaveAttribute("aria-selected", "true")
    await expect(mobileUnreadCard).toBeVisible()
    await mobileBob.page.getByRole("tab", { name: "Marked" }).click()
    await expect(markedViewport).toBeVisible()
    await expect.poll(() => markedViewport.evaluate((el) => el.scrollTop)).toBeGreaterThanOrEqual(savedMarkedTop - 4)

    // Switch back to Unreads for outside-link tap and swipe-down checks
    await mobileBob.page.getByRole("tab", { name: "Unreads" }).click()
    await expect(
      mobileBob.page.getByTestId(tid.inboxTabScroll("unreads")).getByTestId(tid.inboxUnreadDeck),
    ).toBeVisible()

    // Tapping a visible uncovered channel row behind mobile Inbox dismisses Inbox WITHOUT navigating into that channel
    let mobileOutsidePoint: { x: number; y: number } | null = null
    for (const candidateId of [targetChId, markedChId, homeId, otherChId]) {
      const row = mobileBob.page.getByTestId(tid.channelRow(candidateId))
      if (!(await row.isVisible())) continue
      const box = await row.boundingBox()
      if (!box) continue
      const x = box.x + box.width / 2
      const y = box.y + box.height / 2
      const isUncovered = await row.evaluate((el, pt) => {
        const hit = document.elementFromPoint(pt.x, pt.y)
        return Boolean(hit && (el === hit || el.contains(hit)))
      }, { x, y })
      if (isUncovered) {
        mobileOutsidePoint = { x, y }
        break
      }
    }
    expect(mobileOutsidePoint).not.toBeNull()
    await mobileBob.page.touchscreen.tap(mobileOutsidePoint!.x, mobileOutsidePoint!.y)
    await expect(mobileSurface).toHaveCount(0)
    await expect(mobileBob.page).toHaveURL(new RegExp(`/c/channels/${serverId}$`))

    // Swiping down from non-message Inbox chrome (card header link, Unreads tab, dots pill) dismisses Inbox
    const cdp = await mobileBob.context.newCDPSession(mobileBob.page)
    const swipeVerticalFrom = async (
      locator: ReturnType<typeof mobileBob.page.locator>,
      deltaY: number,
      { release = true }: { release?: boolean } = {},
    ) => {
      await expect(locator).toBeVisible()
      const box = await locator.boundingBox()
      expect(box).not.toBeNull()
      const x = box!.x + box!.width / 2
      const startY = box!.y + box!.height / 2
      const endY = startY + deltaY
      // Pass monotonic 60fps CDP timestamps so Base UI's FAST_SWIPE_VELOCITY (0.5 px/ms)
      // stays deterministic even when parallel E2E stacks stall IPC between touchMove calls.
      const baseSeconds = Date.now() / 1000
      const stepSeconds = 0.016
      const steps = 6
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        timestamp: baseSeconds,
        touchPoints: [{ x, y: startY, id: 1 }],
      })
      for (let step = 1; step <= steps; step += 1) {
        const y = startY + ((endY - startY) * step) / steps
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          timestamp: baseSeconds + step * stepSeconds,
          touchPoints: [{ x, y, id: 1 }],
        })
      }
      if (release) {
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchEnd",
          timestamp: baseSeconds + (steps + 1) * stepSeconds,
          touchPoints: [],
        })
      }
    }

    try {
      // A) Swipe down starting on the card header channel sticker dismisses Inbox without navigating
      await mobileTrigger.tap()
      await expect(mobileSurface).toBeVisible()
      await waitForElementMotion(mobileSurface)
      await swipeVerticalFrom(mobileActiveSlot.locator('[data-slot="inbox-card-header"] :is(a, button)').first(), 260)
      await expect(mobileSurface).toHaveCount(0)
      await expect(mobileBob.page).toHaveURL(new RegExp(`/c/channels/${serverId}$`))

      // B) Swipe down starting on the bottom floating Inbox tab trigger dismisses Inbox
      await mobileTrigger.tap()
      await expect(mobileSurface).toBeVisible()
      await waitForElementMotion(mobileSurface)
      await swipeVerticalFrom(mobileSurface.locator('[data-slot="inbox-header"] [role="tab"]').first(), 260)
      await expect(mobileSurface).toHaveCount(0)

      // C) Swipe down starting on the deck dots pill dismisses Inbox
      await mobileTrigger.tap()
      await expect(mobileSurface).toBeVisible()
      await waitForElementMotion(mobileSurface)
      await swipeVerticalFrom(mobileBob.page.getByTestId(tid.inboxDeckDots), 260)
      await expect(mobileSurface).toHaveCount(0)

      // D) Message-area vertical touch drags scroll messages cleanly with 0 card translate and 0 mark-read
      await mobileTrigger.tap()
      await expect(mobileSurface).toBeVisible()
      await waitForElementMotion(mobileSurface)
      if (await mobileActiveSlot.getByTestId(tid.inboxUnreadCard(targetChId)).count() === 0) {
        await mobileBob.page.getByTestId(tid.inboxDeckNext).click()
      }
      const swipeReadCard = mobileActiveSlot.getByTestId(tid.inboxUnreadCard(targetChId))
      await expect(swipeReadCard).toBeVisible()
      const deckViewport = mobileBob.page.getByTestId(tid.inboxUnreadDeck).locator("[data-deck-phase]")
      const cardScroller = swipeReadCard.locator('[data-slot="inbox-card-preview"] [data-slot="scroll-area-viewport"]')
      await expect.poll(() => cardScroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(80)

      await swipeVerticalFrom(swipeReadCard.locator('[data-slot="inbox-card-preview"]'), -140, { release: false })
      await expect(deckViewport).toHaveAttribute("data-deck-phase", "idle")
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
      await expect.poll(() => cardScroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(20)
      await expect(swipeReadCard).toBeVisible()

      await swipeVerticalFrom(swipeReadCard.locator('[data-slot="inbox-card-preview"]'), 120)
      await expect(mobileSurface).toBeVisible()
      await expect(swipeReadCard).toBeVisible()

      // E) Casual -52px header swipe-up cancels cleanly; -112px arms and cancels safely on touchCancel
      const cardHeader = swipeReadCard.locator('[data-slot="inbox-card-header"]')
      await swipeVerticalFrom(cardHeader, -52)
      await expect(deckViewport).toHaveAttribute("data-deck-phase", "idle")
      await expect(swipeReadCard).toBeVisible()

      await swipeVerticalFrom(cardHeader, -112, { release: false })
      await expect(deckViewport).toHaveAttribute("data-deck-phase", "dragging-up")
      await expect(deckViewport).toHaveAttribute("data-deck-up-armed", "true")
      await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] })
      await expect(deckViewport).toHaveAttribute("data-deck-phase", "idle")
      await expect(swipeReadCard).toBeVisible()

      // F) Scrolling message preview to bottom and swiping up -112px hands off into dragging-up and marks read
      await cardScroller.evaluate((el) => {
        el.scrollTop = el.scrollHeight
      })
      await expect.poll(() => cardScroller.evaluate(
        (el) => el.scrollTop + el.clientHeight >= el.scrollHeight - 1.5,
      )).toBe(true)

      const markReadPut = mobileBob.page.waitForResponse((response) => (
        response.request().method() === "PUT"
        && response.url().includes(`/api/community/channels/${targetChId}/read`)
      ))
      await swipeVerticalFrom(swipeReadCard.locator('[data-slot="inbox-card-preview"]'), -112, { release: false })
      await expect(deckViewport).toHaveAttribute("data-deck-phase", "dragging-up")
      await expect(deckViewport).toHaveAttribute("data-deck-up-armed", "true")
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
      expect((await markReadPut).status()).toBe(200)
      await expect(mobileActiveSlot.getByTestId(tid.inboxUnreadCard(targetChId))).toHaveCount(0)
      await expect(mobileBob.page).toHaveURL(new RegExp(`/c/channels/${serverId}$`))
    } finally {
      await cdp.detach()
    }
  })
})
