import { expectInertBackground } from "./_fixtures/inert-background"
import { expect, test } from "./_fixtures/case-fixture"
import { tid } from "./_fixtures/testids"
import { communityFixtureFetch, CURRENT_COMMUNITY_FIXTURE_HEADERS } from "./_fixtures/business-contract"
import { WEB_URL } from "./_setup/paths"
import { expectNoWrongMeConversationLoading, expectPanelToFillGroup, expectSeqTargetVisible, installMeLoadingProbe, prepareCase1, shellGroup, shellPanel } from "./08-mobile.helpers"

// Journey 8 — adaptive list/detail routing. At <640px semantic roots render
// lists and leaf paths render detail. Server and verified-parent header crumbs
// replace directly to their canonical hierarchy targets; DM keeps Header Back.
test.use({ viewport: { width: 390, height: 844 } })

test.describe("mobile layout", () => {
  test("whole-page panels fill mobile routes and keep detail identity across 640px", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { serverId, channelId } = await prepareCase1(actors)

    const { page } = await asUser("alice")

    for (const width of [375, 639]) {
      await page.setViewportSize({ width, height: 844 })
      await page.goto(`/c/channels/${serverId}`)
      await expect(page.getByTestId(tid.channelRow(channelId))).toBeVisible()
      await expect(shellPanel(page, "main")).toBeHidden()
      await expectPanelToFillGroup(page, "sidebar")

      await page.goto(`/c/channels/${serverId}/${channelId}`)
      await expect(page.getByTestId(tid.composerInput)).toBeVisible()
      await expectInertBackground(shellPanel(page, "sidebar"))
      const detail = page.locator('[data-mobile-page-active="true"] [data-slot="mobile-page"]')
      await expect.poll(() => detail.boundingBox()).toMatchObject({ x: 0, y: 0, width, height: 844 })
    }

    const mainPanel = shellPanel(page, "main")
    await mainPanel.evaluate((element) => { element.dataset.e2eShellIdentity = "stable" })
    await page.getByRole("button", { name: "Member list" }).click()
    const membersDialog = page.getByRole("dialog")
    await expect(membersDialog).toBeVisible()
    await membersDialog.evaluate((element) => { element.dataset.e2eSheetIdentity = "stable" })

    for (const width of [640, 1280]) {
      await page.setViewportSize({ width, height: 844 })
      await expect(shellPanel(page, "sidebar")).toBeVisible()
      await expect(mainPanel).toBeVisible()
      await expect(mainPanel).toHaveAttribute("data-e2e-shell-identity", "stable")
      await expect(membersDialog).toHaveAttribute("data-e2e-sheet-identity", "stable")

      const [groupRect, sidebarRect, mainRect] = await Promise.all([
        shellGroup(page).boundingBox(),
        shellPanel(page, "sidebar").boundingBox(),
        mainPanel.boundingBox(),
      ])
      expect(groupRect).not.toBeNull()
      expect(sidebarRect).not.toBeNull()
      expect(mainRect).not.toBeNull()
      expect(sidebarRect!.width).toBeGreaterThanOrEqual(100)
      expect(mainRect!.width).toBeGreaterThan(0)
      expect(sidebarRect!.width).toBeLessThan(groupRect!.width)
      expect(mainRect!.width).toBeLessThan(groupRect!.width)
      expect(Math.abs(sidebarRect!.width + mainRect!.width - groupRect!.width)).toBeLessThanOrEqual(2)
    }
  })

  test("a direct channel opens detail and Back replaces to the server root", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { serverId, channelId } = await prepareCase1(actors)

    const { page } = await asUser("alice")
    await page.goto(`/c/channels/${serverId}/${channelId}`)
    await page.waitForURL(new RegExp(channelId), { timeout: 20_000 , waitUntil: "commit" })

    await expect(page.getByTestId(tid.composerInput)).toBeVisible()
    const back = page.getByRole("banner").getByRole("button", { name: "Back" })
    await expect(back).toBeVisible()
    const controlBox = await back.boundingBox()
    expect(controlBox).not.toBeNull()
    expect(controlBox!.width).toBe(44)
    expect(controlBox!.height).toBe(44)

    const historyLength = await page.evaluate(() => history.length)
    await back.click()
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/c/channels/${serverId}`)
    expect(new URL(page.url()).searchParams.has("pane")).toBe(false)
    await expect(page.getByTestId(tid.serverIcon(serverId))).toBeVisible()
    await expect(page.getByTestId(tid.composerInput)).toBeHidden()
    expect(await page.evaluate(() => history.length)).toBe(historyLength)

    await page.reload()
    await expect(page.getByTestId(tid.serverIcon(serverId))).toBeVisible()
    await expect(page.getByTestId(tid.composerInput)).toBeHidden()
  })

  test("browser Back and Forward restore list and detail from semantic paths", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { serverId, channelId } = await prepareCase1(actors)

    const { page } = await asUser("alice")
    await page.goto(`/c/channels/${serverId}`)
    const channelRow = page.getByTestId(tid.channelRow(channelId))
    await expect(channelRow).toBeVisible()

    await channelRow.click()
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/c/channels/${serverId}/${channelId}`)
    await expect(page.getByTestId(tid.composerInput)).toBeVisible()

    await page.goBack()
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/c/channels/${serverId}`)
    await expect(channelRow).toBeVisible()
    await expect(page.getByTestId(tid.composerInput)).toBeHidden()

    await page.goForward()
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/c/channels/${serverId}/${channelId}`)
    await expect(page.getByTestId(tid.composerInput)).toBeVisible()
  })

  test("Friends, Machines, and Bots deep links all default to content", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    await prepareCase1(actors)

    const { page } = await asUser("alice")
    await installMeLoadingProbe(page)

    for (const pathname of ["/c/me/friends", "/c/me/machines", "/c/me/bots"]) {
      await page.goto(pathname)
      const back = page.getByRole("button", { name: "Back" })
      await expect(back).toBeVisible()
      await expectInertBackground(page.getByTestId(tid.homeButton))
      await expectNoWrongMeConversationLoading(page)

      await back.click()
      await expect.poll(() => new URL(page.url()).pathname).toBe("/c/me")
      expect(new URL(page.url()).searchParams.has("pane")).toBe(false)
      await expect(page.getByTestId(tid.homeButton)).toBeVisible()
    }
  })

  test("detail consumes seq without dropping other URL state", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { serverId, channelId } = await prepareCase1(actors)

    const { page } = await asUser("alice")
    await page.goto(`/c/channels/${serverId}/${channelId}?seq=1&keep=detail-seq`)

    await expect.poll(() => new URL(page.url()).searchParams.has("seq")).toBe(false)
    expect(new URL(page.url()).searchParams.get("keep")).toBe("detail-seq")
    expect(new URL(page.url()).searchParams.has("pane")).toBe(false)
    await expect(page.getByTestId(tid.composerInput)).toBeVisible()
  })

  test("flat child detail consumes seq without dropping route or other URL state", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { serverId, childChannelId, childMessageId } = await prepareCase1(actors)

    const { page } = await asUser("alice")
    await page.goto(
      `/c/channels/${serverId}/${childChannelId}?seq=1&keep=child-seq`,
    )

    await expect.poll(() => new URL(page.url()).pathname).toBe(
      `/c/channels/${serverId}/${childChannelId}`,
    )
    await expect.poll(() => new URL(page.url()).searchParams.has("seq")).toBe(false)
    expect(new URL(page.url()).searchParams.get("keep")).toBe("child-seq")
    await expectSeqTargetVisible(page, childMessageId, "mobile child seq target")
  })

  test("a flat child exposes its current identity and direct parent Back control", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { serverId, channelId, childChannelId } = await prepareCase1(actors)

    const { page } = await asUser("alice")
    await page.goto(`/c/channels/${serverId}/${childChannelId}`)
    const current = page.getByRole("banner").getByText("mobile-child", { exact: true })
    await expect(current).toBeVisible()
    const back = page.getByRole("button", { name: "Back" })
    await expect(back).toBeVisible()
    const historyLength = await page.evaluate(() => history.length)
    await back.click()
    await expect.poll(() => new URL(page.url()).pathname).toBe(
      `/c/channels/${serverId}/${channelId}`,
    )
    expect(await page.evaluate(() => history.length)).toBe(historyLength)
  })

  test("Marked opens a child message on its canonical route without losing context", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { serverId, channelId, childChannelId, parentMessageId, childMessageId, parentReplyTo, childReplyTo } = await prepareCase1(actors, true)
    for (const [channel, messageId] of [[channelId, parentMessageId], [childChannelId, childMessageId]]) {
      const pin = await communityFixtureFetch(WEB_URL + "/api/community/channels/" + channel + "/pins", {
        method: "POST", headers: { Cookie: actors.sessionCookie("alice"), Origin: WEB_URL, "Content-Type": "application/json" },
        body: JSON.stringify({ messageId }),
      })
      expect(pin.status).toBe(201)
    }
    const { page } = await asUser("alice")
    const textPins = page.waitForResponse(response => response.url().endsWith("/api/community/channels/" + channelId + "/pins") && response.request().method() === "GET")
    await page.goto("/c/channels/" + serverId + "/" + channelId)
    const text = await (await textPins).json()
    expect(text.pins).toEqual([{ id: parentMessageId }])
    expect(text.resources.messages.map((message: { id: string }) => message.id).sort()).toEqual([parentMessageId, parentReplyTo].sort())
    await expect(page.getByTestId(tid.composerInput)).toBeVisible()
    await expect(page.getByRole("button", { name: /1 pinned/i })).toBeVisible()
    await page.getByRole("button", { name: "More channel options", exact: true }).click()
    await page.getByRole("menuitemcheckbox", { name: "Pinned messages", exact: true }).click()
    const publishedPins = page.getByRole("dialog", { name: "Pinned Messages", exact: true })
    await expect(publishedPins.getByText("mobile seq command target")).toBeVisible()
    await expect(publishedPins.getByRole("button", { name: "Jump", exact: true })).toBeVisible()
    await expect(page.getByTestId(tid.businessSchemaUpdate)).toHaveCount(0)
    await publishedPins.getByRole("button", { name: "Close", exact: true }).click()
    await expect(publishedPins).toBeHidden()

    await page.goto("/c/me")
    await page.getByRole("button", { name: "Inbox" }).click()
    const marks = page.waitForResponse(response => response.url().includes("/api/community/users/me/marks") && response.request().method() === "GET")
    await page.getByRole("tab", { name: "Marked" }).click()
    const marked = await (await marks).json()
    expect(marked.marked.map((row: { m: { id: string } }) => row.m.id)).toEqual([childMessageId])
    expect(marked.resources.messages.map((message: { id: string }) => message.id).sort()).toEqual([childMessageId, childReplyTo].sort())
    const threadPins = page.waitForResponse(response => response.url().endsWith("/api/community/channels/" + childChannelId + "/pins") && response.request().method() === "GET")
    await page.getByText("mobile child seq target", { exact: true }).click()

    await expect.poll(() => new URL(page.url()).pathname).toBe("/c/channels/" + serverId + "/" + childChannelId)
    const thread = await (await threadPins).json()
    expect(thread.pins).toEqual([{ id: childMessageId }])
    expect(thread.resources.messages.map((message: { id: string }) => message.id).sort()).toEqual([childMessageId, childReplyTo].sort())
    await expect.poll(() => new URL(page.url()).searchParams.has("seq")).toBe(false)
    await expectSeqTargetVisible(page, childMessageId, "mobile child seq target")
    await expect(page.getByTestId(tid.businessSchemaUpdate)).toHaveCount(0)
  })

  test("Festive Lights server theme keeps message panel top fairy lights visible on mobile and desktop", async ({ caseActors }) => {
    test.setTimeout(120_000)

    const actors = await caseActors(["alice"])
    const { asUser } = actors
    const { seedServer, seedChannel, seedMessage } = actors.seed

    const serverId = await seedServer("alice", `Festive Lights ${Date.now()}`)
    const channelId = await seedChannel("alice", serverId, "cozy-chat")
    await seedMessage("alice", channelId, "Welcome to the Festive Lights cabin!")
    await seedMessage("alice", channelId, "Checking the top fairy lights on mobile and desktop.")

    const { page } = await asUser("alice")
    await page.goto(`/c/channels/${serverId}`)
    const patchRes = await page.evaluate(async ({ id, headers }) => {
      const res = await fetch(`/api/community/servers/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ theme: "festive-lights" }),
      })
      return res.status
    }, { id: serverId, headers: CURRENT_COMMUNITY_FIXTURE_HEADERS })
    expect(patchRes).toBe(200)

    // Reload at 390x844 mobile list view: default Light user immediately gets native Light Festive Lights
    // with visible fairy-light sidebar decorations and no dark opt-in required.
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(`/c/channels/${serverId}`)
    const channelRow = page.getByTestId(tid.channelRow(channelId))
    await expect(channelRow).toBeVisible({ timeout: 20_000 })
    const appSurface = page.locator('[data-slot="community-app-surface"]')
    await expect(appSurface).toHaveAttribute("data-alook-theme", "festive-lights")
    await expect(appSurface).toHaveAttribute("data-theme-mode", "light")
    await expect(page.locator('[data-theme-decoration="festive-lights-sidebar"]')).toBeVisible({ timeout: 20_000 })

    // Tap into the channel (message panel) on mobile.
    await channelRow.click()
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/c/channels/${serverId}/${channelId}`)
    await expect(page.getByTestId(tid.composerInput)).toBeVisible({ timeout: 20_000 })
    await expect(page.getByText("Welcome to the Festive Lights cabin!")).toBeVisible({ timeout: 20_000 })

    // Strictly 1 main decoration exists (no duplicate SVG gradient IDs) and lives
    // inside the active mobile page content above the opaque SwipePopup surface.
    const mobileMainDecos = page.locator('[data-theme-decoration="festive-lights-main"]')
    await expect(mobileMainDecos).toHaveCount(1, { timeout: 20_000 })
    const mobileNestedDeco = page.locator('[data-mobile-page-active="true"] [data-slot="mobile-page-content"] [data-theme-decoration="festive-lights-main"]')
    await expect(mobileNestedDeco).toHaveCount(1)
    await expect(mobileNestedDeco).toBeVisible()

    const mobileSvgBox = await mobileNestedDeco.locator("svg").first().boundingBox()
    expect(mobileSvgBox).not.toBeNull()
    expect(mobileSvgBox!.width).toBeGreaterThan(300)
    expect(mobileSvgBox!.height).toBeGreaterThan(20)
    expect(mobileSvgBox!.y).toBeGreaterThanOrEqual(40)
    expect(mobileSvgBox!.y).toBeLessThanOrEqual(60)

    const mobileLayerCheck = await page.evaluate(() => {
      const backdrop = document.querySelector<HTMLElement>('[data-mobile-page-active="true"] [data-slot="mobile-page-content"] [data-slot="community-main-backdrop"]')
      const target = document.querySelector<HTMLElement>('[data-mobile-page-active="true"] [data-slot="mobile-page-content"] [data-community-target-href]')
      const header = document.querySelector<HTMLElement>('[data-mobile-page-active="true"] header[role="banner"]')
      return {
        backdropZ: backdrop ? getComputedStyle(backdrop).zIndex : null,
        headerZ: header ? getComputedStyle(header).zIndex : null,
        backdropDisplay: backdrop ? getComputedStyle(backdrop).display : null,
        backdropAfterTarget: Boolean(backdrop && target && (target.compareDocumentPosition(backdrop) & Node.DOCUMENT_POSITION_FOLLOWING)),
      }
    })
    expect(mobileLayerCheck).toEqual({
      backdropZ: "20",
      headerZ: "30",
      backdropDisplay: "block",
      backdropAfterTarget: true,
    })

    // Verify Festive Lights mobile send button visual key stays compact (32px) with clean clearance
    // inside the composer border in both idle (empty) and active (typing) states.
    const checkFestiveLightsSendClearance = async () => page.evaluate(() => {
      const base = document.querySelector<HTMLElement>('[data-mobile-page-active="true"] [data-slot="community-composer-base"]')
        ?? document.querySelector<HTMLElement>('[data-slot="community-composer-base"]')
      const btn = base?.querySelector<HTMLElement>('[data-composer-send-size]')
      const fill = btn?.querySelector<HTMLElement>('[data-slot="composer-send-fill"]')
      if (!base || !btn || !fill) return null
      const baseRect = base.getBoundingClientRect()
      const fillRect = fill.getBoundingClientRect()
      const btnStyle = getComputedStyle(btn)
      return {
        outerShadow: btnStyle.boxShadow,
        outerBgImage: btnStyle.backgroundImage,
        fillHeight: Math.round(fillRect.height),
        bottomClearance: Math.round(baseRect.bottom - fillRect.bottom),
        rightClearance: Math.round(baseRect.right - fillRect.right),
      }
    })

    // Verify idle right-side memes trigger stays compact (32px) alongside the Festive Lights send keycap
    // with clean clearance inside the Festive Lights composer border.
    const mobileComposerMemesTrigger = page
      .locator('[data-mobile-page-active="true"] [data-slot="community-composer-base"]')
      .getByTestId(tid.composerMemesTrigger)
    await expect(mobileComposerMemesTrigger).toBeVisible({ timeout: 20_000 })
    const mobileIdleMemes = await page.evaluate((memesTestId) => {
      const base = document.querySelector<HTMLElement>('[data-mobile-page-active="true"] [data-slot="community-composer-base"]')
        ?? document.querySelector<HTMLElement>('[data-slot="community-composer-base"]')
      const btn = base?.querySelector<HTMLElement>(`[data-testid="${memesTestId}"]`)
      if (!base || !btn) return null
      const baseRect = base.getBoundingClientRect()
      const btnRect = btn.getBoundingClientRect()
      return {
        height: Math.round(btnRect.height),
        bottomClearance: Math.round(baseRect.bottom - btnRect.bottom),
        rightClearance: Math.round(baseRect.right - btnRect.right),
      }
    }, tid.composerMemesTrigger)
    expect(mobileIdleMemes).not.toBeNull()
    expect(mobileIdleMemes!.height).toBeLessThanOrEqual(34)
    expect(mobileIdleMemes!.bottomClearance).toBeGreaterThanOrEqual(8)
    expect(mobileIdleMemes!.rightClearance).toBeGreaterThanOrEqual(8)

    await page.getByTestId(tid.composerInput).click()
    await page.keyboard.type("Festive Studio!")
    await expect(page.getByTestId(tid.composerSend)).toBeEnabled({ timeout: 10_000 })
    const mobileTyping = await checkFestiveLightsSendClearance()
    expect(mobileTyping).not.toBeNull()
    expect(mobileTyping!.outerShadow).toBe("none")
    expect(mobileTyping!.fillHeight).toBeLessThanOrEqual(34)
    expect(mobileTyping!.bottomClearance).toBeGreaterThanOrEqual(8)
    expect(mobileTyping!.rightClearance).toBeGreaterThanOrEqual(8)

    // Verify desktop (1280x800) also shows strictly 1 visible fairy-lights garland above the message list
    // and clean composer send clearance.
    await page.setViewportSize({ width: 1280, height: 800 })
    await expect(page.locator('[data-theme-decoration="festive-lights-main"]')).toHaveCount(1, { timeout: 20_000 })
    await expect(page.locator('[data-theme-decoration="festive-lights-main"]')).toBeVisible()
    const desktopSvgBox = await page.locator('[data-theme-decoration="festive-lights-main"] svg').first().boundingBox()
    expect(desktopSvgBox).not.toBeNull()
    expect(desktopSvgBox!.width).toBeGreaterThan(600)
    expect(desktopSvgBox!.height).toBeGreaterThan(20)
    expect(desktopSvgBox!.y).toBeGreaterThanOrEqual(40)
    expect(desktopSvgBox!.y).toBeLessThanOrEqual(60)
    const desktopTyping = await checkFestiveLightsSendClearance()
    expect(desktopTyping).not.toBeNull()
    expect(desktopTyping!.outerShadow).toBe("none")
    expect(desktopTyping!.fillHeight).toBeLessThanOrEqual(34)
    expect(desktopTyping!.bottomClearance).toBeGreaterThanOrEqual(8)
    expect(desktopTyping!.rightClearance).toBeGreaterThanOrEqual(8)

    // Same-polarity Light shell + native Light Festive Lights syncs the active sidebar seam cleanly,
    // while explicit cross-polarity dark opt-in must never bleed dark --sidebar into --shell-active-sidebar-bg.
    const lightSeamBg = await page.evaluate(() =>
      document.querySelector<HTMLElement>('[data-slot="community-shell-root"]')?.style.getPropertyValue("--shell-active-sidebar-bg") ?? "",
    )
    expect(lightSeamBg).not.toBe("")

    await page.evaluate((id) => {
      window.localStorage.setItem("alook-server-theme-mode-overrides", JSON.stringify({ [id]: "dark" }))
    }, serverId)
    await page.reload()
    await expect(appSurface).toHaveAttribute("data-alook-theme", "festive-lights")
    await expect(appSurface).toHaveAttribute("data-theme-mode", "dark")
    const darkSeamBg = await page.evaluate(() =>
      document.querySelector<HTMLElement>('[data-slot="community-shell-root"]')?.style.getPropertyValue("--shell-active-sidebar-bg") ?? "",
    )
    expect(darkSeamBg).toBe("")
  })
})
