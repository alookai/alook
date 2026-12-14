import { enrollBot, prepareCase } from "./_fixtures/bot-profile-audit"
import { connectMachine } from "./_fixtures/community-machine"
import { expect, test } from "./_fixtures/case-fixture"
import { GEOMETRY_EPSILON, composerEditable, gotoAfterUserWsAuth, ignoreNextDevToolsPointerCapture, installInputCapability, waitForElementMotion } from "./_fixtures/actions"
import { installMobileKeyboard } from "./_fixtures/mobile-keyboard"
import { WEB_URL } from "./_setup/paths"
import { tid } from "./_fixtures/testids"

import { FLOATING_INBOX_GAP_PX } from "./53-mobile-inbox-surface.helpers"

test.describe("mobile Inbox deck and navigation", () => {
  test.setTimeout(180_000)

  test("keeps mobile Inbox flush above legacy inset keyboard without double-deducting UserBar height", async ({ caseActors }, testInfo) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { seedChannel, seedJoinServer, seedMessage, seedServer } = actors.seed

    const stamp = Date.now()
    const serverId = await seedServer("alice", `Mobile legacy inset ${stamp}`)
    const unreadId = await seedChannel("alice", serverId, `legacy-unread-${stamp}`)
    await seedJoinServer("alice", "bob", serverId)
    await seedMessage("alice", unreadId, `Legacy inset target ${stamp}`)

    const bob = await asUser("bob")
    await installInputCapability(bob.page, false)
    const keyboard = await installMobileKeyboard(bob.page, {
      mode: "inset",
      width: 390,
      closedHeight: 844,
      insetHeight: 300,
      steps: 4,
      initialDelayMs: 16,
    })

    try {
      await gotoAfterUserWsAuth(bob.page, `/c/channels/${serverId}`)
      await ignoreNextDevToolsPointerCapture(bob.page)
      await bob.page.evaluate(() => {
        document.documentElement.style.setProperty("--app-safe-area-top", "59px")
        document.documentElement.style.setProperty("--app-safe-area-bottom", "34px")
        window.dispatchEvent(new Event("resize"))
      })

      await bob.page.getByTestId(tid.inboxTrigger).click()
      const card = bob.page.getByTestId(tid.userBarExtension)
      await expect(card).toBeVisible()
      await waitForElementMotion(card)

      const replyInput = bob.page.getByTestId(tid.inboxReplyInput(unreadId)).locator('[contenteditable="true"]')
      await expect(replyInput).toBeVisible()
      await replyInput.click()
      await keyboard.waitForState("open")

      await expect.poll(async () => {
        return card.evaluate((el, ids) => {
          const scroll = document.querySelector<HTMLElement>(`[data-testid="${ids.scroll}"]`)!.getBoundingClientRect()
          const input = document.querySelector<HTMLElement>(`[data-testid="${ids.input}"]`)!
          const composer = input.closest<HTMLElement>('[data-slot="inbox-reply-composer"]')!.getBoundingClientRect()
          const send = document.querySelector<HTMLElement>(`[data-testid="${ids.send}"]`)!.getBoundingClientRect()
          const userBar = document.querySelector<HTMLElement>(`[data-testid="${ids.userBar}"]`)!.getBoundingClientRect()
          const c = el.getBoundingClientRect()
          return Math.abs(c.bottom - (544 - 8)) <= 1
            && c.top >= 59 - 1
            && Math.abs(userBar.bottom - 810) <= 1
            && composer.top >= scroll.top - 1
            && composer.bottom <= scroll.bottom + 1
            && send.top >= scroll.top - 1
            && send.bottom <= scroll.bottom + 1
        }, {
          scroll: tid.inboxTabScroll("unreads"),
          input: tid.inboxReplyInput(unreadId),
          send: tid.inboxReplySend(unreadId),
          userBar: tid.userBar,
        })
      }).toBe(true)

      await testInfo.attach("inbox-mobile-legacy-inset-390x844", {
        body: await bob.page.screenshot(),
        contentType: "image/png",
      })

      const replyPost = bob.page.waitForResponse((response) => (
        response.request().method() === "POST"
        && response.url().includes(`/api/community/channels/${unreadId}/messages`)
      ))
      await replyInput.fill(`Legacy inset reply ${stamp}`)
      await bob.page.getByTestId(tid.inboxReplySend(unreadId)).click()
      expect((await replyPost).status()).toBe(201)
      await expect(bob.page.getByTestId(tid.inboxUnreadCard(unreadId))).toHaveCount(0)
    } finally {
      await keyboard.dispose()
    }
  })

  test("measures native iPhone UA 52px UserBar geometry across legacy inset and native resize open/close", async ({ caseActors }, testInfo) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { seedChannel, seedJoinServer, seedMessage, seedServer } = actors.seed

    const stamp = Date.now()
    const serverId = await seedServer("alice", `Native52px ${stamp}`)
    const unreadId = await seedChannel("alice", serverId, `native52-unread-${stamp}`)
    await seedJoinServer("alice", "bob", serverId)
    await seedMessage("alice", unreadId, `Native 52px target ${stamp}`)

    const bob = await asUser("bob")
    await installInputCapability(bob.page, false)
    await bob.page.addInitScript(() => {
      Object.defineProperty(navigator, "userAgent", {
        configurable: true,
        value: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
      })
    })
    const keyboard = await installMobileKeyboard(bob.page, {
      mode: "inset",
      width: 390,
      closedHeight: 844,
      insetHeight: 300,
      steps: 4,
      initialDelayMs: 16,
    })

    const readGeometry = () => bob.page.getByTestId(tid.userBarExtension).evaluate((el, ids) => {
      const box = (node: Element | null) => {
        if (!node) return null
        const r = node.getBoundingClientRect()
        return {
          top: Math.round(r.top * 10) / 10,
          bottom: Math.round(r.bottom * 10) / 10,
          height: Math.round(r.height * 10) / 10,
        }
      }
      const scroll = document.querySelector<HTMLElement>(`[data-testid="${ids.scroll}"]`)
      const unreadCard = document.querySelector<HTMLElement>(`[data-testid="${ids.unreadCard}"]`)
      const input = document.querySelector<HTMLElement>(`[data-testid="${ids.input}"]`)
      const composer = input?.closest<HTMLElement>('[data-slot="inbox-reply-composer"]') ?? null
      const send = document.querySelector<HTMLElement>(`[data-testid="${ids.send}"]`)
      const userBar = document.querySelector<HTMLElement>(`[data-testid="${ids.userBar}"]`)
      const inboxBar = userBar?.querySelector<HTMLElement>('[data-slot="community-inbox-bar"]') ?? null
      const userBarBase = userBar?.querySelector<HTMLElement>('[data-slot="community-user-bar-base"]') ?? null
      const bounds = document.querySelector<HTMLElement>('[data-slot="app-safe-bounds"]')
      return {
        userBarPaddingBottom: userBar?.style.paddingBottom ?? "",
        keyboardExpanded: el.getAttribute("data-inbox-keyboard-expanded"),
        userBar: box(userBar),
        inboxBar: box(inboxBar),
        userBarBase: box(userBarBase),
        dockTop: inboxBar ? Math.round(inboxBar.getBoundingClientRect().top * 10) / 10 : (box(userBarBase)?.top ?? null),
        bounds: box(bounds),
        card: box(el),
        unreadCard: box(unreadCard),
        scroll: box(scroll),
        composer: box(composer),
        send: box(send),
      }
    }, {
      scroll: tid.inboxTabScroll("unreads"),
      unreadCard: tid.inboxUnreadCard(unreadId),
      input: tid.inboxReplyInput(unreadId),
      send: tid.inboxReplySend(unreadId),
      userBar: tid.userBar,
    })

    try {
      await gotoAfterUserWsAuth(bob.page, `/c/channels/${serverId}`)
      await ignoreNextDevToolsPointerCapture(bob.page)
      await bob.page.evaluate(() => {
        document.documentElement.style.setProperty("--app-safe-area-top", "59px")
        document.documentElement.style.setProperty("--app-safe-area-bottom", "34px")
        window.dispatchEvent(new Event("resize"))
      })

      await bob.page.getByTestId(tid.inboxTrigger).click()
      const card = bob.page.getByTestId(tid.userBarExtension)
      await expect(card).toBeVisible()
      await waitForElementMotion(card)

      const replyInput = bob.page.getByTestId(tid.inboxReplyInput(unreadId)).locator('[contenteditable="true"]')
      await expect(replyInput).toBeVisible()

      const legacyBefore = await readGeometry()
      expect(legacyBefore.userBarPaddingBottom).toBe("0.25rem")
      expect(Math.abs(legacyBefore.userBarBase!.bottom + 4 - legacyBefore.userBar!.bottom)).toBeLessThanOrEqual(GEOMETRY_EPSILON)
      expect(Math.abs(legacyBefore.userBar!.bottom - 810)).toBeLessThanOrEqual(GEOMETRY_EPSILON)
      expect(Math.abs(legacyBefore.inboxBar!.bottom - legacyBefore.userBarBase!.top)).toBeLessThanOrEqual(GEOMETRY_EPSILON)
      expect(Math.abs(legacyBefore.card!.bottom - (legacyBefore.dockTop! - FLOATING_INBOX_GAP_PX))).toBeLessThanOrEqual(GEOMETRY_EPSILON)
      expect(Math.abs(legacyBefore.userBar!.bottom - legacyBefore.dockTop! - 88)).toBeLessThanOrEqual(GEOMETRY_EPSILON)

      // 1) Legacy inset bridge open -> floats cleanly 8px above 544px keyboard without overlap
      await replyInput.click()
      await keyboard.waitForState("open")
      await expect.poll(async () => {
        const g = await readGeometry()
        return Math.abs(g.card!.bottom - (544 - FLOATING_INBOX_GAP_PX)) <= GEOMETRY_EPSILON
          && g.card!.top >= 59 - GEOMETRY_EPSILON
          && Math.abs(g.userBar!.bottom - 810) <= GEOMETRY_EPSILON
          && g.composer!.top >= g.scroll!.top - GEOMETRY_EPSILON
          && g.composer!.bottom <= g.scroll!.bottom + GEOMETRY_EPSILON
          && g.send!.top >= g.scroll!.top - GEOMETRY_EPSILON
          && g.send!.bottom <= g.scroll!.bottom + GEOMETRY_EPSILON
      }).toBe(true)
      const legacyOpen = await readGeometry()
      // Typing / keyboard open pushes the unread card flush to the top safe area instead of squishing it under 72px+ dead headroom.
      expect(legacyOpen.keyboardExpanded).toBe("true")
      expect(legacyOpen.unreadCard!.top).toBeGreaterThanOrEqual(59 - GEOMETRY_EPSILON)
      expect(legacyOpen.unreadCard!.top).toBeLessThanOrEqual(59 + 16)
      expect(legacyOpen.unreadCard!.height).toBeGreaterThanOrEqual(380)
      await testInfo.attach("native-iphone-52px-legacy-inset-open", {
        body: await bob.page.screenshot(),
        contentType: "image/png",
      })

      // 2) Legacy inset bridge close -> exact restore floating 8px above 88px unified Inbox+UserBar dock (714px)
      await bob.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
      await keyboard.waitForState("closed")
      await expect.poll(async () => {
        const g = await readGeometry()
        return Math.abs(g.card!.bottom - (g.dockTop! - FLOATING_INBOX_GAP_PX)) <= GEOMETRY_EPSILON
          && Math.abs(g.card!.bottom - (722 - FLOATING_INBOX_GAP_PX)) <= GEOMETRY_EPSILON
      }).toBe(true)
      const legacyClosed = await readGeometry()
      expect(legacyClosed.keyboardExpanded).toBeNull()
      expect(legacyClosed.unreadCard!.top).toBeGreaterThan(59 + 40)

      // 3) Native resize / constrained 390x480 viewport (no --alook-keyboard-progress):
      //    88px unified dock + 8px floating gap keeps bottom at 384px and top >= 59px unclipped.
      await bob.page.evaluate(() => {
        const root = document.documentElement
        root.dataset.alookNativeResize = "true"
        root.style.removeProperty("--alook-keyboard-bottom")
        root.style.removeProperty("--alook-keyboard-progress")
        root.style.setProperty("--app-safe-area-top", "59px")
        root.style.setProperty("--app-safe-area-bottom", "0px")
        root.style.setProperty("--app-native-window-height", "844px")
        root.style.setProperty("--app-native-window-safe-bottom", "20px")
      })
      await bob.page.setViewportSize({ width: 390, height: 480 })
      await bob.page.evaluate(() => window.dispatchEvent(new Event("resize")))
      await expect.poll(async () => {
        const g = await readGeometry()
        return g.card!.height <= 325 + GEOMETRY_EPSILON
          && g.card!.top >= 59 - GEOMETRY_EPSILON
          && Math.abs(g.card!.bottom - (392 - FLOATING_INBOX_GAP_PX)) <= GEOMETRY_EPSILON
          && Math.abs(g.dockTop! - 392) <= GEOMETRY_EPSILON
          && Math.abs(g.userBar!.bottom - 480) <= GEOMETRY_EPSILON
          && g.composer!.top >= g.scroll!.top - GEOMETRY_EPSILON
          && g.composer!.bottom <= g.scroll!.bottom + GEOMETRY_EPSILON
          && g.send!.top >= g.scroll!.top - GEOMETRY_EPSILON
          && g.send!.bottom <= g.scroll!.bottom + GEOMETRY_EPSILON
      }).toBe(true)
      const resizeOpen = await readGeometry()
      expect(resizeOpen.unreadCard!.top).toBeGreaterThanOrEqual(59 - GEOMETRY_EPSILON)
      expect(resizeOpen.unreadCard!.top).toBeLessThanOrEqual(59 + 16)
      expect(resizeOpen.unreadCard!.height).toBeGreaterThanOrEqual(245)
      await testInfo.attach("native-iphone-52px-resize-open", {
        body: await bob.page.screenshot(),
        contentType: "image/png",
      })

      // 4) Restore full height 390x844 -> exact restore floating 8px above 88px unified dock (728px, card height <= 75% of 844px)
      await bob.page.setViewportSize({ width: 390, height: 844 })
      await bob.page.evaluate(() => {
        document.documentElement.style.setProperty("--app-safe-area-bottom", "20px")
        window.dispatchEvent(new Event("resize"))
      })
      await expect.poll(async () => {
        const g = await readGeometry()
        return g.card!.height <= 844 * 0.75 + GEOMETRY_EPSILON
          && g.card!.height > 560
          && Math.abs(g.card!.bottom - (736 - FLOATING_INBOX_GAP_PX)) <= GEOMETRY_EPSILON
          && Math.abs(g.userBar!.bottom - 824) <= GEOMETRY_EPSILON
      }).toBe(true)
      const resizeClosed = await readGeometry()
      await testInfo.attach("native-iphone-52px-metrics", {
        body: Buffer.from(JSON.stringify({ legacyBefore, legacyOpen, legacyClosed, resizeOpen, resizeClosed }, null, 2)),
        contentType: "application/json",
      })

      // End-to-end inline reply works in native 52px state
      const replyPost = bob.page.waitForResponse((response) => (
        response.request().method() === "POST"
        && response.url().includes(`/api/community/channels/${unreadId}/messages`)
      ))
      await replyInput.fill(`Native 52px reply ${stamp}`)
      await bob.page.getByTestId(tid.inboxReplySend(unreadId)).click()
      expect((await replyPost).status()).toBe(201)
      await expect(bob.page.getByTestId(tid.inboxUnreadCard(unreadId))).toHaveCount(0)
    } finally {
      await keyboard.dispose()
    }
  })

  test("transitions mobile Inbox card smoothly without overshoot or settle jumps in overlay-gpu mode", async ({ caseActors }, testInfo) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { seedChannel, seedJoinServer, seedMessage, seedServer } = actors.seed

    const stamp = Date.now()
    const serverId = await seedServer("alice", `OverlayGpuInbox ${stamp}`)
    const olderId = await seedChannel("alice", serverId, `overlay-older-${stamp}`)
    const activeId = await seedChannel("alice", serverId, `overlay-active-${stamp}`)
    await seedJoinServer("alice", "bob", serverId)
    await seedMessage("alice", olderId, `Older fanned card ${stamp}`)
    await seedMessage("alice", activeId, `Active card for overlay-gpu motion ${stamp}`)

    const bob = await asUser("bob", {
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    })
    await installInputCapability(bob.page, false)
    await bob.page.addInitScript(() => {
      Object.defineProperty(navigator, "userAgent", {
        configurable: true,
        value: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
      })
      Object.defineProperty(window, "__TAURI__", { configurable: true, value: {} })
      Object.defineProperty(window, "webkit", {
        configurable: true,
        value: {
          messageHandlers: {
            alookKeyboard: {
              postMessage: async () => ({
                mode: "overlay-gpu",
                targetInset: 0,
                viewportWidth: 390,
                durationMs: 0,
                easing: "cubic-bezier(0.32, 0.72, 0, 1)",
                phase: "settled",
                sequence: 0,
              }),
            },
          },
        },
      })
    })

    await gotoAfterUserWsAuth(bob.page, `/c/channels/${serverId}`)
    await ignoreNextDevToolsPointerCapture(bob.page)
    await bob.page.evaluate(() => {
      document.documentElement.style.setProperty("--app-safe-area-top", "59px")
      document.documentElement.style.setProperty("--app-safe-area-bottom", "34px")
      window.dispatchEvent(new Event("resize"))
    })

    await bob.page.getByTestId(tid.inboxTrigger).click()
    const extension = bob.page.getByTestId(tid.userBarExtension)
    await expect(extension).toBeVisible()
    await waitForElementMotion(extension)

    const replyInput = bob.page.getByTestId(tid.inboxReplyInput(activeId)).locator('[contenteditable="true"]')
    await expect(replyInput).toBeVisible()

    const readMotionState = () => extension.evaluate((slot, ids) => {
      const box = (node: Element | null) => {
        if (!node) return null
        const r = node.getBoundingClientRect()
        return {
          top: Math.round(r.top * 10) / 10,
          bottom: Math.round(r.bottom * 10) / 10,
          height: Math.round(r.height * 10) / 10,
        }
      }
      const deckRoot = slot.querySelector<HTMLElement>(`[data-testid="${ids.deck}"]`)
      const deckViewport = deckRoot?.querySelector<HTMLElement>("[data-deck-phase]") ?? null
      const deckContainer = deckViewport?.parentElement ?? null
      const rearSlot = deckViewport?.querySelector<HTMLElement>('[data-deck-slot="1"]') ?? null
      const dotsRow = deckRoot?.lastElementChild as HTMLElement | null
      const unreadCard = document.querySelector<HTMLElement>(`[data-testid="${ids.unreadCard}"]`)
      const cs = (node: Element | null) => (node ? getComputedStyle(node) : null)
      return {
        deckEntering: deckViewport?.getAttribute("data-deck-entering") ?? null,
        keyboardExpanded: slot.getAttribute("data-inbox-keyboard-expanded"),
        keyboardTransitioning: slot.getAttribute("data-inbox-keyboard-transitioning"),
        kbDuration: document.documentElement.style.getPropertyValue("--alook-kb-duration"),
        slotTransition: cs(slot)?.transitionProperty ?? "",
        slotDuration: cs(slot)?.transitionDuration ?? "",
        containerTransition: cs(deckContainer)?.transitionProperty ?? "",
        viewportTransition: cs(deckViewport)?.transitionProperty ?? "",
        viewportDuration: cs(deckViewport)?.transitionDuration ?? "",
        rearSlotTransition: cs(rearSlot)?.transitionProperty ?? "",
        rearSlotDuration: cs(rearSlot)?.transitionDuration ?? "",
        rearSlotOpacity: rearSlot ? Number.parseFloat(cs(rearSlot)!.opacity) : null,
        dotsTransition: cs(dotsRow)?.transitionProperty ?? "",
        slot: box(slot),
        unreadCard: box(unreadCard),
      }
    }, {
      deck: tid.inboxUnreadDeck,
      unreadCard: tid.inboxUnreadCard(activeId),
    })

    // Wait for initial entrance animation to clear data-deck-entering before asserting resting idle state.
    await expect.poll(async () => (await readMotionState()).deckEntering).toBeNull()

    const rest = await readMotionState()
    expect(rest.keyboardExpanded).toBeNull()
    expect(rest.keyboardTransitioning).toBeNull()
    expect(rest.rearSlotDuration).toBe("0s")
    expect(rest.slotTransition).toContain("max-height")
    expect(rest.containerTransition).toContain("padding-top")
    expect(rest.viewportTransition).toContain("height")
    expect(rest.dotsTransition).toContain("min-height")
    expect(rest.rearSlotOpacity).toBe(1)

    // Focus before keyboardWillShow must not prematurely jump the card in overlay-gpu mode.
    await replyInput.click()
    await bob.page.waitForTimeout(40)
    const afterFocusBeforeKb = await readMotionState()
    expect(afterFocusBeforeKb.keyboardExpanded).toBeNull()
    expect(Math.abs(afterFocusBeforeKb.unreadCard!.height - rest.unreadCard!.height)).toBeLessThanOrEqual(GEOMETRY_EPSILON)

    // 1) Keyboard open animating -> expands immediately at t=0, synced to 250ms, zero overshoot
    await bob.page.evaluate(() => {
      window.dispatchEvent(new CustomEvent("alook:keyboard-change", {
        detail: {
          mode: "overlay-gpu",
          targetInset: 334,
          viewportWidth: 390,
          durationMs: 250,
          easing: "cubic-bezier(0.32, 0.72, 0, 1)",
          phase: "animating",
          sequence: 1,
        },
      }))
    })
    const openStart = await readMotionState()
    expect(openStart.keyboardExpanded).toBe("true")
    expect(openStart.keyboardTransitioning).toBe("true")
    expect(openStart.kbDuration).toBe("250ms")
    expect(openStart.viewportDuration).toBe("0.25s")
    expect(openStart.slotDuration).toBe("0.25s")
    expect(openStart.rearSlotTransition).toContain("transform")
    expect(openStart.rearSlotTransition).toContain("opacity")
    expect(openStart.rearSlotDuration).toContain("0.25s")

    await bob.page.waitForTimeout(320)
    const openAnimatingEnd = await readMotionState()
    expect(openAnimatingEnd.keyboardTransitioning).toBeNull()
    expect(openAnimatingEnd.rearSlotDuration).toBe("0s")
    expect(openAnimatingEnd.rearSlotOpacity).toBe(0)
    expect(openAnimatingEnd.unreadCard!.top).toBeGreaterThanOrEqual(59 - GEOMETRY_EPSILON)
    expect(openAnimatingEnd.unreadCard!.top).toBeLessThanOrEqual(59 + 16)

    // 2) Keyboard open settled -> zero height/position jump across animating -> settled
    await bob.page.evaluate(() => {
      window.dispatchEvent(new CustomEvent("alook:keyboard-change", {
        detail: {
          mode: "overlay-gpu",
          targetInset: 334,
          viewportWidth: 390,
          durationMs: 0,
          easing: "cubic-bezier(0.32, 0.72, 0, 1)",
          phase: "settled",
          sequence: 2,
        },
      }))
    })
    const openSettled = await readMotionState()
    expect(openSettled.keyboardExpanded).toBe("true")
    expect(Math.abs(openSettled.unreadCard!.height - openAnimatingEnd.unreadCard!.height)).toBeLessThanOrEqual(GEOMETRY_EPSILON)
    expect(Math.abs(openSettled.unreadCard!.top - openAnimatingEnd.unreadCard!.top)).toBeLessThanOrEqual(GEOMETRY_EPSILON)
    expect(Math.abs(openSettled.unreadCard!.bottom - openAnimatingEnd.unreadCard!.bottom)).toBeLessThanOrEqual(GEOMETRY_EPSILON)

    // 3) Keyboard close animating -> collapses immediately at t=0, synced to 220ms, never overshoots resting height
    await bob.page.evaluate(() => {
      window.dispatchEvent(new CustomEvent("alook:keyboard-change", {
        detail: {
          mode: "overlay-gpu",
          targetInset: 0,
          viewportWidth: 390,
          durationMs: 220,
          easing: "cubic-bezier(0.32, 0.72, 0, 1)",
          phase: "animating",
          sequence: 3,
        },
      }))
    })
    const closeStart = await readMotionState()
    expect(closeStart.keyboardExpanded).toBeNull()
    expect(closeStart.keyboardTransitioning).toBe("true")
    expect(closeStart.kbDuration).toBe("220ms")
    expect(closeStart.viewportDuration).toBe("0.22s")
    expect(closeStart.rearSlotTransition).toContain("transform")
    expect(closeStart.rearSlotTransition).toContain("opacity")
    expect(closeStart.rearSlotDuration).toContain("0.22s")

    await bob.page.waitForTimeout(80)
    const closeMid = await readMotionState()
    expect(closeMid.unreadCard!.height).toBeLessThanOrEqual(rest.unreadCard!.height + GEOMETRY_EPSILON)

    await bob.page.waitForTimeout(240)
    const closeAnimatingEnd = await readMotionState()
    expect(closeAnimatingEnd.keyboardTransitioning).toBeNull()
    expect(closeAnimatingEnd.rearSlotDuration).toBe("0s")
    expect(closeAnimatingEnd.rearSlotOpacity).toBe(1)

    // 4) Keyboard close settled -> zero jump and exact restore to resting geometry
    await bob.page.evaluate(() => {
      window.dispatchEvent(new CustomEvent("alook:keyboard-change", {
        detail: {
          mode: "overlay-gpu",
          targetInset: 0,
          viewportWidth: 390,
          durationMs: 0,
          easing: "cubic-bezier(0.32, 0.72, 0, 1)",
          phase: "settled",
          sequence: 4,
        },
      }))
    })
    const closeSettled = await readMotionState()
    expect(closeSettled.keyboardExpanded).toBeNull()
    expect(Math.abs(closeSettled.unreadCard!.height - closeAnimatingEnd.unreadCard!.height)).toBeLessThanOrEqual(GEOMETRY_EPSILON)
    expect(Math.abs(closeSettled.unreadCard!.top - closeAnimatingEnd.unreadCard!.top)).toBeLessThanOrEqual(GEOMETRY_EPSILON)
    expect(Math.abs(closeSettled.unreadCard!.bottom - closeAnimatingEnd.unreadCard!.bottom)).toBeLessThanOrEqual(GEOMETRY_EPSILON)
    expect(Math.abs(closeSettled.unreadCard!.height - rest.unreadCard!.height)).toBeLessThanOrEqual(GEOMETRY_EPSILON)

    await testInfo.attach("overlay-gpu-inbox-motion-metrics", {
      body: Buffer.from(JSON.stringify({ rest, openAnimatingEnd, openSettled, closeMid, closeAnimatingEnd, closeSettled }, null, 2)),
      contentType: "application/json",
    })
  })

  test("swipes multi-card Inbox deck with touch (surviving bubbling lostpointercapture) and preserves card vertical scroll across live updates", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { seedChannel, seedJoinServer, seedMessage, seedServer } = actors.seed

    const stamp = Date.now()
    const serverId = await seedServer("alice", `Inbox swipe scroll ${stamp}`)
    const ch1 = await seedChannel("alice", serverId, `deck-one-${stamp}`)
    const ch2 = await seedChannel("alice", serverId, `deck-two-${stamp}`)
    const ch3 = await seedChannel("alice", serverId, `deck-three-${stamp}`)
    await seedJoinServer("alice", "bob", serverId)

    // Seed ch1 first, then ch2, then ch3 so newest card (ch3) starts active with plenty of
    // unread messages to scroll vertically, and two older unread cards sit behind it.
    await seedMessage("alice", ch1, `Deck card 1 unread ${stamp}`)
    await seedMessage("alice", ch2, `Deck card 2 unread ${stamp}`)
    for (let i = 1; i <= 16; i += 1) {
      await seedMessage(
        "alice",
        ch3,
        `Deck card 3 scrollable unread message #${i} (${stamp}) — enough text to guarantee vertical overflow inside the mobile Inbox card`,
      )
    }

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
    const dots = bob.page.getByTestId(tid.inboxDeckDots).locator("button")
    await expect(dots).toHaveCount(3)

    const activeDotIndex = () => bob.page.getByTestId(tid.inboxDeckDots).evaluate((pill) => {
      const buttons = Array.from(pill.querySelectorAll("button"))
      return buttons.findIndex((button) => button.getAttribute("aria-current") === "true")
    })
    const cardIds = [tid.inboxUnreadCard(ch1), tid.inboxUnreadCard(ch2), tid.inboxUnreadCard(ch3)]
    const activeCardTestId = () => deck.locator('[data-deck-slot="0"]').evaluate((slot, ids) => (
      ids.find((id) => slot.querySelector(`[data-testid="${id}"]`) !== null) ?? null
    ), cardIds)

    await expect.poll(activeDotIndex).toBe(0)
    const firstCardId = await activeCardTestId()
    expect(firstCardId).toBe(tid.inboxUnreadCard(ch3))

    // 1) Card vertical scroll must overflow and stay pinned across live Inbox re-renders
    const activeCardScroller = deck.locator('[data-deck-slot="0"] [data-slot="inbox-card-preview"] [data-slot="scroll-area-viewport"]')
    await expect(activeCardScroller).toBeVisible()
    await expect.poll(() => activeCardScroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(80)

    const scrolledTop = await activeCardScroller.evaluate((el) => {
      const maxScroll = el.scrollHeight - el.clientHeight
      const target = Math.min(maxScroll, Math.max(120, Math.round(maxScroll * 0.6)))
      el.scrollTop = target
      el.dispatchEvent(new Event("scroll", { bubbles: false }))
      return el.scrollTop
    })
    expect(scrolledTop).toBeGreaterThanOrEqual(100)

    // Trigger a live WS unread update on the active card itself so UnreadDeckCard re-renders
    // with new content while the user is scrolled partway through the card.
    const liveBody = `Live update while reading scrolled card ${stamp}`
    await seedMessage("alice", ch3, liveBody)
    await expect(activeCardScroller).toContainText(liveBody)
    const afterRerenderTop = await activeCardScroller.evaluate((el) => el.scrollTop)
    expect(Math.abs(afterRerenderTop - scrolledTop)).toBeLessThanOrEqual(2)

    // 2) Real CDP touch horizontal swipe across multiple cards, surviving bubbling lostpointercapture
    const viewport = deck.locator("[data-deck-phase]")
    const captureLog = await viewport.evaluateHandle((el) => {
      const log = { bubbledLostFromChild: 0 }
      el.addEventListener("lostpointercapture", (event) => {
        if (event.target !== el) log.bubbledLostFromChild += 1
      })
      return log
    })
    const input = await bob.context.newCDPSession(bob.page)

    const swipeActiveCard = async (direction: "next" | "prev", injectBubbledLostCapture = false) => {
      const preview = deck.locator('[data-deck-slot="0"] [data-slot="inbox-card-preview"]')
      const box = await preview.boundingBox()
      expect(box).not.toBeNull()
      const startX = direction === "next" ? box!.x + box!.width * 0.8 : box!.x + box!.width * 0.2
      const endX = direction === "next" ? box!.x + box!.width * 0.15 : box!.x + box!.width * 0.85
      const y = box!.y + box!.height * 0.5
      const steps = 6

      await input.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: startX, y, id: 1 }],
      })
      for (let step = 1; step <= steps; step += 1) {
        const x = startX + ((endX - startX) * step) / steps
        await input.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x, y, id: 1 }],
        })
        if (injectBubbledLostCapture && step === 3) {
          await expect(viewport).toHaveAttribute("data-deck-phase", "dragging")
          // Also explicitly verify iOS WebKit child lostpointercapture bubbling cannot cancel the drag
          await preview.evaluate((child) => {
            const lost = new Event("lostpointercapture", { bubbles: true })
            Object.defineProperty(lost, "pointerId", { value: 1 })
            child.dispatchEvent(lost)
          })
          await expect(viewport).toHaveAttribute("data-deck-phase", "dragging")
        }
      }
      await input.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      })
    }

    try {
      // Swipe left: card 0 -> card 1
      await swipeActiveCard("next", true)
      await expect.poll(activeDotIndex).toBe(1)
      const secondCardId = await activeCardTestId()
      expect(secondCardId).not.toBe(firstCardId)
      expect(await captureLog.evaluate((log) => log.bubbledLostFromChild)).toBeGreaterThanOrEqual(1)

      // Wait for settle to finish cleanly before next swipe
      await expect(viewport).toHaveAttribute("data-deck-phase", "idle")

      // Swipe left again (pure touch, no synthetic events): card 1 -> card 2
      await swipeActiveCard("next", false)
      await expect.poll(activeDotIndex).toBe(2)
      const thirdCardId = await activeCardTestId()
      expect(thirdCardId).not.toBe(secondCardId)
      expect(thirdCardId).not.toBe(firstCardId)
      await expect(viewport).toHaveAttribute("data-deck-phase", "idle")

      // Swipe right (pure touch): card 2 -> card 1
      await swipeActiveCard("prev", false)
      await expect.poll(activeDotIndex).toBe(1)
      await expect.poll(activeCardTestId).toBe(secondCardId)
      await expect(viewport).toHaveAttribute("data-deck-phase", "idle")
    } finally {
      await input.detach()
      await captureLog.dispose()
    }
  })

  test("navigates on Inbox replyTo quote click, focuses Inbox composer on Reply and padding click, and animates live message arrivals", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { seedChannel, seedJoinServer, seedMessage, seedServer } = actors.seed

    const stamp = Date.now()
    const serverId = await seedServer("alice", `Inbox reply motion ${stamp}`)
    const homeId = await seedChannel("alice", serverId, `home-${stamp}`)
    const unreadId = await seedChannel("alice", serverId, `reply-motion-${stamp}`)
    await seedJoinServer("alice", "bob", serverId)

    const originalText = `Quoted original message ${stamp}`
    const originalId = await seedMessage("alice", unreadId, originalText)
    const replyText = `Follow-up quoting original ${stamp}`
    await seedMessage("alice", unreadId, replyText, { replyToId: originalId })

    const bob = await asUser("bob", { viewport: { width: 1280, height: 800 } })
    await gotoAfterUserWsAuth(bob.page, `/c/channels/${serverId}/${homeId}`)

    await bob.page.evaluate(() => {
      const log: Array<{ transform: string | null; duration: number | null; msgId: string | null; inInbox: boolean }> = []
      ;(window as unknown as { __alookArrivalLog: typeof log }).__alookArrivalLog = log
      const originalAnimate = Element.prototype.animate
      Element.prototype.animate = function patchedAnimate(this: Element, keyframes, options) {
        const firstFrame = Array.isArray(keyframes) ? (keyframes[0] as Record<string, unknown> | undefined) : undefined
        const transform = typeof firstFrame?.transform === "string" ? firstFrame.transform : null
        const duration = typeof options === "number" ? options : (typeof options?.duration === "number" ? options.duration : null)
        if (transform?.includes("translate3d(0, 10px, 0)")) {
          log.push({
            transform,
            duration,
            msgId: this.closest("[data-msg-id]")?.getAttribute("data-msg-id") ?? null,
            inInbox: this.closest("[data-slot='inbox-card-messages']") !== null,
          })
        }
        return originalAnimate.call(this, keyframes, options)
      }
    })

    // 1) Open Inbox, verify live arrival motion inside the open Inbox card, Reply quick-action focus, and composer padding focus
    await bob.page.getByTestId(tid.inboxTrigger).click()
    const card = bob.page.getByTestId(tid.inboxUnreadCard(unreadId))
    await expect(card).toBeVisible()
    await expect(card).toContainText(replyText)

    const inboxLiveText = `Live inbox arrival ${stamp}`
    await seedMessage("alice", unreadId, inboxLiveText)
    await expect(card).toContainText(inboxLiveText)
    await expect.poll(async () => bob.page.evaluate(() => (
      (window as unknown as { __alookArrivalLog: Array<{ inInbox: boolean; duration: number | null }> }).__alookArrivalLog
        .some((entry) => entry.inInbox && entry.duration === 220)
    ))).toBe(true)

    // Clicking outer padding of the Inbox composer focuses the TipTap editor
    const replyComposer = card.getByTestId(tid.inboxReplyInput(unreadId))
    const replyEditable = replyComposer.locator("[contenteditable='true']")
    const composerBox = await replyComposer.boundingBox()
    expect(composerBox).not.toBeNull()
    await bob.page.mouse.click(composerBox!.x + composerBox!.width / 2, composerBox!.y + 3)
    await expect(replyEditable).toBeFocused()
    await replyEditable.evaluate((el) => (el as HTMLElement).blur())
    await expect(replyEditable).not.toBeFocused()

    // Hover message and click Reply quick-action -> attaches "Replying to" preview and focuses composer
    const firstPreview = card.locator("[data-message-renderer]").first()
    await firstPreview.hover()
    await card.getByRole("button", { name: "Reply", exact: true }).first().click()
    await expect(card.locator("[data-slot='composer-reply-preview']")).toBeVisible()
    await expect(replyEditable).toBeFocused()

    // 2) Clicking the replyTo quote banner closes Inbox and navigates directly to the original quoted message
    const quoteButton = card.getByRole("button", { name: new RegExp(`Show original message:.*${originalText}`) })
    await expect(quoteButton).toBeVisible()
    await quoteButton.click()
    await expect(bob.page.getByTestId(tid.inboxUnreadCard(unreadId))).toHaveCount(0)
    await expect(bob.page).toHaveURL(new RegExp(`/c/channels/${serverId}/${unreadId}(\\?seq=\\d+)?$`))
    await expect(bob.page.getByTestId(tid.message(originalId))).toBeVisible()

    // 3) Live WS message arriving in the active channel triggers the 220ms translate3d arrival animation
    await bob.page.evaluate(() => {
      ;(window as unknown as { __alookArrivalLog: unknown[] }).__alookArrivalLog.length = 0
    })
    const liveChannelText = `Live channel arrival ${stamp}`
    const liveChannelId = await seedMessage("alice", unreadId, liveChannelText)
    await expect(bob.page.getByTestId(tid.message(liveChannelId))).toBeVisible()
    await expect.poll(async () => bob.page.evaluate((expectedId) => (
      (window as unknown as { __alookArrivalLog: Array<{ msgId: string | null; inInbox: boolean; duration: number | null }> }).__alookArrivalLog
        .some((entry) => !entry.inInbox && entry.msgId === expectedId && entry.duration === 220)
    ), liveChannelId)).toBe(true)
  })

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
    await markedCard.locator("header button").first().click()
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
    await mobileMarkedCard.locator("header button").first().click()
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
      await input.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: startX, y, id: 1 }],
      })
      for (let step = 1; step <= 4; step += 1) {
        const x = startX + ((endX - startX) * step) / 4
        await input.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x, y, id: 1 }],
        })
      }
      await input.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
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

    // 2) Mobile Inbox: touch menu, Marked scroll memory, outside-link non-navigation, and non-message swipe-down dismiss
    await seedMessage("alice", targetChId, `Mobile touch menu probe ${stamp}`)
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
    const swipeDownFrom = async (locator: ReturnType<typeof mobileBob.page.locator>) => {
      await expect(locator).toBeVisible()
      const box = await locator.boundingBox()
      expect(box).not.toBeNull()
      const x = box!.x + box!.width / 2
      const startY = box!.y + box!.height / 2
      const endY = startY + 260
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
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        timestamp: baseSeconds + (steps + 1) * stepSeconds,
        touchPoints: [],
      })
    }

    try {
      // A) Swipe down starting on the card header channel sticker dismisses Inbox without navigating
      await mobileTrigger.tap()
      await expect(mobileSurface).toBeVisible()
      await waitForElementMotion(mobileSurface)
      await swipeDownFrom(mobileActiveSlot.locator('[data-slot="inbox-card-header"] :is(a, button)').first())
      await expect(mobileSurface).toHaveCount(0)
      await expect(mobileBob.page).toHaveURL(new RegExp(`/c/channels/${serverId}$`))

      // B) Swipe down starting on the bottom floating Inbox tab trigger dismisses Inbox
      await mobileTrigger.tap()
      await expect(mobileSurface).toBeVisible()
      await waitForElementMotion(mobileSurface)
      await swipeDownFrom(mobileSurface.locator('[data-slot="inbox-header"] [role="tab"]').first())
      await expect(mobileSurface).toHaveCount(0)

      // C) Swipe down starting on the deck dots pill dismisses Inbox
      await mobileTrigger.tap()
      await expect(mobileSurface).toBeVisible()
      await waitForElementMotion(mobileSurface)
      await swipeDownFrom(mobileBob.page.getByTestId(tid.inboxDeckDots))
      await expect(mobileSurface).toHaveCount(0)
    } finally {
      await cdp.detach()
    }
  })
})
