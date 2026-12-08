import { expectInertBackground } from "./_fixtures/inert-background"
import { expect, test } from "./_fixtures/case-fixture"
import { tid } from "./_fixtures/testids"
import { communityFixtureFetch } from "./_fixtures/business-contract"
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
    await page.getByRole("button", { name: "More channel options", exact: true }).click()
    await page.getByRole("menuitemcheckbox", { name: "Pinned messages", exact: true }).click()
    const publishedPins = page.getByRole("dialog")
    await expect(publishedPins.getByRole("button").filter({ hasText: "mobile seq command target" })).toBeVisible()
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
})
