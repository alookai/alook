import { expect, test } from "./_fixtures/case-fixture"
import { GEOMETRY_EPSILON, gotoAfterUserWsAuth, ignoreNextDevToolsPointerCapture, installInputCapability, waitForElementMotion } from "./_fixtures/actions"
import { installMobileKeyboard } from "./_fixtures/mobile-keyboard"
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
      const userBarBase = userBar?.querySelector<HTMLElement>('[data-slot="community-user-bar-base"]') ?? null
      const bounds = document.querySelector<HTMLElement>('[data-slot="app-safe-bounds"]')
      return {
        userBarPaddingBottom: userBar?.style.paddingBottom ?? "",
        keyboardExpanded: el.getAttribute("data-inbox-keyboard-expanded"),
        userBar: box(userBar),
        userBarBase: box(userBarBase),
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
      expect(Math.abs(legacyBefore.userBarBase!.bottom - legacyBefore.userBarBase!.top - 56)).toBeLessThanOrEqual(GEOMETRY_EPSILON)
      expect(Math.abs(legacyBefore.card!.bottom - (legacyBefore.userBarBase!.top - FLOATING_INBOX_GAP_PX))).toBeLessThanOrEqual(GEOMETRY_EPSILON)
      expect(Math.abs(legacyBefore.userBar!.bottom - legacyBefore.userBarBase!.top - 60)).toBeLessThanOrEqual(GEOMETRY_EPSILON)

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

      // 2) Legacy inset bridge close -> exact restore floating 8px above 60px User Bar (742px)
      await bob.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
      await keyboard.waitForState("closed")
      await expect.poll(async () => {
        const g = await readGeometry()
        return Math.abs(g.card!.bottom - (g.userBarBase!.top - FLOATING_INBOX_GAP_PX)) <= GEOMETRY_EPSILON
          && Math.abs(g.card!.bottom - (750 - FLOATING_INBOX_GAP_PX)) <= GEOMETRY_EPSILON
      }).toBe(true)
      await waitForElementMotion(bob.page.getByTestId(tid.inboxUnreadCard(unreadId)))
      const legacyClosed = await readGeometry()
      expect(legacyClosed.keyboardExpanded).toBeNull()
      expect(legacyClosed.unreadCard!.top).toBeGreaterThan(59 + 40)

      // 3) Native resize / constrained 390x480 viewport (no --alook-keyboard-progress):
      //    60px User Bar + 8px floating gap keeps bottom at 412px and top >= 59px unclipped.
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
        return g.card!.height <= 353 + GEOMETRY_EPSILON
          && g.card!.top >= 59 - GEOMETRY_EPSILON
          && Math.abs(g.card!.bottom - (420 - FLOATING_INBOX_GAP_PX)) <= GEOMETRY_EPSILON
          && Math.abs(g.userBarBase!.top - 420) <= GEOMETRY_EPSILON
          && Math.abs(g.userBar!.bottom - 480) <= GEOMETRY_EPSILON
          && g.composer!.top >= g.scroll!.top - GEOMETRY_EPSILON
          && g.composer!.bottom <= g.scroll!.bottom + GEOMETRY_EPSILON
          && g.send!.top >= g.scroll!.top - GEOMETRY_EPSILON
          && g.send!.bottom <= g.scroll!.bottom + GEOMETRY_EPSILON
      }).toBe(true)
      const resizeOpen = await readGeometry()
      expect(resizeOpen.unreadCard!.top).toBeGreaterThanOrEqual(59 - GEOMETRY_EPSILON)
      expect(resizeOpen.unreadCard!.top).toBeLessThanOrEqual(59 + 16)
      expect(resizeOpen.unreadCard!.height).toBeGreaterThanOrEqual(237)
      await testInfo.attach("native-iphone-60px-resize-open", {
        body: await bob.page.screenshot(),
        contentType: "image/png",
      })

      // 4) Restore full height 390x844 -> exact restore floating 8px above 60px User Bar (756px, card height <= 75% of 844px)
      await bob.page.setViewportSize({ width: 390, height: 844 })
      await bob.page.evaluate(() => {
        document.documentElement.style.setProperty("--app-safe-area-bottom", "20px")
        window.dispatchEvent(new Event("resize"))
      })
      await expect.poll(async () => {
        const g = await readGeometry()
        return g.card!.height <= 844 * 0.75 + GEOMETRY_EPSILON
          && g.card!.height > 560
          && Math.abs(g.card!.bottom - (764 - FLOATING_INBOX_GAP_PX)) <= GEOMETRY_EPSILON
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

    await expect.poll(async () => (await readMotionState()).keyboardTransitioning, { timeout: 2_000 }).toBeNull()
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

    await expect.poll(async () => (await readMotionState()).keyboardTransitioning, { timeout: 2_000 }).toBeNull()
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
      const t0 = Date.now() / 1000

      await input.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        timestamp: t0,
        touchPoints: [{ x: startX, y, id: 1 }],
      })
      for (let step = 1; step <= steps; step += 1) {
        const x = startX + ((endX - startX) * step) / steps
        await input.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          timestamp: t0 + step * 0.016,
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
        timestamp: t0 + (steps + 1) * 0.016,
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
})
