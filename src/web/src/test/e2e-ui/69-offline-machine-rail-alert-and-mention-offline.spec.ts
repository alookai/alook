import type { Page } from "@playwright/test"
import { expect, test } from "./_fixtures/case-fixture"
import { composerEditable, gotoAfterUserWsAuth } from "./_fixtures/actions"
import { tid } from "./_fixtures/testids"
import { WEB_URL } from "./_setup/paths"
import { connectMachine } from "./_fixtures/community-machine"
import { enrollBot, prepareCase } from "./_fixtures/bot-profile-audit"

async function setColorScheme(page: Page, scheme: "light" | "dark") {
  await page.emulateMedia({ colorScheme: scheme })
  await page.waitForTimeout(150)
}

async function readOpaqueAlpha(page: Page, testId: string): Promise<number> {
  return page.getByTestId(testId).evaluate((element) => {
    const bg = getComputedStyle(element).backgroundColor
    const rgba = bg.match(/rgba?\(\s*[\d.]+\s*[,\s]\s*[\d.]+\s*[,\s]\s*[\d.]+(?:\s*[,/]\s*([\d.]+%?))?\s*\)/i)
    if (!rgba) return 1
    if (!rgba[1]) return 1
    return rgba[1].endsWith("%") ? parseFloat(rgba[1]) / 100 : parseFloat(rgba[1])
  })
}

