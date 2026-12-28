import { expect, test } from "./_fixtures/case-fixture"
import {
  gotoAfterUserWsAuth,
  ignoreNextDevToolsPointerCapture,
  installInputCapability,
} from "./_fixtures/actions"
import { tid } from "./_fixtures/testids"
import { CURRENT_COMMUNITY_FIXTURE_HEADERS } from "./_fixtures/business-contract"

const DESKTOP_VIEWPORT = { width: 1440, height: 900 }
const MOBILE_VIEWPORT = { width: 390, height: 844 }

// Valid minimal 1x1 red/blue PNG buffers for real image attachment uploads
const PNG_RED_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
const PNG_BLUE_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
// Valid minimal 4x4 baseline JPEG for attachment thumbnail uploads
const JPEG_THUMB_BASE64 =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAEAAQDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDKooor9ePzQ//Z"

test.describe("Slice 2: navigation, Spotlight, overlay primitives, Lightbox gestures, and text scale", () => {
  test("Spotlight opens via ServerRail and Cmd+K, supports fuzzy matching, dims focus ring on arrows, restores focus on Esc, and navigates (#1783)", async ({ caseActors }) => {
    test.setTimeout(90_000)
    const actors = await caseActors(["alice", "bob"])
    const { seedServer, seedJoinServer, seedChannel } = actors.seed

    const serverId = await seedServer("alice", `SpotlightLab ${Date.now().toString(36)}`)
    await seedJoinServer("alice", "bob", serverId)
    const startChannelId = await seedChannel("alice", serverId, "start-room")
    const targetChannelId = await seedChannel("alice", serverId, "design-crit")

    const { page } = await actors.asUser("alice")
    await page.setViewportSize(DESKTOP_VIEWPORT)
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${startChannelId}`)
    await ignoreNextDevToolsPointerCapture(page)

    // 1. Open Spotlight via ServerRail trigger button
    const railTrigger = page.getByTestId(tid.serverRailQuickSwitcher)
    await expect(railTrigger).toBeVisible({ timeout: 15_000 })
    await railTrigger.click()

    const dialog = page.locator('[data-slot="quick-switcher-dialog"]')
    await expect(dialog).toBeVisible({ timeout: 10_000 })
    const combobox = dialog.getByRole("combobox", { name: "Jump to server, channel, or conversation" })
    const searchWell = dialog.locator('[data-slot="quick-switcher-search-well"]')
    await expect(combobox).toBeFocused()
    await expect(searchWell).toHaveAttribute("data-focused", "true")

    // 2. Ordered subsequence fuzzy search ("dcrt" -> "design-crit") and focus-ring transition on ArrowDown/typing
    await combobox.fill("dcrt")
    const targetOption = dialog.getByRole("option", { name: /design-crit/i }).first()
    await expect(targetOption).toBeVisible({ timeout: 10_000 })

    await page.keyboard.press("ArrowDown")
    await expect(searchWell).not.toHaveAttribute("data-focused")
    await combobox.pressSequentially(" ")
    await expect(searchWell).toHaveAttribute("data-focused", "true")

    // 3. Keyboard Escape closes Spotlight and restores focus to the trigger (#1783)
    await page.keyboard.press("Escape")
    await expect(dialog).toBeHidden({ timeout: 10_000 })
    await expect(railTrigger).toBeFocused({ timeout: 5_000 })

    // 4. Open via Cmd/Ctrl+K shortcut, fuzzy filter, and jump via Enter
    await page.keyboard.press("ControlOrMeta+k")
    await expect(dialog).toBeVisible({ timeout: 10_000 })
    await expect(combobox).toBeFocused()
    await combobox.fill("dcrt")
    await expect(dialog.getByRole("option", { name: /design-crit/i }).first()).toBeVisible({ timeout: 10_000 })
    await page.keyboard.press("Enter")
    await page.waitForURL(new RegExp(`/c/channels/${serverId}/${targetChannelId}(\\?|$)`), {
      timeout: 20_000,
      waitUntil: "commit",
    })
    await expect(dialog).toBeHidden()
  })

  test("Spotlight orders default rows by MRU visit footprint without grouping and scrolls smoothly on touch mobile", async ({ caseActors }, testInfo) => {
    test.setTimeout(90_000)
    const actors = await caseActors(["alice"])
    const { seedServer, seedChannel } = actors.seed

    const serverId = await seedServer("alice", `MobileSpot ${Date.now().toString(36)}`)
    const channels: Array<{ id: string; name: string }> = []
    for (let i = 1; i <= 10; i += 1) {
      const name = `room-${String(i).padStart(2, "0")}`
      const id = await seedChannel("alice", serverId, name)
      channels.push({ id, name })
    }

    const { page } = await actors.asUser("alice", {
      viewport: MOBILE_VIEWPORT,
      hasTouch: true,
      isMobile: true,
    })
    await installInputCapability(page, false)

    // Visit room-02 -> room-07 -> room-04 in order to build an explicit MRU footprint.
    // Wait for each channel to commit its route (`commitCommunityChannelRoute`) so
    // fast WS auth does not navigate away before `community:recentRoutes:` is written.
    for (const [index, channel] of [channels[1]!, channels[6]!, channels[3]!].entries()) {
      const targetPath = `/c/channels/${serverId}/${channel.id}`
      await gotoAfterUserWsAuth(page, targetPath)
      if (index === 0) await ignoreNextDevToolsPointerCapture(page)
      await expect(page.getByTestId(tid.messageScroller)).toBeVisible({ timeout: 15_000 })
      await expect.poll(async () => page.evaluate((expectedPath) => {
        for (let i = 0; i < window.localStorage.length; i += 1) {
          const key = window.localStorage.key(i)
          if (!key?.startsWith("community:recentRoutes:")) continue
          try {
            const parsed = JSON.parse(window.localStorage.getItem(key) ?? "[]") as unknown
            if (Array.isArray(parsed) && parsed[0] === expectedPath) return true
          } catch {}
        }
        return false
      }, targetPath), { timeout: 10_000 }).toBe(true)
    }

    // Return to server channel list on mobile so the ServerRail Spotlight trigger is visible.
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}`)
    const railTrigger = page.getByTestId(tid.serverRailQuickSwitcher)
    await expect(railTrigger).toBeVisible({ timeout: 15_000 })
    await railTrigger.tap()

    const dialog = page.locator('[data-slot="quick-switcher-dialog"]')
    await expect(dialog).toBeVisible({ timeout: 10_000 })

    // 1. Flat self-contained rows: zero section group headers; top 3 rows match exact MRU visit order.
    await expect(dialog.getByRole("group")).toHaveCount(0)
    const options = dialog.getByRole("option")
    await expect(options.nth(0)).toContainText("room-04", { timeout: 10_000 })
    await expect(options.nth(1)).toContainText("room-07")
    await expect(options.nth(2)).toContainText("room-02")
    await expect(options.nth(0).locator('[data-slot="quick-switcher-kind-tag"]')).toHaveText("Channel")

    // Verify centered drop-in settles symmetrically inside the 390px mobile viewport without horizontal clipping.
    await expect.poll(async () => {
      const rect = await dialog.boundingBox()
      if (!rect) return false
      return rect.x >= 12 && rect.x + rect.width <= MOBILE_VIEWPORT.width - 12
    }).toBe(true)

    await testInfo.attach("spotlight-mobile-flat-footprint", {
      body: await page.screenshot(),
      contentType: "image/png",
    })

    // 2. Real vertical touch scroll inside the results viewport must NOT be prevented by Drawer swipe capture.
    const viewport = dialog.locator('[data-slot="scroll-area-viewport"]')
    await expect.poll(async () => viewport.evaluate((el) => el.scrollHeight > el.clientHeight + 20)).toBe(true)

    const box = await viewport.boundingBox()
    expect(box).toBeTruthy()
    const cx = Math.round(box!.x + box!.width / 2)
    const startY = Math.round(box!.y + box!.height * 0.78)
    const endY = Math.round(box!.y + box!.height * 0.22)

    const cdp = await page.context().newCDPSession(page)
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: cx, y: startY, id: 1 }],
    })
    for (let step = 1; step <= 8; step += 1) {
      const y = Math.round(startY + ((endY - startY) * step) / 8)
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: cx, y, id: 1 }],
      })
    }
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    })
    await cdp.detach()

    await expect.poll(async () => viewport.evaluate((el) => el.scrollTop), { timeout: 5_000 }).toBeGreaterThan(20)
    await expect(dialog).toBeVisible()
  })

  test("category collapse state persists across reload (#1792)", async ({ caseActors }) => {
    test.setTimeout(90_000)
    const actors = await caseActors(["alice"])
    const { seedServer, seedCategory, seedChannel } = actors.seed

    const serverId = await seedServer("alice", `CollapseLab ${Date.now().toString(36)}`)
    const categoryName = "Design Ops"
    const categoryId = await seedCategory("alice", serverId, categoryName)
    const nestedChannelId = await seedChannel("alice", serverId, "hidden-notes", "text", categoryId)
    const visibleChannelId = await seedChannel("alice", serverId, "always-open")

    const { page } = await actors.asUser("alice")
    await page.setViewportSize(DESKTOP_VIEWPORT)
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${visibleChannelId}`)
    await ignoreNextDevToolsPointerCapture(page)

    const nestedRow = page.getByTestId(tid.channelRow(nestedChannelId))
    await expect(nestedRow).toBeVisible({ timeout: 15_000 })

    const catToggle = page.getByRole("button", { name: categoryName, exact: true })
    await expect(catToggle).toHaveAttribute("aria-expanded", "true")
    await catToggle.click()
    await expect(catToggle).toHaveAttribute("aria-expanded", "false")
    await expect(nestedRow).toBeHidden()

    // Reload and verify collapsed state persisted in account-scoped localStorage
    await page.reload({ waitUntil: "commit" })
    const reloadedToggle = page.getByRole("button", { name: categoryName, exact: true })
    await expect(reloadedToggle).toBeVisible({ timeout: 20_000 })
    await expect(reloadedToggle).toHaveAttribute("aria-expanded", "false")
    await expect(page.getByTestId(tid.channelRow(nestedChannelId))).toBeHidden()

    // Expand again and confirm channel reappears
    await reloadedToggle.click()
    await expect(reloadedToggle).toHaveAttribute("aria-expanded", "true")
    await expect(page.getByTestId(tid.channelRow(nestedChannelId))).toBeVisible()
  })

  test("Sheet, DropdownMenu, and ConfirmDialog primitives open, cancel, and confirm cleanly (#1776)", async ({ caseActors }) => {
    test.setTimeout(90_000)
    const actors = await caseActors(["alice", "bob"])
    const { seedServer, seedJoinServer, seedChannel, seedFriendship } = actors.seed

    const serverId = await seedServer("alice", `PrimitivesLab ${Date.now().toString(36)}`)
    await seedJoinServer("alice", "bob", serverId)
    const channelId = await seedChannel("alice", serverId, "overlay-room")
    await seedFriendship("alice", "bob", actors.userId("bob"))

    const { page } = await actors.asUser("alice")
    await page.setViewportSize(DESKTOP_VIEWPORT)
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)
    await ignoreNextDevToolsPointerCapture(page)

    // 1. Member list Sheet opens and dismisses via Escape
    const memberToggle = page.locator('header button[aria-label="Member list"]:visible').first()
    await expect(memberToggle).toBeVisible({ timeout: 15_000 })
    await memberToggle.click()
    const memberRow = page.getByTestId(tid.memberRow(actors.userId("bob"))).first()
    await expect(memberRow).toBeVisible({ timeout: 10_000 })
    await page.keyboard.press("Escape")
    await expect(memberRow).toBeHidden({ timeout: 10_000 })

    // 2. Friends DropdownMenu + ConfirmDialog cancel & confirm flow
    await gotoAfterUserWsAuth(page, "/c/me/friends")
    await ignoreNextDevToolsPointerCapture(page)
    const bobLabel = actors.userName("bob")
    const friendMenuBtn = page.getByRole("button", { name: new RegExp(`More actions for ${bobLabel}`, "i") }).first()
    await expect(friendMenuBtn).toBeVisible({ timeout: 15_000 })
    await friendMenuBtn.click()
    const removeMenuItem = page.getByRole("menuitem", { name: /Remove friend/i })
    await expect(removeMenuItem).toBeVisible({ timeout: 10_000 })
    await removeMenuItem.click()

    const confirmBtn = page.getByTestId(tid.friendRemoveConfirm)
    await expect(confirmBtn).toBeVisible({ timeout: 10_000 })
    // Cancel leaves friend intact
    await page.getByRole("button", { name: "Cancel", exact: true }).click()
    await expect(confirmBtn).toBeHidden({ timeout: 10_000 })
    await expect(friendMenuBtn).toBeVisible()

    // Re-open and confirm removes friend
    await friendMenuBtn.click()
    await page.getByRole("menuitem", { name: /Remove friend/i }).click()
    await expect(confirmBtn).toBeVisible({ timeout: 10_000 })
    await confirmBtn.click()
    await expect(confirmBtn).toBeHidden({ timeout: 10_000 })
    await expect(friendMenuBtn).toHaveCount(0, { timeout: 15_000 })
  })

  test("ImageLightbox zoom controls, gallery navigation, touch swipe, and Escape close work cleanly (#1790)", async ({ caseActors }) => {
    test.setTimeout(90_000)
    const actors = await caseActors(["alice"])
    const { seedServer, seedChannel } = actors.seed

    const serverId = await seedServer("alice", `LightboxLab ${Date.now().toString(36)}`)
    const channelId = await seedChannel("alice", serverId, "gallery-room")

    const { page } = await actors.asUser("alice", {
      viewport: MOBILE_VIEWPORT,
      hasTouch: true,
      isMobile: true,
    })
    await installInputCapability(page, false)
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)
    await ignoreNextDevToolsPointerCapture(page)

    // Upload two real PNG images and post them in a single message
    const uploadImage = async (name: string, b64: string) => {
      const res = await page.request.post(`/api/community/channels/${channelId}/attachments`, {
        headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
        multipart: {
          file: {
            name,
            mimeType: "image/png",
            buffer: Buffer.from(b64, "base64"),
          },
        },
      })
      expect(res.ok()).toBe(true)
      const data = (await res.json()) as { id: string }
      return data.id
    }

    const img1Id = await uploadImage("frame-one.png", PNG_RED_BASE64)
    const img2Id = await uploadImage("frame-two.png", PNG_BLUE_BASE64)
    const postRes = await page.request.post(`/api/community/channels/${channelId}/messages`, {
      headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
      data: { content: "Two image gallery for Lightbox QA", attachments: [img1Id, img2Id] },
    })
    expect(postRes.ok()).toBe(true)

    const scroller = page.getByTestId(tid.messageScroller)
    const firstThumbBtn = scroller.getByRole("button", { name: "Open frame-one.png" }).first()
    await expect(firstThumbBtn).toBeVisible({ timeout: 15_000 })
    await firstThumbBtn.click()

    const lightbox = page.getByTestId(tid.imageLightbox)
    const originalImg = page.getByTestId(tid.imageLightboxOriginal)
    await expect(lightbox).toBeVisible({ timeout: 10_000 })
    await expect(originalImg).toHaveAttribute("data-remote-image-state", "ready", { timeout: 15_000 })
    await expect(page.getByRole("status", { name: "Image 1 of 2" })).toBeVisible()

    // Native long-press/contextmenu contract on opened image + stationary hold
    const longPressCheck = await originalImg.evaluate((img) => {
      const style = window.getComputedStyle(img)
      const rect = img.getBoundingClientRect()
      const cx = rect.left + rect.width / 2
      const cy = rect.top + rect.height / 2
      img.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerId: 7, pointerType: "touch", button: 0, clientX: cx, clientY: cy }))
      img.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, cancelable: true, pointerId: 7, pointerType: "touch", button: 0, clientX: cx + 3, clientY: cy + 2 }))
      const transformDuringHold = img.style.transform
      const ctx = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: cx + 3, clientY: cy + 2 })
      img.dispatchEvent(ctx)
      img.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerId: 7, pointerType: "touch", button: 0, clientX: cx + 3, clientY: cy + 2 }))
      return {
        userSelect: style.userSelect,
        hasTouchCalloutOptIn: img.classList.contains("[-webkit-touch-callout:default]"),
        webkitTouchCallout: CSS.supports("-webkit-touch-callout", "default")
          ? style.getPropertyValue("-webkit-touch-callout")
          : "unsupported-in-engine",
        contextMenuDefaultPrevented: ctx.defaultPrevented,
        transformDuringHold,
      }
    })
    expect(longPressCheck.userSelect).toBe("auto")
    expect(longPressCheck.hasTouchCalloutOptIn).toBe(true)
    if (longPressCheck.webkitTouchCallout !== "unsupported-in-engine") {
      expect(longPressCheck.webkitTouchCallout).toBe("default")
    }
    expect(longPressCheck.contextMenuDefaultPrevented).toBe(false)
    expect(longPressCheck.transformDuringHold).toBe("translate(0px, 0px) scale(1)")
    await expect(lightbox).toBeVisible()

    // Toolbar Download button triggers an authenticated original attachment download
    const downloadBtn = page.getByRole("button", { name: "Download frame-one.png" })
    await expect(downloadBtn).toBeVisible()
    const [downloadEvent] = await Promise.all([
      page.waitForEvent("download", { timeout: 15_000 }),
      downloadBtn.click(),
    ])
    expect(downloadEvent.suggestedFilename()).toBe("frame-one.png")

    // Mobile toolbar hides desktop-only zoom buttons; zoom via 2-finger pinch, pan with touch, and reset
    await expect(page.getByRole("button", { name: "Zoom in" })).toBeHidden()
    await expect(page.getByRole("button", { name: "Fit image" })).toBeHidden()
    const imgBox = await originalImg.boundingBox()
    expect(imgBox).not.toBeNull()
    const cdp = await page.context().newCDPSession(page)
    try {
      const startX = imgBox!.x + imgBox!.width / 2
      const startY = imgBox!.y + imgBox!.height / 2
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [
          { x: startX - 30, y: startY, id: 1 },
          { x: startX + 30, y: startY, id: 2 },
        ],
      })
      for (let step = 1; step <= 4; step += 1) {
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [
            { x: startX - 30 - step * 15, y: startY, id: 1 },
            { x: startX + 30 + step * 15, y: startY, id: 2 },
          ],
        })
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
      await expect.poll(async () => Number(await lightbox.getAttribute("data-zoom-scale"))).toBeGreaterThan(1)

      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: startX, y: startY, id: 3 }],
      })
      for (let step = 1; step <= 8; step += 1) {
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x: startX + step * 12, y: startY + step * 6, id: 3 }],
        })
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
    } finally {
      await cdp.detach()
    }
    const pannedTransform = await originalImg.evaluate((el) => el.style.transform)
    const translateMatch = pannedTransform.match(/translate\(([-\d.]+)px,\s*([-\d.]+)px\)/)
    expect(translateMatch).not.toBeNull()
    expect(Number(translateMatch![1])).toBeGreaterThan(60)
    expect(Number(translateMatch![2])).toBeGreaterThan(30)
    await lightbox.focus()
    await page.keyboard.press("0")
    await expect(lightbox).toHaveAttribute("data-zoom-scale", "1")

    // Touch swipe left -> navigates to Image 2 of 2 (#1790)
    const box = await lightbox.boundingBox()
    expect(box).not.toBeNull()
    const cy = Math.round(box!.y + box!.height / 2)
    await lightbox.evaluate((el, y) => {
      const rect = el.getBoundingClientRect()
      const startX = rect.left + rect.width * 0.78
      const endX = rect.left + rect.width * 0.22
      el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerId: 1, pointerType: "touch", button: 0, clientX: startX, clientY: y }))
      el.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, cancelable: true, pointerId: 1, pointerType: "touch", button: 0, clientX: (startX + endX) / 2, clientY: y }))
      el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerId: 1, pointerType: "touch", button: 0, clientX: endX, clientY: y }))
    }, cy)
    await expect(page.getByRole("status", { name: "Image 2 of 2" })).toBeVisible({ timeout: 10_000 })

    // Navigate back via Previous image button, verify desktop zoom buttons, then close with Escape
    await page.getByRole("button", { name: "Previous image" }).click()
    await expect(page.getByRole("status", { name: "Image 1 of 2" })).toBeVisible()
    await page.setViewportSize(DESKTOP_VIEWPORT)
    await page.getByRole("button", { name: "Zoom in" }).click()
    await expect.poll(async () => Number(await lightbox.getAttribute("data-zoom-scale"))).toBeGreaterThan(1)
    await page.getByRole("button", { name: "Fit image" }).click()
    await expect(lightbox).toHaveAttribute("data-zoom-scale", "1")
    await page.setViewportSize(MOBILE_VIEWPORT)
    await page.keyboard.press("Escape")
    await expect(lightbox).toBeHidden({ timeout: 10_000 })
  })

  test("ImageLightbox allows progressive thumbnail zoom while original loads and swaps HD in place", async ({ caseActors }) => {
    test.setTimeout(90_000)
    const actors = await caseActors(["alice"])
    const { seedServer, seedChannel } = actors.seed

    const serverId = await seedServer("alice", `ProgressiveLab ${Date.now().toString(36)}`)
    const channelId = await seedChannel("alice", serverId, "progressive-room")

    const { page } = await actors.asUser("alice")
    await page.setViewportSize(DESKTOP_VIEWPORT)
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)
    await ignoreNextDevToolsPointerCapture(page)

    const uploadRes = await page.request.post(`/api/community/channels/${channelId}/attachments`, {
      headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
      multipart: {
        file: {
          name: "progressive-photo.png",
          mimeType: "image/png",
          buffer: Buffer.from(PNG_RED_BASE64, "base64"),
        },
        thumbnail: {
          name: "progressive-photo.thumb.jpg",
          mimeType: "image/jpeg",
          buffer: Buffer.from(JPEG_THUMB_BASE64, "base64"),
        },
        width: "800",
        height: "600",
      },
    })
    expect(uploadRes.ok()).toBe(true)
    const { id: imgId } = (await uploadRes.json()) as { id: string }

    const postRes = await page.request.post(`/api/community/channels/${channelId}/messages`, {
      headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
      data: { content: "Progressive zoom lightbox check", attachments: [imgId] },
    })
    expect(postRes.ok()).toBe(true)

    const scroller = page.getByTestId(tid.messageScroller)
    const thumbBtn = scroller.getByRole("button", { name: "Open progressive-photo.png" }).first()
    await expect(thumbBtn).toBeVisible({ timeout: 15_000 })

    // Hold only the full-resolution original attachment request while letting the thumbnail load
    const originalPath = `/api/community/channels/${channelId}/attachments/${imgId}`
    let releaseOriginal!: () => void
    const originalGate = new Promise<void>((resolve) => {
      releaseOriginal = resolve
    })
    const routeMatcher = (url: URL) => url.pathname === originalPath
    await page.route(routeMatcher, async (route) => {
      await originalGate
      await route.continue()
    })

    try {
      await thumbBtn.click()

      const lightbox = page.getByTestId(tid.imageLightbox)
      const thumbnailImg = page.getByTestId(tid.imageLightboxThumbnail)
      const originalImg = page.getByTestId(tid.imageLightboxOriginal)
      const loadingPill = page.getByTestId(tid.imageLightboxOriginalLoading)

      await expect(lightbox).toBeVisible({ timeout: 10_000 })
      await expect(thumbnailImg).toHaveAttribute("data-remote-image-state", "ready", { timeout: 15_000 })
      await expect(originalImg).toHaveAttribute("data-remote-image-state", "pending")
      await expect(loadingPill).toBeVisible()
      await expect(loadingPill).toHaveText("Loading original…")
      await expect(page.getByTestId(tid.imageLightboxLoading)).toBeHidden()

      const zoomInBtn = page.getByRole("button", { name: "Zoom in" })
      await expect(zoomInBtn).toBeEnabled()
      await zoomInBtn.click()
      await expect(lightbox).toHaveAttribute("data-zoom-scale", "1.5")

      const scaleBefore = await lightbox.getAttribute("data-zoom-scale")
      const transformBefore = await thumbnailImg.evaluate((el) => el.style.transform)
      expect(transformBefore).toContain("scale(1.5)")

      releaseOriginal()

      await expect(originalImg).toHaveAttribute("data-remote-image-state", "ready", { timeout: 15_000 })
      await expect(loadingPill).toBeHidden({ timeout: 10_000 })
      await expect(lightbox).toHaveAttribute("data-zoom-scale", scaleBefore!)
      const transformAfter = await originalImg.evaluate((el) => el.style.transform)
      expect(transformAfter).toBe(transformBefore)

      await page.keyboard.press("Escape")
      await expect(lightbox).toBeHidden({ timeout: 10_000 })
    } finally {
      releaseOriginal()
      await page.unroute(routeMatcher)
    }
  })

  test("text size scale updates root attribute and persists across reload (#1791)", async ({ caseActors }) => {
    test.setTimeout(90_000)
    const actors = await caseActors(["alice"])
    const { seedServer, seedChannel } = actors.seed

    const serverId = await seedServer("alice", `TextScaleLab ${Date.now().toString(36)}`)
    const channelId = await seedChannel("alice", serverId, "scale-room")

    const { page } = await actors.asUser("alice")
    await page.setViewportSize(DESKTOP_VIEWPORT)
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)
    await ignoreNextDevToolsPointerCapture(page)

    await page.getByTestId(tid.userSettingsOpen).click()
    const settingsShell = page.getByTestId(tid.settingsShell)
    await expect(settingsShell).toBeVisible({ timeout: 10_000 })
    await page.getByTestId(tid.settingsTab("appearance")).click()

    const textSizeGroup = settingsShell.getByRole("tablist", { name: "Text size" })
    await expect(textSizeGroup).toBeVisible({ timeout: 10_000 })
    const largeBtn = textSizeGroup.getByRole("tab", { name: "Large", exact: true })
    await largeBtn.click()
    await expect(largeBtn).toHaveAttribute("aria-selected", "true")
    await expect(page.locator("html")).toHaveAttribute("data-alook-text-scale", "large")

    // Reload and verify bootstrap script preserves the selected scale before paint
    await page.reload({ waitUntil: "commit" })
    await expect(page.locator("html")).toHaveAttribute("data-alook-text-scale", "large", { timeout: 20_000 })

    // Reset back to Default
    await page.getByTestId(tid.userSettingsOpen).click()
    await expect(page.getByTestId(tid.settingsShell)).toBeVisible({ timeout: 10_000 })
    await page.getByTestId(tid.settingsTab("appearance")).click()
    const defaultBtn = page.getByTestId(tid.settingsShell).getByRole("tablist", { name: "Text size" }).getByRole("tab", { name: "Default", exact: true })
    await defaultBtn.click()
    await expect(defaultBtn).toHaveAttribute("aria-selected", "true")
    await expect(page.locator("html")).not.toHaveAttribute("data-alook-text-scale")
    await page.getByTestId(tid.settingsClose).click()
  })
})
