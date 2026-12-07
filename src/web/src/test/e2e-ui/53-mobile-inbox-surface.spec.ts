import { communityFixtureFetch } from "./_fixtures/business-contract"
import { enrollBot, prepareCase } from "./_fixtures/bot-profile-audit"
import { connectMachine } from "./_fixtures/community-machine"
import { expectInertBackground } from "./_fixtures/inert-background"
import { expectPaintedInboxCardSurface, expectSeamlessInboxCard } from "./_fixtures/inbox-divider"
import type { Page, Request } from "@playwright/test"
import { expect, test, type CaseActors } from "./_fixtures/case-fixture"
import { GEOMETRY_EPSILON, composerEditable, gotoAfterUserWsAuth, ignoreNextDevToolsPointerCapture, installInputCapability, waitForElementMotion } from "./_fixtures/actions"
import { installMobileKeyboard } from "./_fixtures/mobile-keyboard"
import { communityFrameEvents, proxyCommunityWebSockets } from "./_fixtures/community-ws-proxy"
import { WEB_URL } from "./_setup/paths"
import { tid } from "./_fixtures/testids"

type SurfaceGeometry = {
  viewport: { width: number; height: number }
  userBar: { top: number; surfaceBottom: number; bottom: number; left: number; right: number; width: number }
  card: { top: number; bottom: number; left: number; right: number; width: number; height: number }
  borders: {
    expectedColor: string
    card: BorderGeometry
    userBar: BorderGeometry
  }
  seam: {
    cardTopLeft: string
    cardTopRight: string
    cardBottomLeft: string
    cardBottomRight: string
    userBarTopLeft: string
    userBarTopRight: string
    userBarBottomLeft: string
    userBarBottomRight: string
  }
  userBarOwnsCenter: boolean
  rootScrollTop: number
}

type BorderGeometry = Record<"top" | "right" | "bottom" | "left", {
  width: string
  color: string
}>

async function removeServerChannels(serverId: string, sessionCookie: CaseActors["sessionCookie"]) {
  const headers = { Cookie: sessionCookie("alice"), Origin: WEB_URL }
  const response = await communityFixtureFetch(`${WEB_URL}/api/community/servers/${serverId}/channels`, { headers })
  if (!response.ok) throw new Error(`list server channels failed (${response.status})`)
  const body = await response.json() as { channels: Array<{ id: string }> }
  for (const channel of body.channels) {
    const deleted = await communityFixtureFetch(`${WEB_URL}/api/community/channels/${channel.id}`, {
      method: "DELETE",
      headers,
    })
    if (!deleted.ok) throw new Error(`delete server channel failed (${deleted.status})`)
  }
}

async function surfaceGeometry(page: Page): Promise<SurfaceGeometry> {
  return page.getByTestId(tid.userBarExtension).evaluate((card, ids) => {
    const userBar = document.querySelector<HTMLElement>(
      `[data-testid='${ids.userBar}']`,
    )
    const userBarSurface = userBar?.querySelector<HTMLElement>(
      "[data-slot='community-user-bar-base']",
    ) ?? null
    if (!userBar || !userBarSurface) {
      throw new Error("missing User Bar Extension geometry")
    }
    const wrapperRect = userBar.getBoundingClientRect()
    const userRect = userBarSurface.getBoundingClientRect()
    const cardRect = card.getBoundingClientRect()
    const cardStyle = getComputedStyle(card)
    const userBarStyle = getComputedStyle(userBarSurface)
    const reference = document.createElement("div")
    reference.className = "border border-border/40"
    reference.style.position = "fixed"
    reference.style.visibility = "hidden"
    document.body.appendChild(reference)
    const expectedColor = getComputedStyle(reference).borderTopColor
    reference.remove()
    const borders = (style: CSSStyleDeclaration) => ({
      top: { width: style.borderTopWidth, color: style.borderTopColor },
      right: { width: style.borderRightWidth, color: style.borderRightColor },
      bottom: { width: style.borderBottomWidth, color: style.borderBottomColor },
      left: { width: style.borderLeftWidth, color: style.borderLeftColor },
    })
    const hit = document.elementFromPoint(
      userRect.left + userRect.width / 2,
      userRect.top + userRect.height / 2,
    )
    return {
      viewport: { width: innerWidth, height: innerHeight },
      userBar: {
        top: userRect.top,
        surfaceBottom: userRect.bottom,
        bottom: wrapperRect.bottom,
        left: userRect.left,
        right: userRect.right,
        width: userRect.width,
      },
      card: {
        top: cardRect.top,
        bottom: cardRect.bottom,
        left: cardRect.left,
        right: cardRect.right,
        width: cardRect.width,
        height: cardRect.height,
      },
      borders: {
        expectedColor,
        card: borders(cardStyle),
        userBar: borders(userBarStyle),
      },
      seam: {
        cardTopLeft: cardStyle.borderTopLeftRadius,
        cardTopRight: cardStyle.borderTopRightRadius,
        cardBottomLeft: cardStyle.borderBottomLeftRadius,
        cardBottomRight: cardStyle.borderBottomRightRadius,
        userBarTopLeft: userBarStyle.borderTopLeftRadius,
        userBarTopRight: userBarStyle.borderTopRightRadius,
        userBarBottomLeft: userBarStyle.borderBottomLeftRadius,
        userBarBottomRight: userBarStyle.borderBottomRightRadius,
      },
      userBarOwnsCenter: !!hit && userBar.contains(hit),
      rootScrollTop: document.scrollingElement?.scrollTop ?? 0,
    }
  }, {
    userBar: tid.userBar,
  })
}

const FLOATING_INBOX_GAP_PX = 8

function expectFramelessInboxContract(geometry: SurfaceGeometry) {
  expect(Math.abs(geometry.card.left - geometry.userBar.left)).toBeLessThanOrEqual(1)
  expect(Math.abs(geometry.card.right - geometry.userBar.right)).toBeLessThanOrEqual(1)
  expect(Math.abs(geometry.card.width - geometry.userBar.width)).toBeLessThanOrEqual(1)
  expect(geometry.borders.expectedColor).not.toBe("rgba(0, 0, 0, 0)")

  for (const side of ["top", "right", "bottom", "left"] as const) {
    expect(geometry.borders.card[side].width).toBe("0px")
  }
  for (const side of ["top", "right", "bottom", "left"] as const) {
    expect(geometry.borders.userBar[side].width).toBe("1px")
  }
  expect(Math.abs(geometry.card.bottom - (geometry.userBar.top - FLOATING_INBOX_GAP_PX))).toBeLessThanOrEqual(1)
}

function observeWrites(page: Page) {
  const writes: string[] = []
  const listener = (request: Request) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method())) {
      writes.push(`${request.method()} ${new URL(request.url()).pathname}`)
    }
  }
  page.on("request", listener)
  return { writes, stop: () => page.off("request", listener) }
}