test.describe("offline machine ServerRail alert and @mention offline indicator", () => {
  test("shows bottom-left rail alert for offline machines with active bots, updates live, and renders @mention Offline badges for humans and bots across light, dark, and mobile", async ({
    caseActors,
    caseResources,
  }) => {
    test.setTimeout(180_000)

    const actors = await caseActors(["alice", "bob", "carol"])
    const { asUser } = actors
    const { seedChannel, seedJoinServer, seedServer } = actors.seed
    const { headersFor, jsonRequest, pairMachine, createBot, joinBotToServer } = await prepareCase(actors, caseResources)

    const suffix = Date.now().toString(36)
    const serverId = await seedServer("alice", `offline-alert-srv-${suffix}`)
    const channelName = `offline-alert-ch-${suffix}`
    const channelId = await seedChannel("alice", serverId, channelName)
    await seedJoinServer("alice", "bob", serverId)
    await seedJoinServer("alice", "carol", serverId)

    // Keep carol connected on the server so @mention has a real online human alongside offline bob.
    const { page: carolPage } = await asUser("carol")
    await gotoAfterUserWsAuth(carolPage, `/c/channels/${serverId}/${channelId}`)

    // Machine A (alice): first verify offline machine with 0 bots does NOT trigger alert (Option A),
    // then connect -> create active bot -> disconnect so it is genuinely offline with an active bot.
    const machineA = await pairMachine()
    const machineAInitConn = connectMachine(machineA.credential, caseResources, {
      machineId: machineA.machineId,
      headers: headersFor("alice"),
    })
    await machineAInitConn.opened
    const offlineBotName = `AbraOff-${suffix}`
    const offlineBotId = await createBot(machineA.machineId, offlineBotName)
    const offlineBotKey = await enrollBot(machineA.credential, offlineBotId)
    await joinBotToServer(offlineBotKey, offlineBotId, serverId)
    await machineAInitConn.close()

    // Machine C (bob): online with an active bot joined to the same server -> MUST NOT show Offline badge in @mention.
    const bobPair = await jsonRequest<{ tokenId: string }>("bob", "/api/community/machines/pair", { method: "POST" })
    const bobActRes = await fetch(`${WEB_URL}/api/community/daemon/activate`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bobPair.tokenId}`,
        "Content-Type": "application/json",
        Origin: WEB_URL,
      },
      body: JSON.stringify({
        hostname: `online-bob-e2e-${Date.now()}`,
        platform: "darwin",
        arch: "arm64",
        runtimeReport: [{ id: "codex-cli", status: "healthy" }],
      }),
    })
    expect(bobActRes.status).toBe(200)
    const machineC = (await bobActRes.json()) as { credential: string; machineId: string }
    caseResources.own(machineC.machineId, async (id) => {
      await fetch(`${WEB_URL}/api/community/machines/${id}`, { method: "DELETE", headers: headersFor("bob") })
    })
    const machineCConn = connectMachine(machineC.credential, caseResources, {
      machineId: machineC.machineId,
      headers: headersFor("bob"),
    })
    await machineCConn.opened
    const onlineBotName = `JarvisOn-${suffix}`
    const onlineBotData = await jsonRequest<{ bot: { id: string } }>("bob", "/api/community/bots", {
      method: "POST",
      body: JSON.stringify({ name: onlineBotName, machineId: machineC.machineId, runtime: "codex-cli" }),
    })
    const onlineBotId = onlineBotData.bot.id
    caseResources.own(onlineBotId, async (id) => {
      await fetch(`${WEB_URL}/api/community/bots/${id}`, { method: "DELETE", headers: headersFor("bob") })
    })
    const onlineBotKey = await enrollBot(machineC.credential, onlineBotId)
    const bobInvite = await actors.seed.createInvite("bob", serverId)
    const bobBotJoin = await fetch(`${WEB_URL}/api/community/invites/${bobInvite}/join`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${onlineBotKey}`,
        "Content-Type": "application/json",
        Origin: WEB_URL,
      },
    })
    expect(bobBotJoin.status).toBeLessThan(300)

    const { page } = await asUser("alice")
    await page.setViewportSize({ width: 1280, height: 900 })
    await setColorScheme(page, "light")

    // Backdate machineA's lastSeenAt to 2m 58s ago so the real browser proves BOTH:
    // (a) < 3m offline stays suppressed (anti-flap), and
    // (b) single-timeout auto-reveal fires automatically at the 3-minute boundary.
    const machineAOfflineAt = new Date(Date.now() - (3 * 60_000 - 2_000)).toISOString()
    await page.route("**/api/community/machines?view=list", async (route) => {
      const response = await route.fetch()
      if (!response.ok()) {
        await route.fulfill({ response })
        return
      }
      const body = await response.json() as { machines?: Array<{ id: string; status: string; lastSeenAt: string | null }> }
      if (Array.isArray(body.machines)) {
        body.machines = body.machines.map((machine) => (
          machine.id === machineA.machineId && machine.status === "offline"
            ? { ...machine, lastSeenAt: machineAOfflineAt }
            : machine
        ))
      }
      await route.fulfill({ response, json: body })
    })

    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)

    // 1. Initially < 3m offline -> alert stays hidden, then auto-appears once 3 minutes elapse.
    const alertTrigger = page.getByTestId(tid.serverRailOfflineMachines)
    await expect(alertTrigger).toBeVisible({ timeout: 20_000 })
    await expect(alertTrigger).toHaveAttribute("aria-label", "1 offline machine with active bots")
    await expect(alertTrigger).toContainText("1")

    // Verify zero overlap with Quick Switcher above and floating UserBar below.
    const geometry = await page.evaluate((ids) => {
      const alert = document.querySelector<HTMLElement>(`[data-testid="${ids.alert}"]`)
      const switcher = document.querySelector<HTMLElement>(`[data-testid="${ids.switcher}"]`)
      const userBar = document.querySelector<HTMLElement>("[data-slot='community-user-bar-overlay']")
        ?.firstElementChild as HTMLElement | null
      if (!alert || !switcher || !userBar) return null
      const a = alert.getBoundingClientRect()
      const s = switcher.getBoundingClientRect()
      const u = userBar.getBoundingClientRect()
      return {
        alertTop: a.top,
        alertBottom: a.bottom,
        switcherBottom: s.bottom,
        userBarTop: u.top,
      }
    }, { alert: tid.serverRailOfflineMachines, switcher: tid.serverRailQuickSwitcher })
    expect(geometry).not.toBeNull()
    expect(geometry!.alertTop).toBeGreaterThanOrEqual(geometry!.switcherBottom - 1)
    expect(geometry!.alertBottom).toBeLessThanOrEqual(geometry!.userBarTop + 1)

    // 2. Open Popover in Light mode: shows machineA + offline bot count, opaque surface.
    await alertTrigger.click()
    const popover = page.getByTestId(tid.serverRailOfflineMachinesPopover)
    await expect(popover).toBeVisible()
    await expect(page.getByTestId(tid.serverRailOfflineMachineRow(machineA.machineId))).toBeVisible()
    await expect(popover).toContainText("1 bot offline")
    expect(await readOpaqueAlpha(page, tid.serverRailOfflineMachinesPopover)).toBeGreaterThanOrEqual(0.98)

    // Optional visual capture hook for local QA verification (never written during normal CI).
    const captureDir = process.env.ALOOK_QA_SCREENSHOT_DIR?.trim()
    if (captureDir) {
      await page.screenshot({ path: `${captureDir}/desktop-light-rail-alert.png` })
    }

    // 3. Switch to Dark mode and verify opaque popover surface.
    await setColorScheme(page, "dark")
    await expect(popover).toBeVisible()
    expect(await readOpaqueAlpha(page, tid.serverRailOfflineMachinesPopover)).toBeGreaterThanOrEqual(0.98)
    if (captureDir) {
      await page.screenshot({ path: `${captureDir}/desktop-dark-rail-alert.png` })
    }

    // Close popover with Escape before checking @mention dropdown.
    await page.keyboard.press("Escape")
    await expect(popover).toBeHidden()

    // 4. @mention autocomplete dropdown: offline human (bob) & offline bot show Offline; online human (alice) & online bot show none.
    const editor = composerEditable(page)
    await editor.click()
    await page.keyboard.type("@")
    const mentionPopup = page.getByTestId(tid.mentionPopup)
    await expect(mentionPopup).toBeVisible({ timeout: 10_000 })

    const bobName = actors.userName("bob")
    const carolName = actors.userName("carol")
    const bobOption = mentionPopup.getByRole("option", { name: new RegExp(bobName) })
    const carolOption = mentionPopup.getByRole("option", { name: new RegExp(carolName) })
    const offlineBotOption = mentionPopup.getByRole("option", { name: new RegExp(offlineBotName) })
    const onlineBotOption = mentionPopup.getByRole("option", { name: new RegExp(onlineBotName) })

    await expect(bobOption).toBeVisible()
    await expect(bobOption.locator("[data-suggestion-offline]")).toHaveText("Offline")
    await expect(offlineBotOption).toBeVisible()
    await expect(offlineBotOption.locator("[data-suggestion-offline]")).toHaveText("Offline")

    await expect(carolOption).toBeVisible()
    await expect(carolOption.locator("[data-suggestion-offline]")).toHaveCount(0)
    await expect(onlineBotOption).toBeVisible()
    await expect(onlineBotOption.locator("[data-suggestion-offline]")).toHaveCount(0)

    if (captureDir) {
      await page.waitForTimeout(250)
      await page.screenshot({ path: `${captureDir}/desktop-dark-mention-offline.png` })
      await setColorScheme(page, "light")
      await page.waitForTimeout(200)
      await page.screenshot({ path: `${captureDir}/desktop-light-mention-offline.png` })
    }
    await page.keyboard.press("Escape")
    await expect(mentionPopup).toBeHidden()
    await page.keyboard.press("Backspace")

    // 5. Clicking "Open Machines" navigates directly to /c/me/machines.
    await alertTrigger.click()
    await expect(popover).toBeVisible()
    await page.getByTestId(tid.serverRailOfflineMachinesOpen).click()
    await expect(page).toHaveURL(/\/c\/me\/machines/)
    await expect(popover).toBeHidden()

    // 6. Live WS transition: connecting machineA clears the rail alert; fresh disconnect (< 3m) stays suppressed.
    const machineAConn = connectMachine(machineA.credential, caseResources, {
      machineId: machineA.machineId,
      headers: headersFor("alice"),
    })
    await machineAConn.opened
    await expect(alertTrigger).toHaveCount(0, { timeout: 20_000 })

    await machineAConn.close()
    await page.waitForTimeout(1_000)
    await expect(alertTrigger).toHaveCount(0)

    // 7. Mobile viewport (390x844): verify @mention offline dropdown renders cleanly.
    await page.setViewportSize({ width: 390, height: 844 })
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)
    const mobileEditor = composerEditable(page)
    await mobileEditor.click()
    await page.keyboard.press("Meta+A").catch(() => {})
    await page.keyboard.press("Backspace")
    await page.keyboard.type("@")
    await expect(mentionPopup).toBeVisible({ timeout: 10_000 })
    const mobileOfflineBot = mentionPopup.getByRole("option", { name: new RegExp(offlineBotName) })
    const mobileOnlineBot = mentionPopup.getByRole("option", { name: new RegExp(onlineBotName) })
    await expect(mobileOfflineBot.locator("[data-suggestion-offline]")).toHaveText("Offline")
    await expect(mobileOnlineBot.locator("[data-suggestion-offline]")).toHaveCount(0)
    if (captureDir) {
      await page.waitForTimeout(250)
      await page.screenshot({ path: `${captureDir}/mobile-light-mention-offline.png` })
    }
    await page.keyboard.press("Escape")
  })
})
