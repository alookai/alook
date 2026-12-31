import type { Page, WebSocketRoute } from "@playwright/test"
import { gotoAfterUserWsAuth } from "./_fixtures/actions"
import { expect, test } from "./_fixtures/case-fixture"
import { tid } from "./_fixtures/testids"
import { registerCommunityMachinesAndAccountTests } from "./community-cache-first-warm-reload.journey"

registerCommunityMachinesAndAccountTests()

const SAMPLE_AVATAR_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAeUlEQVR4nO3PwQkAIBDAsNvL7Rzat0P4CEKhA6Sz9vm64YIGtKABLWhA"
  + "CxrQgga0oAEtaEALGtCCBrSgAS1oQAsa0IIGtKABLWhACxrQgga0oAEtaEALGtCCBrSgAS1oQAsa0IIGtKABLWhACxrQgga0oAEtaEAL"
  + "HrvwQDGWF3tzjQAAAABJRU5ErkJggg==",
  "base64",
)

async function assertNoDialogOverflow(page: Page, stage: string) {
  const violations = await page.evaluate((dialogTestId) => {
    const surface = document.querySelector<HTMLElement>(`[data-testid="${dialogTestId}"]`)
    if (!surface) return [`missing ${dialogTestId}`]
    const surfaceRect = surface.getBoundingClientRect()
    const issues: string[] = []
    if (document.documentElement.scrollWidth > window.innerWidth + 1) {
      issues.push(`page horizontal overflow: scrollWidth=${document.documentElement.scrollWidth} > innerWidth=${window.innerWidth}`)
    }
    for (const el of surface.querySelectorAll<HTMLElement>("a, button")) {
      const style = getComputedStyle(el)
      if (style.display === "none" || style.visibility === "hidden") continue
      const rect = el.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) continue
      if (rect.left < surfaceRect.left - 1 || rect.right > surfaceRect.right + 1) {
        issues.push(
          `${el.tagName.toLowerCase()}[${el.dataset.testid ?? el.textContent?.trim().slice(0, 24)}]: left=${rect.left.toFixed(1)} right=${rect.right.toFixed(1)} outside surface [${surfaceRect.left.toFixed(1)}, ${surfaceRect.right.toFixed(1)}]`,
        )
      }
    }
    return issues
  }, tid.webMobileWelcomeDialog)
  expect(violations, `mobile welcome dialog overflow in ${stage}`).toEqual([])
}

test("mobile Web welcome modal stays within dialog bounds and dismisses cleanly on chat choice", async ({
  caseActors,
}) => {
  test.setTimeout(120_000)
  const actors = await caseActors(["alice"])
  const { page } = await actors.asUser("alice", {
    allowFirstRunPrompt: true,
    viewport: { width: 390, height: 844 },
  })

  await page.emulateMedia({ colorScheme: "light" })
  await page.goto("/c/me")

  const dialog = page.getByTestId(tid.webMobileWelcomeDialog)
  await expect(dialog).toBeVisible({ timeout: 20_000 })
  const botsChoice = page.getByTestId(tid.webMobileWelcomeBots)
  const chatChoice = page.getByTestId(tid.webMobileWelcomeChat)
  await expect(botsChoice).toBeVisible()
  await expect(chatChoice).toBeVisible()
  await assertNoDialogOverflow(page, "mobile-welcome-light")

  const chatBox = await chatChoice.boundingBox()
  expect(chatBox).not.toBeNull()
  expect(chatBox!.y + chatBox!.height).toBeLessThan(844)

  await page.emulateMedia({ colorScheme: "dark" })
  await expect(page.locator("html")).toHaveClass(/\bdark\b/)
  await expect(page.locator("html")).not.toHaveAttribute("data-theme-switching", "true")
  await assertNoDialogOverflow(page, "mobile-welcome-dark")
  await page.emulateMedia({ colorScheme: "light" })
  await expect(page.locator("html")).not.toHaveClass(/\bdark\b/)
  await expect(page.locator("html")).not.toHaveAttribute("data-theme-switching", "true")

  await chatChoice.click()
  await expect(dialog).toHaveCount(0)
})