test.describe("mobile Inbox interactive user-bar base", () => {
  test.setTimeout(180_000)

  for (const cancelBeforeCommit of [false, true]) {
    test(`handles the first Inbox command after immediate parent return, close immediately=${cancelBeforeCommit}`, async ({ caseActors }) => {
      const actors = await caseActors(["alice", "bob"])
      const stamp = Date.now()
      const serverId = await actors.seed.seedServer("alice", `Pending Inbox ${stamp}`)
      const channelName = `pending-inbox-${stamp}`
      const channelId = await actors.seed.seedChannel("alice", serverId, channelName)
      await actors.seed.seedJoinServer("alice", "bob", serverId)
      const { page } = await actors.asUser("bob", {
        viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true,
      })
      await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)
      await ignoreNextDevToolsPointerCapture(page)
      await expect(page.getByRole("banner").getByText(channelName, { exact: true })).toBeVisible()
      const root = `/c/channels/${serverId}`
      await page.getByRole("banner").getByRole("button", { name: "Back" }).tap()
      await expect(page).toHaveURL(new RegExp(`${root}$`))
      await expect(page.getByRole("banner").getByText(channelName, { exact: true })).toHaveCount(0)
      const trigger = page.getByTestId(tid.inboxTrigger)
      await expect(trigger).toBeVisible()
      await trigger.tap()
      await expect(trigger).not.toHaveAttribute("aria-busy")
      await expect(trigger).toHaveAttribute("aria-expanded", "true")
      if (!cancelBeforeCommit) {
        await expect(page.getByRole("dialog", { name: "Inbox", exact: true })).toBeVisible()
        await expect(page.getByTestId(tid.userBarExtension)).toHaveCount(1)
      }
      await trigger.tap()
      await expect(trigger).toHaveAttribute("aria-expanded", "false")
      await expect(page.getByRole("dialog", { name: "Inbox", exact: true })).toHaveCount(0)
    })
  }

  test("paints the retained Inbox digits after hidden messages and repeated detail returns", async ({ caseActors }, testInfo) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { seedChannel, seedJoinServer, seedMessage, seedServer } = actors.seed

    const stamp = Date.now()
    const serverId = await seedServer("alice", `Inbox digits ${stamp}`)
    const landingId = await seedChannel("alice", serverId, `landing-${stamp}`)
    const firstId = await seedChannel("alice", serverId, `unread-${stamp}`)
    await seedJoinServer("alice", "bob", serverId)
    const bob = await asUser("bob", {
      viewport: { width: 390, height: 844 },
      recordVideo: { dir: testInfo.outputPath("inbox-digits-video"), size: { width: 390, height: 844 } },
    })
    const alice = await asUser("alice")
    const ws = await proxyCommunityWebSockets(bob.context)
    const trigger = bob.page.getByTestId(tid.inboxTrigger)
    const indicator = trigger.locator('[data-slot="inbox-unread-indicator"]')
    const flow = indicator.locator("number-flow-react")
    const overlay = bob.page.locator('[data-slot="community-user-bar-overlay"]')
    const snapshots: Array<{ stage: string; count: number; digits: unknown }> = []
    const video = bob.page.video()

    const readDigits = () => flow.evaluate((element) => {
      const number = element.shadowRoot?.querySelector('[part="number"]')
      const circle = element.closest('[data-slot="inbox-unread-circle"]')!
      const circleRect = circle.getBoundingClientRect()
      const rect = number?.getBoundingClientRect()
      const characters = [...element.shadowRoot?.querySelectorAll<HTMLElement>(
        '[part~="integer"] > [part~="digit"]:not([inert]) .digit__num:not([inert])',
      ) ?? []]
      return {
        text: characters.map((character) => character.textContent).join(""),
        width: rect?.width ?? 0,
        height: rect?.height ?? 0,
        storedWidth: (number as HTMLElement | null)?.style.getPropertyValue("--width") ?? "",
        characters: characters.map((character) => {
          const bounds = character.getBoundingClientRect()
          const style = getComputedStyle(character)
          return {
            text: character.textContent,
            width: bounds.width,
            height: bounds.height,
            visibility: style.visibility,
            opacity: style.opacity,
            intersectsCircle: bounds.right > circleRect.left && bounds.left < circleRect.right
              && bounds.bottom > circleRect.top && bounds.top < circleRect.bottom,
          }
        }),
        animations: element.shadowRoot?.getAnimations().map((animation) => ({
          playState: animation.playState,
          pending: animation.pending,
          currentTime: animation.currentTime,
        })) ?? [],
      }
    })
    const capture = async (stage: string, count: number) => {
      const digits = await readDigits()
      snapshots.push({ stage, count, digits })
      await testInfo.attach(`inbox-digits-${stage}.json`, {
        body: JSON.stringify({ stage, count, digits }, null, 2), contentType: "application/json",
      })
      await testInfo.attach(`inbox-digits-${stage}.png`, {
        body: await bob.page.screenshot(), contentType: "image/png",
      })
      if (await trigger.isVisible()) {
        await testInfo.attach(`inbox-digits-${stage}-circle.png`, {
          body: await indicator.locator('[data-slot="inbox-unread-circle"]').screenshot(), contentType: "image/png",
        })
      }
      return digits
    }
    const expectDigits = async (stage: string, count: number) => {
      await expect(indicator).toHaveAttribute("data-count", String(count))
      await expect(indicator).toHaveAttribute("data-unread", "true")
      await expect.poll(async () => (await readDigits()).text).toBe(String(count))
      snapshots.push({ stage: `${stage}-transition`, count, digits: await readDigits() })
      await expect.poll(async () => (await readDigits()).animations.filter((animation) => (
        animation.playState === "running" || animation.pending
      )).length).toBe(0)
      const digits = await capture(stage, count)
      expect(digits.width).toBeGreaterThan(0)
      expect(digits.height).toBeGreaterThan(0)
      expect(digits.characters).toHaveLength(String(count).length)
      for (const character of digits.characters) {
        expect(character.width).toBeGreaterThan(0)
        expect(character.height).toBeGreaterThan(0)
        expect(character.visibility).toBe("visible")
        expect(Number(character.opacity)).toBeGreaterThan(0)
        expect(character.intersectsCircle).toBe(true)
      }
    }
    const send = async (channelId: string, content: string) => {
      await gotoAfterUserWsAuth(alice.page, `/c/channels/${serverId}/${channelId}`)
      const frameStart = ws.frames.length
      const response = alice.page.waitForResponse((candidate) => (
        candidate.request().method() === "POST"
        && new URL(candidate.url()).pathname === `/api/community/channels/${channelId}/messages`
      ))
      await composerEditable(alice.page).fill(content)
      await alice.page.keyboard.press("Enter")
      const result = await response
      expect(result.status()).toBe(201)
      const messageId = (await result.json() as { message: { id: string } }).message.id
      await expect.poll(() => {
        const events = ws.frames.slice(frameStart).flatMap(communityFrameEvents)
        return events.some((event) => event.type === "community:message.create" && event.message?.id === messageId)
          && events.some((event) => event.type === "community:unread.bump" && event.channelId === channelId)
      }, { timeout: 20_000 }).toBe(true)
      await testInfo.attach(`inbox-message-${messageId}.json`, {
        body: JSON.stringify({ channelId, messageId, status: result.status(), events: ws.frames.slice(frameStart).flatMap(communityFrameEvents) }),
        contentType: "application/json",
      })
    }

    try {
      await gotoAfterUserWsAuth(bob.page, `/c/channels/${serverId}`)
      await expect(trigger).toBeVisible()
      await expect(indicator).toHaveAttribute("data-partial", "false")
      const baseCount = Number(await indicator.getAttribute("data-count"))
      expect(Number.isInteger(baseCount)).toBe(true)
      expect(baseCount).toBeLessThan(98)
      await send(firstId, `Visible Inbox digit ${stamp}`)
      await expectDigits("visible", baseCount + 1)
      const targetCount = Math.max(10, baseCount + 2)
      for (let count = baseCount + 1; count < targetCount - 1; count += 1) {
        const id = await seedChannel("alice", serverId, `digit-${stamp}-${count}`)
        await seedMessage("alice", id, `Digit precondition ${stamp} ${count}`)
        await expect(indicator).toHaveAttribute("data-count", String(count + 1))
      }
      await expectDigits("before-detail", targetCount - 1)
      const retained = await flow.elementHandle()
      expect(retained).not.toBeNull()
      const hiddenId = await seedChannel("alice", serverId, `hidden-${stamp}`)
      await bob.page.getByTestId(tid.channelRow(landingId)).click()
      await expect(bob.page).toHaveURL(`/c/channels/${serverId}/${landingId}`)
      await expectInertBackground(overlay)
      await expect(overlay).toHaveAttribute("inert", "")
      await expect(overlay).toHaveAttribute("aria-hidden", "true")
      await send(hiddenId, `Hidden Inbox digit ${stamp}`)
      await expect(indicator).toHaveAttribute("data-count", String(targetCount))
      await capture("hidden-update", targetCount)
      await bob.page.getByRole("banner").getByRole("button", { name: "Back", exact: true }).click()
      await expect(bob.page).toHaveURL(`/c/channels/${serverId}`)
      expect(await flow.evaluate((element, prior) => element === prior, retained)).toBe(true)
      await expectDigits("first-return", targetCount)

      for (let cycle = 0; cycle < 2; cycle += 1) {
        await bob.page.getByTestId(tid.channelRow(landingId)).click()
        await expectInertBackground(overlay)
        await expect(overlay).toHaveAttribute("inert", "")
        await expect(overlay).toHaveAttribute("aria-hidden", "true")
        await send(hiddenId, `Repeated hidden Inbox ${stamp} ${cycle}`)
        await expect(indicator).toHaveAttribute("data-count", String(targetCount))
        await capture(`hidden-repeat-${cycle}`, targetCount)
        await bob.page.getByRole("banner").getByRole("button", { name: "Back", exact: true }).click()
        await expect(bob.page).toHaveURL(`/c/channels/${serverId}`)
        expect(await flow.evaluate((element, prior) => element === prior, retained)).toBe(true)
        await expectDigits(`repeat-return-${cycle}`, targetCount)
      }
      await trigger.click()
      await expect(indicator).toHaveAttribute("data-unread", "false")
      await trigger.click()
      await expectDigits("closed-again", targetCount)
    } finally {
      await testInfo.attach("inbox-digit-stages.json", {
        body: JSON.stringify(snapshots, null, 2), contentType: "application/json",
      })
      await bob.context.close()
      if (video) await testInfo.attach("inbox-hidden-message-return-video", {
        path: await video.path(), contentType: "video/webm",
      })
    }
  })

  test("keeps the mobile shell unmasked and dismisses on outside press without writes", async ({ caseActors }, testInfo) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { seedChannel, seedJoinServer, seedMessage, seedServer } = actors.seed

    const stamp = Date.now()
    const serverId = await seedServer("alice", `Inbox surface ${stamp}`)
    const channelId = await seedChannel("alice", serverId, `inbox-${stamp}`)
    await seedJoinServer("alice", "bob", serverId)
    await seedMessage("alice", channelId, `Inbox unread ${stamp}`)

    const bob = await asUser("bob")
    const ws = await proxyCommunityWebSockets(bob.context)
    await bob.page.setViewportSize({ width: 390, height: 844 })
    await gotoAfterUserWsAuth(bob.page, `/c/channels/${serverId}`)
    await ignoreNextDevToolsPointerCapture(bob.page)
    await expect(bob.page.getByTestId(tid.inboxTrigger)).toBeVisible()

    await bob.page.evaluate(() => {
      const style = document.documentElement.style
      style.setProperty("--app-safe-area-top", "20px")
      style.setProperty("--app-safe-area-right", "16px")
      style.setProperty("--app-safe-area-bottom", "34px")
      style.setProperty("--app-safe-area-left", "18px")
    })
    const writes = observeWrites(bob.page)
    const wsBefore = ws.frames.length

    const inboxTrigger = bob.page.getByTestId(tid.inboxTrigger)
    const inboxIcon = inboxTrigger.locator("svg")
    await expect(inboxTrigger).toHaveAttribute("aria-label", "Open Inbox, 1 unread")
    await expect(inboxTrigger).toHaveAttribute("aria-pressed", "false")
    await expect(inboxIcon).toHaveAttribute("fill", "none")
    await expect(inboxIcon).not.toHaveClass(/fill-current/)
    const readTriggerSurfaceStyle = () => inboxTrigger.evaluate((element) => {
      const style = getComputedStyle(element)
      return {
        backgroundColor: getComputedStyle(element, "::before").backgroundColor,
        color: style.color,
        borderWidth: style.borderWidth,
      }
    })
    const readTriggerFocusRing = () => inboxTrigger.evaluate((element) => (
      getComputedStyle(element).boxShadow
    ))
    await expect(inboxTrigger).toHaveAttribute("data-variant", "unread")
    await waitForElementMotion(inboxTrigger)
    const closedTriggerSurfaceStyle = await readTriggerSurfaceStyle()
    const closedTriggerFocusRing = await readTriggerFocusRing()
    expect(closedTriggerSurfaceStyle.borderWidth).toBe("0px")
    expect(closedTriggerFocusRing).not.toBe("none")
    await inboxTrigger.click()
    await bob.page.mouse.move(0, 0)
    const mobileSurface = bob.page.getByTestId(tid.userBarExtension)
    await expect(mobileSurface).toBeVisible()
    await expect(mobileSurface).toHaveAttribute("role", "dialog")
    await expect(mobileSurface).not.toHaveAttribute("aria-modal", "true")
    await expect(inboxTrigger).toHaveAttribute("aria-expanded", "true")
    await expect(inboxTrigger).toHaveAttribute("data-variant", "ghost")
    await expect(inboxTrigger).toHaveAttribute("aria-controls", await mobileSurface.getAttribute("id") ?? "")
    await expect(inboxTrigger).toHaveAttribute("aria-label", "Close Inbox")
    await expect(inboxTrigger).toHaveAttribute("aria-pressed", "true")
    await expect(inboxIcon).toHaveAttribute("fill", "none")
    await expect(inboxIcon).not.toHaveClass(/fill-current/)
    await expect.poll(async () => {
      const openStyle = await readTriggerSurfaceStyle()
      return {
        backgroundChanged: openStyle.backgroundColor !== closedTriggerSurfaceStyle.backgroundColor,
        foregroundChanged: openStyle.color !== closedTriggerSurfaceStyle.color,
        borderWidth: openStyle.borderWidth,
        boxShadow: await readTriggerFocusRing(),
      }
    }).toEqual({
      backgroundChanged: true,
      foregroundChanged: true,
      borderWidth: "0px",
      boxShadow: "none",
    })
    await expect(bob.page.getByRole("button", { name: "Close Inbox" })).toHaveCount(1)
    await expect(mobileSurface.getByRole("button", { name: /^Dismiss / })).toHaveCount(0)
    await expect(mobileSurface).toBeFocused()
    await bob.page.keyboard.press("Tab")
    expect(await mobileSurface.evaluate((element) => (
      element.contains(document.activeElement)
      && document.activeElement !== element
    ))).toBe(true)
    await expect(bob.page.getByTestId(tid.inboxMobileBackdrop)).toHaveCount(0)
    await expect.poll(async () => {
      const current = await surfaceGeometry(bob.page)
      return Math.abs(current.card.bottom - (current.userBar.top - FLOATING_INBOX_GAP_PX))
    }).toBeLessThanOrEqual(1)
    await waitForElementMotion(mobileSurface)
    const geometry = await surfaceGeometry(bob.page)
    expectFramelessInboxContract(geometry)
    expect(geometry.userBar.bottom).toBe(844 - 34)
    expect(geometry.userBar.surfaceBottom).toBe(844 - 34 - 12)
    expect(geometry.userBarOwnsCenter).toBe(true)
    expect(geometry.card.height).toBeLessThanOrEqual(geometry.viewport.height * 0.75 + GEOMETRY_EPSILON)
    expect(geometry.card.height).toBeGreaterThan(560)
    expect(geometry.card.top).toBeGreaterThanOrEqual(20)
    expect(geometry.seam.userBarTopLeft).not.toBe("0px")
    expect(geometry.seam.userBarTopRight).not.toBe("0px")
    expect(geometry.seam.userBarBottomLeft).not.toBe("0px")
    expect(geometry.seam.userBarBottomRight).not.toBe("0px")
    expect(geometry.rootScrollTop).toBe(0)
    const shell = bob.page.locator('[data-slot="community-shell-root"]')
    await expect.poll(() => shell.evaluate(element => {
      const rect = element.getBoundingClientRect()
      return [rect.top, rect.right, rect.bottom, rect.left]
    })).toEqual([20, 374, 810, 18])
    for (const [edge, value, expected] of [
      ["right", 26, [20, 364, 810, 18]],
      ["bottom", 44, [20, 364, 800, 18]],
      ["left", 28, [20, 364, 800, 28]],
    ] as const) {
      await bob.page.evaluate(([edge, value]) => document.documentElement.style.setProperty(`--app-safe-area-${edge}`, `${value}px`), [edge, value] as const)
      await expect.poll(() => shell.evaluate(element => {
        const rect = element.getBoundingClientRect()
        return [rect.top, rect.right, rect.bottom, rect.left]
      })).toEqual([...expected])
    }
    await bob.page.evaluate(() => {
      for (const [edge, value] of [["right", 16], ["bottom", 34], ["left", 18]] as const) {
        document.documentElement.style.setProperty(`--app-safe-area-${edge}`, `${value}px`)
      }
    })
    await bob.page.evaluate(() => {
      document.documentElement.style.setProperty("--alook-keyboard-bottom", "300px")
      document.documentElement.style.setProperty("--alook-keyboard-progress", "max(0px, calc(300px - var(--app-safe-area-bottom)))")
    })
    await expect.poll(async () => {
      const current = await surfaceGeometry(bob.page)
      return Math.abs(current.card.bottom - (544 - FLOATING_INBOX_GAP_PX)) <= GEOMETRY_EPSILON && current.card.top >= 20 - GEOMETRY_EPSILON
        && Math.abs(current.userBar.top - geometry.userBar.top) <= GEOMETRY_EPSILON
        && Math.abs(current.userBar.bottom - 810) <= GEOMETRY_EPSILON
    }).toBe(true)
    await bob.page.evaluate(() => {
      document.documentElement.style.removeProperty("--alook-keyboard-bottom")
      document.documentElement.style.removeProperty("--alook-keyboard-progress")
    })
    await testInfo.attach("user-bar-extension-mobile-390x844", {
      body: await bob.page.screenshot(),
      contentType: "image/png",
    })

    const outsidePoint = {
      x: Math.floor(geometry.viewport.width / 2),
      y: 1,
    }
    const outsideHit = await bob.page.evaluate(({ point, ids }) => {
      const hit = document.elementFromPoint(point.x, point.y)
      const interactive = hit?.closest([
        "button",
        "a[href]",
        "input",
        "select",
        "textarea",
        "[contenteditable='true']",
        "[role='button']",
        "[role='link']",
        "[role='checkbox']",
        "[role='radio']",
        "[role='switch']",
        "[role='tab']",
        "[role='menuitem']",
        "[role='option']",
        "[role='combobox']",
        "[role='listbox']",
        "[role='slider']",
        "[role='spinbutton']",
        "[role='textbox']",
        "[role='searchbox']",
      ].join(","))
      return {
        exists: !!hit,
        insideInbox: !!hit?.closest(`[data-testid='${ids.userBarExtension}']`),
        interactive: !!interactive,
      }
    }, { point: outsidePoint, ids: { userBarExtension: tid.userBarExtension } })
    expect(outsideHit).toEqual({
      exists: true,
      insideInbox: false,
      interactive: false,
    })
    await bob.page.mouse.click(outsidePoint.x, outsidePoint.y)
    await expect(bob.page.getByTestId(tid.userBarExtension)).toHaveCount(0)
    await expect(inboxTrigger).toBeFocused()
    await expect(inboxTrigger).toHaveAttribute("data-variant", "unread")
    await expect(inboxTrigger).toHaveAttribute("aria-label", "Open Inbox, 1 unread")
    await expect(inboxTrigger).toHaveAttribute("aria-pressed", "false")
    await expect(inboxIcon).toHaveAttribute("fill", "none")
    await expect(inboxIcon).not.toHaveClass(/fill-current/)
    await expect.poll(readTriggerSurfaceStyle).toEqual(closedTriggerSurfaceStyle)
    await expect.poll(() => inboxTrigger.evaluate((element) => element.matches(":focus-visible"))).toBe(true)
    await expect.poll(readTriggerFocusRing).toContain("0px 0px 0px 2px")
    await expect.poll(readTriggerFocusRing).not.toBe(closedTriggerFocusRing)
    await expect(bob.page).toHaveURL(new RegExp(`/c/channels/${serverId}$`))
    expect(writes.writes).toEqual([])
    expect(ws.frames).toHaveLength(wsBefore)

    await inboxTrigger.click()
    await inboxTrigger.click()
    await bob.page.mouse.move(0, 0)
    await expect(bob.page.getByTestId(tid.userBarExtension)).toHaveCount(0)
    await expect(inboxTrigger).toBeFocused()
    await expect(inboxTrigger).toHaveAttribute("data-variant", "unread")
    await expect(inboxIcon).toHaveAttribute("fill", "none")
    await expect(inboxIcon).not.toHaveClass(/fill-current/)
    await expect.poll(readTriggerSurfaceStyle).toEqual(closedTriggerSurfaceStyle)
    await expect.poll(() => inboxTrigger.evaluate((element) => element.matches(":focus-visible"))).toBe(false)
    await expect.poll(readTriggerFocusRing).toBe(closedTriggerFocusRing)

    await inboxTrigger.click()
    await bob.page.keyboard.press("Escape")
    await expect(bob.page.getByTestId(tid.userBarExtension)).toHaveCount(0)
    await expect(inboxTrigger).toBeFocused()
    await expect(inboxTrigger).toHaveAttribute("data-variant", "unread")
    await expect.poll(() => inboxTrigger.evaluate((element) => element.matches(":focus-visible"))).toBe(true)
    await expect.poll(readTriggerFocusRing).toContain("0px 0px 0px 2px")
    await expect.poll(readTriggerFocusRing).not.toBe(closedTriggerFocusRing)

    await inboxTrigger.click()
    await bob.page.getByTestId(tid.userSettingsOpen).click()
    await expect(bob.page.getByTestId(tid.userBarExtension)).toHaveCount(0)
    await expect(bob.page.getByTestId(tid.settingsShell)).toHaveCount(1)
    await expect.poll(() => bob.page.getByTestId(tid.settingsShell).evaluate(element => {
      const bounds = element.closest('[data-slot="dialog-content"]')!.getBoundingClientRect()
      return [bounds.top, bounds.right, bounds.bottom, bounds.left]
    })).toEqual([20, 374, 810, 18])
    await expect(inboxTrigger).not.toBeFocused()
    await bob.page.evaluate(() => document.documentElement.style.setProperty("--alook-keyboard-bottom", "300px"))
    await expect.poll(() => bob.page.getByTestId(tid.settingsShell).evaluate(element => {
      const bounds = element.closest('[data-slot="dialog-content"]')!.getBoundingClientRect()
      return [bounds.top, bounds.right, bounds.bottom, bounds.left]
    })).toEqual([20, 374, 544, 18])
    await expect.poll(() => shell.evaluate(element => {
      const bounds = element.getBoundingClientRect()
      return [bounds.top, bounds.right, bounds.bottom, bounds.left]
    })).toEqual([20, 374, 810, 18])
    await bob.page.evaluate(() => document.documentElement.style.removeProperty("--alook-keyboard-bottom"))
    await bob.page.getByTestId(tid.settingsClose).click()

    const avatarButton = bob.page.locator("[data-slot='community-user-bar-base'] button").first()
    const nameButton = bob.page.getByTestId(tid.userBarName)
    const userBarBase = bob.page.locator("[data-slot='community-user-bar-base']")
    const clickBlankUserBarSpace = async () => {
      const point = await userBarBase.evaluate((base) => {
        const rect = base.getBoundingClientRect()
        const candidates = [
          { x: rect.left + 4, y: rect.top + rect.height / 2 },
          { x: rect.right - 4, y: rect.top + rect.height / 2 },
          { x: rect.left + rect.width / 2, y: rect.top + 2 },
        ]
        for (const candidate of candidates) {
          const hit = document.elementFromPoint(candidate.x, candidate.y)
          if (hit && base.contains(hit) && !hit.closest("button")) return candidate
        }
        return null
      })
      expect(point).not.toBeNull()
      await bob.page.mouse.click(point!.x, point!.y)
    }

    await inboxTrigger.click()
    await expect(bob.page.getByTestId(tid.userBarExtension)).toHaveAttribute("data-extension", "inbox")
    await avatarButton.click()
    await expect(bob.page.getByTestId(tid.userBarExtension)).toHaveCount(0)
    await expect(bob.page.getByTestId(tid.profileCard)).toHaveCount(0)

    await inboxTrigger.click()
    await nameButton.click()
    await expect(bob.page.getByTestId(tid.userBarExtension)).toHaveCount(0)
    await expect(bob.page.getByTestId(tid.profileCard)).toHaveCount(0)

    await inboxTrigger.click()
    await clickBlankUserBarSpace()
    await expect(bob.page.getByTestId(tid.userBarExtension)).toHaveCount(0)
    await expect(bob.page.getByTestId(tid.profileCard)).toHaveCount(0)

    await avatarButton.click()
    await expect(bob.page.getByTestId(tid.userBarExtension)).toHaveAttribute("data-extension", "profile")
    await expect(bob.page.getByTestId(tid.userBarExtension)).toHaveAttribute("data-presentation", "slot")
    await expect(bob.page.getByTestId(tid.profileCard)).toHaveCount(1)
    await expect(inboxTrigger).not.toBeFocused()
    const mobileProfileStyle = await bob.page.getByTestId(tid.profileCard).evaluate((card) => {
      const style = getComputedStyle(card)
      const reference = document.createElement("div")
      reference.className = "border border-border/40"
      reference.style.position = "fixed"
      reference.style.visibility = "hidden"
      document.body.appendChild(reference)
      const expectedBorderColor = getComputedStyle(reference).borderTopColor
      reference.remove()
      return {
        topLeft: style.borderTopLeftRadius,
        topRight: style.borderTopRightRadius,
        bottomLeft: style.borderBottomLeftRadius,
        bottomRight: style.borderBottomRightRadius,
        topWidth: style.borderTopWidth,
        rightWidth: style.borderRightWidth,
        bottomWidth: style.borderBottomWidth,
        leftWidth: style.borderLeftWidth,
        topColor: style.borderTopColor,
        expectedBorderColor,
      }
    })
    expect(mobileProfileStyle.bottomLeft).toBe("0px")
    expect(mobileProfileStyle.bottomRight).toBe("0px")
    expect(mobileProfileStyle.topLeft).not.toBe("0px")
    expect(mobileProfileStyle.topRight).not.toBe("0px")
    expect(mobileProfileStyle.topWidth).toBe("1px")
    expect(mobileProfileStyle.rightWidth).toBe("1px")
    expect(mobileProfileStyle.leftWidth).toBe("1px")
    expect(mobileProfileStyle.bottomWidth).toBe("0px")
    expect(mobileProfileStyle.topColor).toBe(mobileProfileStyle.expectedBorderColor)

    await clickBlankUserBarSpace()
    await expect(bob.page.getByTestId(tid.userBarExtension)).toHaveCount(0)
    await nameButton.click()
    await expect(bob.page.getByTestId(tid.userBarExtension)).toHaveAttribute("data-extension", "profile")
    await bob.page.keyboard.press("Escape")
    await expect(bob.page.getByTestId(tid.userBarExtension)).toHaveCount(0)

    await bob.page.setViewportSize({ width: 320, height: 568 })
    await inboxTrigger.click()
    await expect.poll(async () => {
      const current = await surfaceGeometry(bob.page)
      return Math.abs(current.card.bottom - (current.userBar.top - FLOATING_INBOX_GAP_PX))
    }).toBeLessThanOrEqual(1)
    const compact = await surfaceGeometry(bob.page)
    expectFramelessInboxContract(compact)
    expect(compact.card.top).toBeGreaterThanOrEqual(20)
    expect(compact.card.left).toBe(18 + 12)
    expect(compact.card.right).toBe(320 - 16 - 12)
    await inboxTrigger.click()

    expect(writes.writes).toEqual([])
    expect(ws.frames).toHaveLength(wsBefore)

    await bob.page.setViewportSize({ width: 1280, height: 900 })
    await inboxTrigger.click()
    await expect(bob.page.getByTestId(tid.userBarExtension)).toHaveAttribute("data-extension", "inbox")
    await expect(bob.page.getByTestId(tid.userBarExtension)).toHaveAttribute("data-presentation", "popup")
    await avatarButton.click()
    await expect(bob.page.getByTestId(tid.userBarExtension)).toHaveCount(0)
    await expect(bob.page.getByTestId(tid.profileCard)).toHaveCount(0)

    await inboxTrigger.click()
    await nameButton.click()
    await expect(bob.page.getByTestId(tid.userBarExtension)).toHaveCount(0)
    await expect(bob.page.getByTestId(tid.profileCard)).toHaveCount(0)

    await inboxTrigger.click()
    await clickBlankUserBarSpace()
    await expect(bob.page.getByTestId(tid.userBarExtension)).toHaveCount(0)

    await avatarButton.click()
    await expect(bob.page.getByTestId(tid.userBarExtension)).toHaveAttribute("data-extension", "profile")
    await expect(bob.page.getByTestId(tid.userBarExtension)).toHaveAttribute("data-presentation", "popup")
    await expect(bob.page.getByTestId(tid.profileCard)).toHaveCount(1)
    const desktopProfileRadii = await bob.page.getByTestId(tid.profileCard).evaluate((card) => {
      const style = getComputedStyle(card)
      return {
        bottomLeft: style.borderBottomLeftRadius,
        bottomRight: style.borderBottomRightRadius,
      }
    })
    expect(desktopProfileRadii.bottomLeft).not.toBe("0px")
    expect(desktopProfileRadii.bottomRight).not.toBe("0px")
    await avatarButton.click()
    await expect(bob.page.getByTestId(tid.userBarExtension)).toHaveCount(0)

    expect(writes.writes).toEqual([])
    writes.stop()
  })

  test("matches the mobile Composer width, height, and bottom margin", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { seedChannel, seedJoinServer, seedServer } = actors.seed

    const stamp = Date.now()
    const serverId = await seedServer("alice", `User Bar alignment ${stamp}`)
    const channelId = await seedChannel("alice", serverId, `alignment-${stamp}`)
    await seedJoinServer("alice", "bob", serverId)
    const bob = await asUser("bob")

    for (const width of [320, 390]) {
      await bob.page.setViewportSize({ width, height: 844 })
      await gotoAfterUserWsAuth(bob.page, `/c/channels/${serverId}`)
      const viewportMeta = await bob.page.locator('meta[name="viewport"]').getAttribute("content")
      expect(viewportMeta).toMatch(/\bwidth=device-width\b/)
      expect(viewportMeta).toMatch(/\binitial-scale=1\b/)
      expect(viewportMeta).toMatch(/\bmaximum-scale=1\b/)
      expect(viewportMeta).toMatch(/\buser-scalable=no\b/)
      expect(viewportMeta).toMatch(/\bviewport-fit=cover\b/)
      const zoomLock = await bob.page.evaluate(() => {
        const gestureEvent = new Event("gesturestart", { cancelable: true })
        document.dispatchEvent(gestureEvent)
        return {
          rootFontSize: getComputedStyle(document.documentElement).fontSize,
          gesturePrevented: gestureEvent.defaultPrevented,
          visualScale: window.visualViewport?.scale ?? 1,
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
        }
      })
      expect(zoomLock.rootFontSize).toBe("16px")
      expect(zoomLock.gesturePrevented).toBe(true)
      expect(zoomLock.visualScale).toBe(1)
      expect(zoomLock.overflowX).toBeLessThanOrEqual(0)
      await bob.page.evaluate(() => {
        const style = document.documentElement.style
        style.setProperty("--app-safe-area-top", "20px")
        style.setProperty("--app-safe-area-right", "16px")
        style.setProperty("--app-safe-area-bottom", "34px")
        style.setProperty("--app-safe-area-left", "18px")
      })
      const userBarBox = await bob.page
        .locator("[data-slot='community-user-bar-base']")
        .boundingBox()
      expect(userBarBox).not.toBeNull()

      await gotoAfterUserWsAuth(bob.page, `/c/channels/${serverId}/${channelId}`)
      await bob.page.evaluate(() => {
        const style = document.documentElement.style
        style.setProperty("--app-safe-area-top", "20px")
        style.setProperty("--app-safe-area-right", "16px")
        style.setProperty("--app-safe-area-bottom", "34px")
        style.setProperty("--app-safe-area-left", "18px")
      })
      const composer = bob.page
        .getByTestId(tid.channelComposerShell)
        .locator("[data-slot='community-composer-base']")
      await expect(composer).toBeVisible()
      await composerEditable(bob.page).click()
      const focusedViewport = await bob.page.evaluate(() => ({
        visualScale: window.visualViewport?.scale ?? 1,
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
      }))
      expect(focusedViewport.visualScale).toBe(1)
      expect(focusedViewport.overflowX).toBeLessThanOrEqual(0)
      const composerBox = await composer.boundingBox()
      expect(composerBox).not.toBeNull()

      expect(Math.abs(userBarBox!.x - composerBox!.x)).toBeLessThanOrEqual(1)
      expect(Math.abs(userBarBox!.width - composerBox!.width)).toBeLessThanOrEqual(1)
      expect(Math.abs(userBarBox!.height - composerBox!.height)).toBeLessThanOrEqual(1)
      expect(Math.abs(userBarBox!.y - composerBox!.y)).toBeLessThanOrEqual(1)
      expect(userBarBox!.x).toBe(18 + 12)
      expect(userBarBox!.x + userBarBox!.width).toBe(width - 16 - 12)
      expect(userBarBox!.height).toBe(48)
      expect(Math.abs(844 - userBarBox!.y - userBarBox!.height)).toBe(34 + 12)
    }
  })

  test("preserves Marked tab, scroll, and request ownership across 639↔640", async ({ caseActors }, testInfo) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { seedChannel, seedJoinServer, seedMark, seedMessage, seedServer } = actors.seed

    const stamp = Date.now()
    const serverId = await seedServer("alice", `Inbox continuity ${stamp}`)
    const channelId = await seedChannel("alice", serverId, `continuity-${stamp}`)
    const emptyServerId = await seedServer("alice", `Inbox continuity empty ${stamp}`)
    await removeServerChannels(emptyServerId, actors.sessionCookie)
    await seedJoinServer("alice", "bob", serverId)
    await seedJoinServer("alice", "bob", emptyServerId)
    for (let index = 0; index < 14; index += 1) {
      const messageId = await seedMessage("alice", channelId, `Marked ${stamp} ${index}`)
      await seedMark("bob", channelId, messageId)
    }

    const bob = await asUser("bob")
    let heldFirstAuthOk = false
    const ws = await proxyCommunityWebSockets(bob.context, {
      decideConnectionFrame: (frame) => {
        if (frame.type !== "auth.ok" || heldFirstAuthOk) return "forward"
        heldFirstAuthOk = true
        return "hold"
      },
    })
    const inboxGets: string[] = []
    const completedInboxGets: string[] = []
    const eagerInboxPaths = [
      "/api/community/users/me/attention",
    ]
    bob.page.on("request", (request) => {
      const path = new URL(request.url()).pathname
      if (request.method() === "GET" && eagerInboxPaths.includes(path)) {
        inboxGets.push(path)
      }
    })
    bob.page.on("requestfinished", (request) => {
      const path = new URL(request.url()).pathname
      if (request.method() === "GET" && eagerInboxPaths.includes(path)) {
        completedInboxGets.push(path)
      }
    })
    await bob.page.setViewportSize({ width: 390, height: 844 })
    await bob.page.goto(`/c/channels/${emptyServerId}`, { waitUntil: "commit" })
    await expect.poll(() => eagerInboxPaths.every((path) => (
      completedInboxGets.filter((completed) => completed === path).length >= 1
    )), { timeout: 30_000 }).toBe(true)
    await expect.poll(ws.heldConnectionCount).toBe(1)
    expect(ws.releaseHeldConnections((frame) => frame.type === "auth.ok")).toBe(1)
    const writes = observeWrites(bob.page)
    const wsBefore = ws.frames.length

    await bob.page.getByTestId(tid.inboxTrigger).click()
    const collapsedCard = bob.page.getByTestId(tid.inboxUnreadCard(channelId))
    await expect(collapsedCard).toBeVisible()
    await waitForElementMotion(collapsedCard)
    await expectPaintedInboxCardSurface(collapsedCard)
    await bob.page.getByRole("tab", { name: "Marked" }).click()
    const markedScroll = bob.page.getByTestId(tid.inboxTabScroll("marked"))
    await expect(markedScroll.getByText(`Marked ${stamp} 13`, { exact: true })).toBeVisible()
    await waitForElementMotion(markedScroll)
    const activeMarkedCard = markedScroll.locator('[data-deck-slot="0"]').getByRole("article")
    await expectSeamlessInboxCard(activeMarkedCard)
    await expect(markedScroll.getByTestId(tid.inboxDeckDots)).toHaveAttribute("aria-label", /^Marked card 1 of /)
    await bob.page.setViewportSize({ width: 639, height: 844 })
    await waitForElementMotion(markedScroll)
    await markedScroll.getByTestId(tid.inboxDeckNext).click()
    await expect(markedScroll.getByTestId(tid.inboxDeckDots)).toHaveAttribute("aria-label", /^Marked card 2 of /)
    const getsBeforeResize = inboxGets.length

    await bob.page.setViewportSize({ width: 640, height: 844 })
    await expect(bob.page.getByTestId(tid.userBarExtension)).toBeVisible()
    await expect(bob.page.getByTestId(tid.userBarExtension)).toHaveAttribute("data-extension", "inbox")
    await expect(bob.page.locator("[data-slot='popover-content']")).toHaveCount(1)
    await expect(bob.page.getByRole("tab", { name: "Marked" })).toHaveAttribute("aria-selected", "true")
    const desktopScroll = bob.page.getByTestId(tid.inboxTabScroll("marked"))
    await waitForElementMotion(desktopScroll)
    await expect(desktopScroll.locator('[data-deck-slot="0"]').getByRole("article")).toBeVisible()

    await bob.page.setViewportSize({ width: 639, height: 844 })
    await expect(bob.page.getByTestId(tid.userBarExtension)).toBeVisible()
    await expect(bob.page.getByRole("tab", { name: "Marked" })).toHaveAttribute("aria-selected", "true")
    const mobileScroll = bob.page.getByTestId(tid.inboxTabScroll("marked"))
    await waitForElementMotion(mobileScroll)
    await expect(mobileScroll.locator('[data-deck-slot="0"]').getByRole("article")).toBeVisible()

    await bob.page.setViewportSize({ width: 1280, height: 900 })
    const desktopContent = bob.page.getByTestId(tid.userBarExtension)
    await expect(desktopContent).toBeVisible()
    await expect.poll(async () => (await desktopContent.boundingBox())?.width ?? 0)
      .toBeCloseTo(456, 0)
    const desktopBox = await desktopContent.boundingBox()
    const desktopBaseBox = await bob.page.locator("[data-slot='community-user-bar-base']").boundingBox()
    expect(desktopBaseBox).not.toBeNull()
    expect(desktopBox!.width).toBeCloseTo(456, 0)
    expect(desktopBox!.y + desktopBox!.height).toBeLessThan(desktopBaseBox!.y)
    await expect(desktopContent).toHaveAttribute("data-presentation", "popup")
    await expect(bob.page.getByTestId(tid.inboxMobileBackdrop)).toHaveCount(0)
    await expect(bob.page.getByRole("tab", { name: "Marked" })).toHaveAttribute("aria-selected", "true")
    await testInfo.attach("user-bar-extension-desktop-1280x900", {
      body: await bob.page.screenshot(),
      contentType: "image/png",
    })

    expect(inboxGets).toHaveLength(getsBeforeResize)
    expect(writes.writes).toEqual([])
    expect(ws.frames).toHaveLength(wsBefore)
    writes.stop()
  })

  test("keeps expanded-viewport Inbox above the native keyboard without jumping and preserves Sonner toast surface on press", async ({ caseActors }, testInfo) => {
    const actors = await caseActors(["alice", "bob"])
    const stamp = Date.now()
    const serverId = await actors.seed.seedServer("alice", `Tablet Inbox ${stamp}`)
    const landingId = await actors.seed.seedChannel("alice", serverId, `landing-${stamp}`)
    const unreadId = await actors.seed.seedChannel("alice", serverId, `unread-${stamp}`)
    await actors.seed.seedJoinServer("alice", "bob", serverId)
    for (let i = 1; i <= 4; i++) {
      await actors.seed.seedMessage("alice", unreadId, `Tablet unread line ${stamp} #${i}`)
    }
    await actors.seed.seedMessage("alice", landingId, `Pin target ${stamp}`)

    const bob = await actors.asUser("bob", { viewport: { width: 951, height: 669 } })
    await installInputCapability(bob.page, false)
    await gotoAfterUserWsAuth(bob.page, `/c/channels/${serverId}/${landingId}`)
    await ignoreNextDevToolsPointerCapture(bob.page)
    await expect(bob.page.getByText(`Pin target ${stamp}`, { exact: true })).toBeVisible()

    // Simulate native mobile WebView full-window geometry before keyboard opens.
    await bob.page.evaluate(() => {
      const root = document.documentElement
      root.dataset.alookNativeResize = "true"
      root.style.setProperty("--app-safe-area-top", "10px")
      root.style.setProperty("--app-safe-area-bottom", "20px")
      root.style.setProperty("--app-native-window-height", "669px")
      root.style.setProperty("--app-native-window-safe-bottom", "20px")
      window.dispatchEvent(new Event("resize"))
    })

    const trigger = bob.page.getByTestId(tid.inboxTrigger)
    await expect(trigger).toBeVisible()
    await trigger.click()
    const card = bob.page.getByTestId(tid.userBarExtension)
    await expect(card).toBeVisible()
    await expect(card).toHaveAttribute("data-presentation", "popup")
    await waitForElementMotion(card)

    const before = await card.evaluate((el, userBarId) => {
      const userBar = document.querySelector<HTMLElement>(`[data-testid="${userBarId}"] [data-slot="community-user-bar-base"]`)!
      const c = el.getBoundingClientRect()
      const u = userBar.getBoundingClientRect()
      return {
        card: { left: c.left, top: c.top, bottom: c.bottom, width: c.width, height: c.height },
        userBar: { left: u.left, top: u.top, bottom: u.bottom },
      }
    }, tid.userBar)
    expect(Math.abs(before.card.left - before.userBar.left)).toBeLessThanOrEqual(4)
    expect(before.card.top).toBeGreaterThanOrEqual(10 - GEOMETRY_EPSILON)
    expect(before.card.bottom).toBeLessThanOrEqual(before.userBar.top + GEOMETRY_EPSILON)

    const replyInput = bob.page.getByTestId(tid.inboxReplyInput(unreadId)).locator('[contenteditable="true"]')
    await expect(replyInput).toBeVisible()
    await replyInput.click()
    await expect(replyInput).toBeFocused()
    await testInfo.attach("inbox-expanded-951x669-before-keyboard", {
      body: await bob.page.screenshot(),
      contentType: "image/png",
    })

    // Simulate native keyboard resizing WebView to 951x410 while UserBar stays at full-window bottom.
    await bob.page.setViewportSize({ width: 951, height: 410 })
    await bob.page.evaluate(() => {
      const root = document.documentElement
      root.style.setProperty("--app-safe-area-bottom", "0px")
      window.dispatchEvent(new Event("resize"))
    })

    await expect.poll(async () => {
      return card.evaluate((el, ids) => {
        const bounds = document.querySelector<HTMLElement>('[data-slot="app-safe-bounds"]')!.getBoundingClientRect()
        const scroll = document.querySelector<HTMLElement>(`[data-testid="${ids.scroll}"]`)!.getBoundingClientRect()
        const input = document.querySelector<HTMLElement>(`[data-testid="${ids.input}"]`)!
        const composer = input.closest<HTMLElement>('[data-slot="inbox-reply-composer"]')!.getBoundingClientRect()
        const send = document.querySelector<HTMLElement>(`[data-testid="${ids.send}"]`)!.getBoundingClientRect()
        const c = el.getBoundingClientRect()
        return bounds.top === 10
          && bounds.bottom === 410
          && document.documentElement.scrollTop === 0
          && c.top >= bounds.top - 0.5
          && c.bottom <= bounds.bottom + 0.5
          && composer.top >= scroll.top - 0.5
          && composer.bottom <= scroll.bottom + 0.5
          && send.top >= scroll.top - 0.5
          && send.bottom <= scroll.bottom + 0.5
      }, {
        scroll: tid.inboxTabScroll("unreads"),
        input: tid.inboxReplyInput(unreadId),
        send: tid.inboxReplySend(unreadId),
      })
    }).toBe(true)

    const after = await card.evaluate((el, ids) => {
      const bounds = document.querySelector<HTMLElement>('[data-slot="app-safe-bounds"]')!.getBoundingClientRect()
      const scroll = document.querySelector<HTMLElement>(`[data-testid="${ids.scroll}"]`)!.getBoundingClientRect()
      const input = document.querySelector<HTMLElement>(`[data-testid="${ids.input}"]`)!
      const composer = input.closest<HTMLElement>('[data-slot="inbox-reply-composer"]')!.getBoundingClientRect()
      const send = document.querySelector<HTMLElement>(`[data-testid="${ids.send}"]`)!.getBoundingClientRect()
      const c = el.getBoundingClientRect()
      return {
        docScrollTop: document.documentElement.scrollTop,
        card: { left: c.left, top: c.top, bottom: c.bottom, height: c.height },
        bounds: { top: bounds.top, bottom: bounds.bottom },
        scroll: { top: scroll.top, bottom: scroll.bottom },
        composer: { top: composer.top, bottom: composer.bottom, height: composer.height },
        send: { top: send.top, bottom: send.bottom, height: send.height },
      }
    }, {
      scroll: tid.inboxTabScroll("unreads"),
      input: tid.inboxReplyInput(unreadId),
      send: tid.inboxReplySend(unreadId),
    })
    expect(after.docScrollTop).toBe(0)
    expect(Math.abs(after.card.left - before.card.left)).toBeLessThanOrEqual(4)
    expect(after.card.top).toBeGreaterThanOrEqual(after.bounds.top - GEOMETRY_EPSILON)
    expect(after.card.bottom).toBeLessThanOrEqual(after.bounds.bottom + GEOMETRY_EPSILON)
    expect(after.composer.height).toBeGreaterThanOrEqual(44)
    expect(after.composer.top).toBeGreaterThanOrEqual(after.scroll.top - GEOMETRY_EPSILON)
    expect(after.composer.bottom).toBeLessThanOrEqual(after.scroll.bottom + GEOMETRY_EPSILON)
    expect(after.composer.bottom).toBeLessThanOrEqual(after.card.bottom + GEOMETRY_EPSILON)
    expect(after.composer.bottom).toBeLessThanOrEqual(410 + GEOMETRY_EPSILON)
    expect(after.send.top).toBeGreaterThanOrEqual(after.scroll.top - GEOMETRY_EPSILON)
    expect(after.send.bottom).toBeLessThanOrEqual(after.scroll.bottom + GEOMETRY_EPSILON)
    expect(after.send.bottom).toBeLessThanOrEqual(410 + GEOMETRY_EPSILON)
    await testInfo.attach("inbox-expanded-951x410-keyboard-open", {
      body: await bob.page.screenshot(),
      contentType: "image/png",
    })

    const replyText = `Inline keyboard reply ${stamp}`
    const replyPost = bob.page.waitForResponse((response) => (
      response.request().method() === "POST"
      && response.url().includes(`/api/community/channels/${unreadId}/messages`)
    ))
    await replyInput.fill(replyText)
    await bob.page.getByTestId(tid.inboxReplySend(unreadId)).click()
    expect((await replyPost).status()).toBe(201)
    await expect(bob.page.getByTestId(tid.inboxUnreadCard(unreadId))).toHaveCount(0)

    // Dismiss the native keyboard while Inbox remains open and verify it returns cleanly above UserBar.
    await bob.page.setViewportSize({ width: 951, height: 669 })
    await bob.page.evaluate(() => {
      const root = document.documentElement
      root.style.setProperty("--app-safe-area-bottom", "20px")
      window.dispatchEvent(new Event("resize"))
    })
    await expect.poll(async () => {
      return card.evaluate((el, userBarId) => {
        const bounds = document.querySelector<HTMLElement>('[data-slot="app-safe-bounds"]')!.getBoundingClientRect()
        const userBar = document.querySelector<HTMLElement>(`[data-testid="${userBarId}"] [data-slot="community-user-bar-base"]`)!.getBoundingClientRect()
        const c = el.getBoundingClientRect()
        return bounds.bottom === 649
          && c.top >= 10 - 1
          && c.bottom >= userBar.top - 24
          && c.bottom <= userBar.top + 0.01
      }, tid.userBar)
    }).toBe(true)
    await waitForElementMotion(card)
    const restored = await card.evaluate((el, userBarId) => {
      const userBar = document.querySelector<HTMLElement>(`[data-testid="${userBarId}"] [data-slot="community-user-bar-base"]`)!.getBoundingClientRect()
      const c = el.getBoundingClientRect()
      return {
        card: { left: c.left, top: c.top, bottom: c.bottom, height: c.height },
        userBar: { left: userBar.left, top: userBar.top, bottom: userBar.bottom },
      }
    }, tid.userBar)
    expect(Math.abs(restored.card.left - before.card.left)).toBeLessThanOrEqual(4)
    expect(restored.card.top).toBeGreaterThanOrEqual(10 - GEOMETRY_EPSILON)
    expect(restored.card.bottom).toBeLessThanOrEqual(restored.userBar.top + GEOMETRY_EPSILON)
    await testInfo.attach("inbox-expanded-951x669-after-keyboard-close", {
      body: await bob.page.screenshot(),
      contentType: "image/png",
    })

    await bob.page.keyboard.press("Escape")
    await expect(card).toHaveCount(0)

    // Verify clicking/pressing a real Sonner toast does not stretch its ::before sticker face.
    await bob.page.evaluate(() => {
      const root = document.documentElement
      delete root.dataset.alookNativeResize
      root.style.removeProperty("--app-safe-area-top")
      root.style.removeProperty("--app-safe-area-bottom")
      root.style.removeProperty("--app-native-window-height")
      root.style.removeProperty("--app-native-window-safe-bottom")
      window.dispatchEvent(new Event("resize"))
    })
    await bob.context.grantPermissions(["clipboard-write"])
    const pinMessage = bob.page.getByText(`Pin target ${stamp}`, { exact: true })
    await pinMessage.click({ button: "right" })
    await bob.page.getByRole("menuitem", { name: "Copy Text" }).click()
    const sonnerToast = bob.page.locator('[data-sonner-toast][data-styled="true"]').first()
    await expect(sonnerToast).toBeVisible()
    const toastBox = await sonnerToast.boundingBox()
    expect(toastBox).not.toBeNull()
    await bob.page.mouse.move(toastBox!.x + toastBox!.width / 2, toastBox!.y + toastBox!.height / 2)
    await bob.page.mouse.down()
    await expect(sonnerToast).toHaveAttribute("data-swiping", "true")
    const pseudoState = await sonnerToast.evaluate((el) => {
      const rect = el.getBoundingClientRect()
      const beforeStyle = getComputedStyle(el, "::before")
      const afterStyle = getComputedStyle(el, "::after")
      return {
        toastHeight: Math.round(rect.height),
        beforeTransform: beforeStyle.transform,
        afterTransform: afterStyle.transform,
        beforeHeight: Math.round(parseFloat(beforeStyle.height)),
        afterHeight: Math.round(parseFloat(afterStyle.height)),
      }
    })
    expect(pseudoState.beforeTransform).toBe("none")
    expect(pseudoState.afterTransform).toBe("none")
    expect(Math.abs(pseudoState.beforeHeight - pseudoState.toastHeight)).toBeLessThanOrEqual(1)
    expect(Math.abs(pseudoState.afterHeight - pseudoState.toastHeight)).toBeLessThanOrEqual(1)
    await testInfo.attach("sonner-toast-pressed", {
      body: await bob.page.screenshot(),
      contentType: "image/png",
    })
    await bob.page.mouse.up()
  })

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
      expect(Math.abs(legacyBefore.card!.bottom - (legacyBefore.userBarBase!.top - FLOATING_INBOX_GAP_PX))).toBeLessThanOrEqual(GEOMETRY_EPSILON)
      expect(Math.abs(legacyBefore.userBar!.bottom - legacyBefore.userBarBase!.top - 52)).toBeLessThanOrEqual(GEOMETRY_EPSILON)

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

      // 2) Legacy inset bridge close -> exact restore floating 8px above 52px UserBar (750px)
      await bob.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
      await keyboard.waitForState("closed")
      await expect.poll(async () => {
        const g = await readGeometry()
        return Math.abs(g.card!.bottom - (g.userBarBase!.top - FLOATING_INBOX_GAP_PX)) <= GEOMETRY_EPSILON
          && Math.abs(g.card!.bottom - (758 - FLOATING_INBOX_GAP_PX)) <= GEOMETRY_EPSILON
      }).toBe(true)
      const legacyClosed = await readGeometry()
      expect(legacyClosed.keyboardExpanded).toBeNull()
      expect(legacyClosed.unreadCard!.top).toBeGreaterThan(59 + 40)

      // 3) Native resize / constrained 390x480 viewport (no --alook-keyboard-progress):
      //    52px UserBar + 8px floating gap keeps bottom at 420px and top >= 59px unclipped.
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
        return g.card!.height <= 361 + GEOMETRY_EPSILON
          && g.card!.top >= 59 - GEOMETRY_EPSILON
          && Math.abs(g.card!.bottom - (428 - FLOATING_INBOX_GAP_PX)) <= GEOMETRY_EPSILON
          && Math.abs(g.userBarBase!.top - 428) <= GEOMETRY_EPSILON
          && Math.abs(g.userBar!.bottom - 480) <= GEOMETRY_EPSILON
          && g.composer!.top >= g.scroll!.top - GEOMETRY_EPSILON
          && g.composer!.bottom <= g.scroll!.bottom + GEOMETRY_EPSILON
          && g.send!.top >= g.scroll!.top - GEOMETRY_EPSILON
          && g.send!.bottom <= g.scroll!.bottom + GEOMETRY_EPSILON
      }).toBe(true)
      const resizeOpen = await readGeometry()
      expect(resizeOpen.unreadCard!.top).toBeGreaterThanOrEqual(59 - GEOMETRY_EPSILON)
      expect(resizeOpen.unreadCard!.top).toBeLessThanOrEqual(59 + 16)
      expect(resizeOpen.unreadCard!.height).toBeGreaterThanOrEqual(285)
      await testInfo.attach("native-iphone-52px-resize-open", {
        body: await bob.page.screenshot(),
        contentType: "image/png",
      })

      // 4) Restore full height 390x844 -> exact restore floating 8px above 52px UserBar (764px, card height <= 75% of 844px)
      await bob.page.setViewportSize({ width: 390, height: 844 })
      await bob.page.evaluate(() => {
        document.documentElement.style.setProperty("--app-safe-area-bottom", "20px")
        window.dispatchEvent(new Event("resize"))
      })
      await expect.poll(async () => {
        const g = await readGeometry()
        return g.card!.height <= 844 * 0.75 + GEOMETRY_EPSILON
          && g.card!.height > 560
          && Math.abs(g.card!.bottom - (772 - FLOATING_INBOX_GAP_PX)) <= GEOMETRY_EPSILON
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
    await expect.poll(() => markedViewport.evaluate((el) => el.scrollTop)).toBeGreaterThanOrEqual(savedMarkedTop - 4)

    // Switch back to Unreads for outside-link tap and swipe-down checks
    await mobileBob.page.getByRole("tab", { name: "Unreads" }).click()
    await expect(mobileBob.page.getByTestId(tid.inboxUnreadDeck)).toBeVisible()

    // Tapping a visible channel row behind mobile Inbox dismisses Inbox WITHOUT navigating into that channel
    const mobileOutsideChannel = mobileBob.page.getByTestId(tid.channelRow(homeId))
    await expect(mobileOutsideChannel).toBeVisible()
    const mobileOutsideBox = await mobileOutsideChannel.boundingBox()
    expect(mobileOutsideBox).not.toBeNull()
    await mobileBob.page.touchscreen.tap(
      mobileOutsideBox!.x + mobileOutsideBox!.width / 2,
      mobileOutsideBox!.y + mobileOutsideBox!.height / 2,
    )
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
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x, y: startY, id: 1 }],
      })
      for (let step = 1; step <= 6; step += 1) {
        const y = startY + ((endY - startY) * step) / 6
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x, y, id: 1 }],
        })
      }
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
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