test("user avatar and server icon pickers survive picker and in-flight WS reconnects, crop visibly, and persist", async ({
  caseActors,
}) => {
  test.setTimeout(120_000)
  const actors = await caseActors(["alice"])
  const serverId = await actors.seed.seedServer("alice", `Avatar E2E ${Date.now()}`)
  const channelId = await actors.seed.seedChannel("alice", serverId, "general")
  const { page } = await actors.asUser("alice")

  let activeWs: WebSocketRoute | null = null
  let authenticatedConnections = 0
  await page.routeWebSocket((url) => url.pathname.endsWith("/user"), (ws) => {
    activeWs = ws
    const server = ws.connectToServer()
    server.onMessage((message) => {
      try {
        if (JSON.parse(message.toString()).type === "auth.ok") authenticatedConnections += 1
      } catch {}
      ws.send(message)
    })
  })

  const triggerLiveWsReconnectAndChannelTick = async (label: string) => {
    await actors.seed.seedChannel("alice", serverId, `${label}-${Date.now()}`)
    const before = authenticatedConnections
    expect(activeWs).not.toBeNull()
    await activeWs!.close({ code: 1012, reason: label })
    await expect.poll(() => authenticatedConnections, { timeout: 15_000 }).toBeGreaterThan(before)
  }

  const installInFlightBarrier = async (urlPattern: string) => {
    let resolveArrived!: () => void
    let releaseUpload!: () => void
    const arrived = new Promise<void>((resolve) => { resolveArrived = resolve })
    const release = new Promise<void>((resolve) => { releaseUpload = resolve })
    const handler: Parameters<Page["route"]>[1] = async (route) => {
      if (route.request().method() === "POST") {
        resolveArrived()
        await release
      }
      await route.continue()
    }
    await page.route(urlPattern, handler)
    return {
      arrived,
      release: releaseUpload,
      unroute: () => page.unroute(urlPattern, handler),
    }
  }

  await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)
  await expect(page.getByTestId(tid.composerInput)).toBeVisible({ timeout: 20_000 })
  await expect.poll(() => authenticatedConnections).toBeGreaterThanOrEqual(1)

  const settingsShell = page.getByTestId(tid.settingsShell)
  const cropDialog = page.getByRole("dialog", { name: "Crop image" })
  const saveCropButton = cropDialog.getByRole("button", { name: "Save", exact: true })

  // 1. User Avatar: WS reconnect while filechooser is open AND while POST /avatar is in-flight
  await page.getByTestId(tid.userSettingsOpen).click()
  await expect(settingsShell).toBeVisible({ timeout: 15_000 })
  await expect(settingsShell.locator('input[type="file"]')).toHaveCount(1)

  const [avatarChooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    settingsShell.getByRole("button", { name: "Change photo" }).click(),
  ])
  await triggerLiveWsReconnectAndChannelTick("avatar-chooser")
  await avatarChooser.setFiles({
    name: "user-avatar.png",
    mimeType: "image/png",
    buffer: SAMPLE_AVATAR_PNG,
  })

  await expect(cropDialog).toBeVisible({ timeout: 15_000 })
  await expect(saveCropButton).toBeEnabled({ timeout: 15_000 })

  const avatarBarrier = await installInFlightBarrier("**/api/community/users/me/avatar")
  const avatarUploadPromise = page.waitForResponse((res) => (
    res.request().method() === "POST"
    && new URL(res.url()).pathname === "/api/community/users/me/avatar"
  ))
  await saveCropButton.click()
  await avatarBarrier.arrived
  await triggerLiveWsReconnectAndChannelTick("avatar-inflight")
  avatarBarrier.release()
  const avatarUploadRes = await avatarUploadPromise
  await avatarBarrier.unroute()
  expect(avatarUploadRes.ok()).toBe(true)
  const avatarUploaded = (await avatarUploadRes.json()) as { url: string }
  expect(avatarUploaded.url).toBeTruthy()
  await expect(cropDialog).toBeHidden({ timeout: 15_000 })

  // Immediate local UI update without reload after in-flight WS reconnect
  const immediateAvatarImg = settingsShell.locator('img[data-remote-image-state="ready"]').first()
  await expect(immediateAvatarImg).toBeVisible({ timeout: 15_000 })
  await expect.poll(() => immediateAvatarImg.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  await page.getByTestId(tid.settingsClose).click()
  await expect(settingsShell).toBeHidden()

  // 2. Server Icon: WS reconnect while filechooser is open AND while POST /icon is in-flight
  await page.getByTestId(tid.serverIcon(serverId)).click({ button: "right" })
  await page.getByTestId(tid.serverSettingsOpen).click()
  await expect(settingsShell).toBeVisible({ timeout: 15_000 })
  await expect(settingsShell.locator('input[type="file"]')).toHaveCount(1)

  const [iconChooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    settingsShell.getByRole("button", { name: "Change icon" }).click(),
  ])
  await triggerLiveWsReconnectAndChannelTick("icon-chooser")
  await iconChooser.setFiles({
    name: "server-icon.png",
    mimeType: "image/png",
    buffer: SAMPLE_AVATAR_PNG,
  })

  await expect(cropDialog).toBeVisible({ timeout: 15_000 })
  await expect(saveCropButton).toBeEnabled({ timeout: 15_000 })

  const iconBarrier = await installInFlightBarrier(`**/api/community/servers/${serverId}/icon`)
  const iconUploadPromise = page.waitForResponse((res) => (
    res.request().method() === "POST"
    && new URL(res.url()).pathname === `/api/community/servers/${serverId}/icon`
  ))
  await saveCropButton.click()
  await iconBarrier.arrived
  await triggerLiveWsReconnectAndChannelTick("icon-inflight")
  iconBarrier.release()
  const iconUploadRes = await iconUploadPromise
  await iconBarrier.unroute()
  expect(iconUploadRes.ok()).toBe(true)
  const iconUploaded = (await iconUploadRes.json()) as { url: string }
  expect(iconUploaded.url).toBeTruthy()
  await expect(cropDialog).toBeHidden({ timeout: 15_000 })

  // Immediate local UI update without reload after in-flight WS reconnect
  const immediateIconImg = settingsShell.locator('img[data-remote-image-state="ready"]').first()
  await expect(immediateIconImg).toBeVisible({ timeout: 15_000 })
  await expect.poll(() => immediateIconImg.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)

  // 3. Reload and verify both User Avatar and Server Icon persisted in DB/R2 and rendered ready
  await page.reload({ waitUntil: "load" })
  await expect(page.getByTestId(tid.composerInput)).toBeVisible({ timeout: 20_000 })
  await page.getByTestId(tid.userSettingsOpen).click()
  await expect(settingsShell).toBeVisible({ timeout: 15_000 })
  const persistedAvatarImg = settingsShell.locator('img[data-remote-image-state="ready"]').first()
  await expect(persistedAvatarImg).toBeVisible({ timeout: 15_000 })
  await expect.poll(() => persistedAvatarImg.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  const avatarGet = await page.request.get(avatarUploaded.url)
  expect(avatarGet.ok()).toBe(true)
  expect(avatarGet.headers()["content-type"]).toContain("image/")
  await page.getByTestId(tid.settingsClose).click()
  await expect(settingsShell).toBeHidden()

  await page.getByTestId(tid.serverIcon(serverId)).click({ button: "right" })
  await page.getByTestId(tid.serverSettingsOpen).click()
  await expect(settingsShell).toBeVisible({ timeout: 15_000 })
  const persistedIconImg = settingsShell.locator('img[data-remote-image-state="ready"]').first()
  await expect(persistedIconImg).toBeVisible({ timeout: 15_000 })
  await expect.poll(() => persistedIconImg.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  const iconGet = await page.request.get(iconUploaded.url)
  expect(iconGet.ok()).toBe(true)
  expect(iconGet.headers()["content-type"]).toContain("image/")
})
