import { CURRENT_COMMUNITY_FIXTURE_HEADERS, confirmCommunityFixtureApiResponse } from "./_fixtures/business-contract"
import { test, expect } from "./_fixtures/case-fixture"
import { tid } from "./_fixtures/testids"
import { prepareCase } from "./_fixtures/bot-profile-audit"
import { connectMachine } from "./_fixtures/community-machine"

import type { CaseActors } from "./_fixtures/case-fixture"

// Journey 6 — channel / member administration + the eject branch (needs a
// second identity). Focuses on member list presence and non-member ejection.
test.describe("channel & member admin", () => {
  async function prepareCase1(actors: CaseActors) {
    const { seedServer, seedChannel, seedJoinServer } = actors.seed
    const serverId: string = await seedServer("alice", `Admin ${Date.now()}`)
    const channelId: string = await seedChannel("alice", serverId, "admin-chan")
    await seedJoinServer("alice", "bob", serverId)
    return { serverId, channelId }
  }

  test("a non-member is ejected when hitting the server URL directly", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob", "carol"])
    const { asUser } = actors
    const { serverId, channelId } = await prepareCase1(actors)

    // Carol is not a member of Alice's server.
    const { page } = await asUser("carol")
    await page.goto(`/c/channels/${serverId}/${channelId}`)
    // She's redirected away from the server she can't access.
    await expect(page).not.toHaveURL(new RegExp(`/channels/${serverId}/${channelId}$`), { timeout: 20_000 })
    await expect(page.getByTestId(tid.userBar)).toBeVisible()
    await expect(page.getByTestId(tid.composerInput)).toHaveCount(0)
    const denied = await page.request.get(`/api/community/channels/${channelId}`, { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS })
    expect(denied.status()).toBe(403)
  })

  test("the member list shows server members", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser, userId } = actors
    const { serverId, channelId } = await prepareCase1(actors)

    const { page } = await asUser("alice")
    await page.goto(`/c/channels/${serverId}/${channelId}`)
    await page.waitForURL(new RegExp(channelId), { timeout: 20_000 , waitUntil: "commit" })
    // Open the members panel via the channel header.
    await page.getByRole("button", { name: /member/i }).first().click()
    await expect(page.getByTestId(tid.memberRow(userId("bob")))).toBeVisible({ timeout: 15_000 })
  })

  test("Channels loads only on selection and lists private metadata without granting content access", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser, userId } = actors
    const { seedChannel, seedCategory, seedMessage, seedThread, memberInfo } = actors.seed
    const { serverId, channelId } = await prepareCase1(actors)

    const categoryId = await seedCategory("alice", serverId, `Directory QA ${Date.now()}`, { private: true })
    const privateName = "bob-private-channel-with-a-very-long-name-for-mobile-review"
    const privateId = await seedChannel("bob", serverId, privateName, "forum", categoryId)
    const root = await seedMessage("alice", channelId, "Thread root")
    const childId = await seedThread("alice", root, "Child excluded")
    const { page } = await asUser("alice")
    const adminPath = `/api/community/servers/${serverId}/channels/admin`
    const requests: string[] = []
    const responses: number[] = []
    let abortedRequests = 0
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === adminPath) requests.push(request.url())
    })
    page.on("response", (response) => {
      if (new URL(response.url()).pathname === adminPath) responses.push(response.status())
    })
    page.on("requestfailed", (request) => {
      if (new URL(request.url()).pathname === adminPath && request.failure()?.errorText === "net::ERR_ABORTED") abortedRequests += 1
    })
    await page.goto(`/c/channels/${serverId}/${channelId}`)
    await expect(page.getByTestId(tid.composerInput)).toBeVisible()
    expect(requests).toHaveLength(0)
    await page.getByTestId(tid.serverIcon(serverId)).click({ button: "right" })
    await page.getByTestId(tid.serverSettingsOpen).click()
    await expect(page.getByTestId(tid.settingsShell)).toBeVisible()
    expect(requests).toHaveLength(0)
    const membersPanel = page.getByRole("tabpanel", { name: "Members" })
    const expectFiniteMembersFrame = async () => {
      await expect(membersPanel.getByRole("listitem").first()).toBeVisible()
      await expect.poll(() => membersPanel.evaluate((panel) => {
        const content = panel.parentElement!
        const style = getComputedStyle(content)
        const availableHeight = content.clientHeight
          - Number.parseFloat(style.paddingTop)
          - Number.parseFloat(style.paddingBottom)
        const frame = panel.getBoundingClientRect()
        const scrollport = panel.querySelector('[role="listitem"]')!
          .closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!
        const scrollFrame = scrollport.getBoundingClientRect()
        return {
          panelFillsContent: availableHeight > 0 && Math.abs(frame.height - availableHeight) <= 1,
          scrollportFillsRemainingFrame: scrollport.clientHeight > 0
            && scrollFrame.top >= frame.top
            && Math.abs(scrollFrame.bottom - frame.bottom) <= 1,
          scrollOwner: getComputedStyle(scrollport).overflowY === "auto",
        }
      })).toEqual({
        panelFillsContent: true,
        scrollportFillsRemainingFrame: true,
        scrollOwner: true,
      })
    }
    await page.getByTestId(tid.settingsTab("members")).click()
    await expectFiniteMembersFrame()
    expect(requests).toHaveLength(0)
    const bob = await memberInfo("alice", serverId, userId("bob"))
    const searchInput = membersPanel.getByPlaceholder("Search members")
    const searchResponse = page.waitForResponse((res) => {
      const url = new URL(res.url())
      return url.pathname === `/api/community/servers/${serverId}/members/search`
        && url.searchParams.get("q") === bob.name
    })
    await searchInput.fill(bob.name)
    const searched = await searchResponse
    expect(searched.status()).toBe(200)
    const searchData = await searched.json() as { members: { id: string; userId: string }[] }
    expect(searchData.members).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: bob.id, userId: userId("bob") }),
    ]))
    await expect(page.getByTestId(tid.settingsShell)).toBeVisible()
    await expect(searchInput).toHaveValue(bob.name)
    await expect(membersPanel.getByRole("listitem").filter({ hasText: bob.name })
      .getByRole("button", { name: "Member", exact: true })).toBeVisible()
    await searchInput.fill("")
    await expect(searchInput).toHaveValue("")
    await expect(membersPanel.getByRole("listitem").filter({ hasText: "Owner" }).first()).toBeVisible()
    await expectFiniteMembersFrame()
    expect(requests).toHaveLength(0)
    const response = page.waitForResponse((res) => new URL(res.url()).pathname === adminPath)
    await page.getByTestId(tid.settingsTab("channels")).click()
    const result = await response
    expect(result.status()).toBe(200)
    const data = await result.json() as { channels: { id: string; creator: { handle: string } | null; createdAt: string }[] }
    expect(data.channels.map((row) => row.id)).toContain(privateId)
    expect(data.channels.map((row) => row.id)).not.toContain(childId)
    const row = page.getByTestId(tid.settingsChannel(privateId))
    await expect(row).toBeVisible()
    await expect(row).toContainText(privateName)
    await expect(row).toContainText(`@${data.channels.find((channel) => channel.id === privateId)!.creator!.handle}`)
    await expect(row.locator("time")).toHaveAttribute("datetime", data.channels.find((channel) => channel.id === privateId)!.createdAt)
    await expect(row.getByRole("link")).toHaveCount(0)
    expect(responses).toEqual([200])
    await expect.poll(() => requests.length - abortedRequests).toBe(1)
    await page.setViewportSize({ width: 390, height: 844 })
    const label = row.locator(`span[title="${privateName}"]`)
    await expect.poll(async () => label.evaluate((element) => {
      const style = getComputedStyle(element)
      return element.getBoundingClientRect().height > Number.parseFloat(style.lineHeight)
        && element.scrollWidth <= element.clientWidth + 1
        && element.scrollHeight <= element.clientHeight + 1
    })).toBe(true)
    const metadata = row.locator("time").locator("..")
    await expect.poll(async () => metadata.evaluate((element) => {
      const pill = element.querySelector("span[title]")!
      const time = element.querySelector("time")!
      const a = pill.getBoundingClientRect(), b = time.getBoundingClientRect()
      return Math.abs((a.top + a.bottom) / 2 - (b.top + b.bottom) / 2) < 2
        && element.scrollWidth <= element.clientWidth + 1
    })).toBe(true)
    const category = page.getByRole("region", { name: /^Group: Directory QA/ })
    await expect(category.getByLabel("Private group")).toBeVisible()
    const toggle = category.getByRole("button", { name: /^Group: Directory QA/ })
    await toggle.click()
    await expect(row).toHaveCount(0)
    await toggle.click()
    await expect(row).toBeVisible()
    expect(responses).toEqual([200])
    const messages = await confirmCommunityFixtureApiResponse(page.request.get(`/api/community/channels/${privateId}/messages`, { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS }))
    expect(messages.status()).toBe(403)
    await page.getByTestId(tid.settingsTab("members")).click()
    await expectFiniteMembersFrame()
    await page.getByTestId(tid.settingsClose).click()
    await expect(page.getByTestId(tid.channelRow(privateId))).toHaveCount(0)
  })

  test("ordinary members open personal Server Settings tabs but cannot see admin tabs or access the admin list", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { serverId, channelId } = await prepareCase1(actors)

    const { page } = await asUser("bob")
    await page.goto(`/c/channels/${serverId}/${channelId}`)
    await expect(page.getByTestId(tid.composerInput)).toBeVisible()

    // Rail context menu opens Server Settings directly on personal tabs for ordinary members.
    await page.getByTestId(tid.serverIcon(serverId)).click({ button: "right" })
    await expect(page.getByTestId(tid.serverSettingsOpen)).toBeVisible()
    await expect(page.getByTestId(tid.serverNotificationsOpen)).toBeVisible()
    await page.getByTestId(tid.serverNotificationsOpen).click()
    await expect(page.getByTestId(tid.settingsShell)).toBeVisible()
    await expect(page.getByTestId(tid.settingsTab("notifications"))).toBeVisible()
    await expect(page.getByTestId(tid.settingsTab("bot-privacy"))).toBeVisible()
    await expect(page.getByTestId(tid.settingsTab("overview"))).toHaveCount(0)
    await expect(page.getByTestId(tid.settingsTab("trust"))).toHaveCount(0)
    await expect(page.getByTestId(tid.settingsTab("channels"))).toHaveCount(0)
    await expect(page.getByTestId(tid.settingsTab("members"))).toHaveCount(0)
    await expect(page.getByTestId(tid.settingsTab("invites"))).toHaveCount(0)
    await page.keyboard.press("Escape")
    await expect(page.getByTestId(tid.settingsShell)).toHaveCount(0)

    // Direct ?settings=1 navigation opens only personal tabs for a non-admin and never exposes admin routes.
    await page.goto(`/c/channels/${serverId}/${channelId}?settings=1`)
    await expect(page.getByTestId(tid.settingsShell)).toBeVisible()
    await expect(page.getByTestId(tid.settingsTab("notifications"))).toBeVisible()
    await expect(page.getByTestId(tid.settingsTab("channels"))).toHaveCount(0)
    await expect(page.getByTestId(tid.settingsTab("trust"))).toHaveCount(0)
    await page.keyboard.press("Escape")
    const result = await confirmCommunityFixtureApiResponse(page.request.get(`/api/community/servers/${serverId}/channels/admin`, { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS }))
    expect(result.status()).toBe(403)
  })

  test("Trust policies, read-only channels, personal bot privacy, and ownership transfer work end-to-end", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { serverId, channelId } = await prepareCase1(actors)

    const { page: alicePage } = await asUser("alice")
    await alicePage.goto(`/c/channels/${serverId}/${channelId}`)
    await expect(alicePage.getByTestId(tid.composerInput)).toBeVisible()

    // 1. Open Server Settings -> Trust and configure Access + Notifications policies.
    await alicePage.getByTestId(tid.serverIcon(serverId)).click({ button: "right" })
    await alicePage.getByTestId(tid.serverSettingsOpen).click()
    await expect(alicePage.getByTestId(tid.settingsShell)).toBeVisible()
    await alicePage.getByTestId(tid.settingsTab("trust")).click()
    await expect(alicePage.getByTestId(tid.serverTrustPanel)).toBeVisible()

    const invitePatch = alicePage.waitForResponse((res) =>
      new URL(res.url()).pathname === `/api/community/servers/${serverId}`
      && res.request().method() === "PATCH",
    )
    await alicePage.getByRole("radio", { name: /Only admins & owner/i }).first().click()
    expect((await invitePatch).status()).toBe(200)

    await alicePage.getByTestId(tid.serverTrustTabNotifications).click()
    const defaultNotifPatch = alicePage.waitForResponse((res) =>
      new URL(res.url()).pathname === `/api/community/servers/${serverId}`
      && res.request().method() === "PATCH",
    )
    await alicePage.getByRole("radio", { name: /Only @mentions/i }).click()
    expect((await defaultNotifPatch).status()).toBe(200)

    // Verify zero horizontal overflow on mobile (390x844) inside Trust settings.
    await alicePage.setViewportSize({ width: 390, height: 844 })
    await expect.poll(() => alicePage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true)
    await alicePage.setViewportSize({ width: 1280, height: 800 })

    // 2. Mark channel read-only via PATCH (verified UI toggle in DOM tests) and confirm Bob sees read-only badge + banner.
    const readOnlyPatch = await alicePage.request.patch(`/api/community/channels/${channelId}`, {
      headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
      data: { postingPolicy: "admins_only" },
    })
    expect(readOnlyPatch.status()).toBe(200)

    const { page: bobPage } = await asUser("bob")
    await bobPage.goto(`/c/channels/${serverId}/${channelId}`)
    await expect(bobPage.getByTestId(tid.channelReadOnlyBadge)).toBeVisible({ timeout: 15_000 })
    await expect(bobPage.getByTestId(tid.channelReadOnlyBanner)).toBeVisible()
    await expect(bobPage.getByTestId(tid.composerInput)).toHaveCount(0)

    // Bob's Server Settings reflects server default + exposes Bot privacy tab inside Server Settings.
    await bobPage.getByTestId(tid.serverIcon(serverId)).click({ button: "right" })
    await bobPage.getByTestId(tid.serverSettingsOpen).click()
    await expect(bobPage.getByTestId(tid.settingsShell)).toBeVisible()
    await expect(bobPage.getByRole("radio", { name: /Use server default \(Only @mentions\)/i })).toBeVisible()
    await expect(bobPage.getByText(/Choose which messages in .* notify you\./i)).toBeVisible()
    await bobPage.getByTestId(tid.settingsTab("bot-privacy")).click()
    await expect(bobPage.getByTestId(tid.serverBotPrivacySwitch)).toBeVisible()
    await bobPage.keyboard.press("Escape")

    // 3. Alice transfers ownership to Bob via Trust -> Ownership.
    await alicePage.getByTestId(tid.serverTrustTabOwnership).click()
    const transferBtn = alicePage.getByRole("button", { name: "Transfer", exact: true }).first()
    await expect(transferBtn).toBeVisible({ timeout: 15_000 })
    await transferBtn.click()
    const transferResp = alicePage.waitForResponse((res) =>
      new URL(res.url()).pathname === `/api/community/servers/${serverId}/transfer-ownership`
      && res.request().method() === "POST",
    )
    await alicePage.getByRole("button", { name: "Transfer ownership" }).click()
    expect((await transferResp).status()).toBe(200)
    await expect(alicePage.getByText(/Only the server owner can transfer ownership/i)).toBeVisible({ timeout: 15_000 })
  })

  test("Server Settings Notifications lists only owned bots in that server and falls back to You when removed", async ({ caseActors, caseResources }) => {
    const actors = await caseActors(["alice"])
    const { asUser } = actors
    const { seedServer, seedChannel } = actors.seed
    const { pairMachine, createBot, jsonRequest, headersFor } = await prepareCase(actors, caseResources)

    const suffix = Date.now().toString(36)
    const serverId = await seedServer("alice", `Notif Bots ${suffix}`)
    const channelId = await seedChannel("alice", serverId, "general")
    const { credential, machineId } = await pairMachine()
    const machine = connectMachine(credential, caseResources, { machineId, headers: headersFor("alice") })
    await machine.opened
    try {
      const inServerBotName = `InServer ${suffix}`
      const outsideBotName = `Outside ${suffix}`
      const inServerBotId = await createBot(machineId, inServerBotName)
      await createBot(machineId, outsideBotName)

      const added = await jsonRequest<{ member: { id: string; userId: string } }>(
        "alice",
        `/api/community/servers/${serverId}/members`,
        { method: "POST", body: JSON.stringify({ userId: inServerBotId }) },
      )
      expect(added.member.userId).toBe(inServerBotId)

      const { page } = await asUser("alice")
      await page.goto(`/c/channels/${serverId}/${channelId}`)
      await page.waitForURL(new RegExp(channelId), { timeout: 20_000, waitUntil: "commit" })

      await page.getByTestId(tid.serverIcon(serverId)).click({ button: "right" })
      const prefsPromise = page.waitForResponse((res) =>
        new URL(res.url()).pathname === `/api/community/servers/${serverId}/my-preferences`
        && res.request().method() === "GET",
      )
      await page.getByTestId(tid.serverSettingsOpen).click()
      await expect(page.getByTestId(tid.settingsShell)).toBeVisible({ timeout: 15_000 })
      await page.getByTestId(tid.settingsTab("notifications")).click()
      const prefsRes = await prefsPromise
      expect(prefsRes.status()).toBe(200)
      expect((await prefsRes.json() as { memberOwnedBotIds: string[] }).memberOwnedBotIds).toEqual([inServerBotId])

      await expect(page.getByRole("tab", { name: "You", exact: true })).toBeVisible({ timeout: 15_000 })
      await expect(page.getByRole("tab", { name: inServerBotName, exact: true })).toBeVisible()
      await expect(page.getByRole("tab", { name: outsideBotName, exact: true })).toHaveCount(0)

      await page.getByRole("tab", { name: inServerBotName, exact: true }).click()
      await expect(
        page.getByText(new RegExp(`Choose which messages in .* wake ${inServerBotName} up\\.`)),
      ).toBeVisible()
      const mentionsRadio = page.getByRole("radio", { name: /Only when @mentioned/i })
      await expect(mentionsRadio).not.toHaveAttribute("aria-disabled", "true", { timeout: 15_000 })
      const botPutPromise = page.waitForResponse((res) =>
        new URL(res.url()).pathname === `/api/community/bots/${inServerBotId}/notifications/server/${serverId}`
        && res.request().method() === "PUT",
      )
      await mentionsRadio.click()
      expect((await botPutPromise).status()).toBe(200)

      // Verify zero horizontal overflow on mobile (390x844) inside Notifications settings.
      await page.setViewportSize({ width: 390, height: 844 })
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true)
      await page.setViewportSize({ width: 1280, height: 800 })

      // Remove the in-server bot and confirm live WS invalidation hides it and falls back to You.
      const removeRes = await page.request.delete(
        `/api/community/servers/${serverId}/members/${added.member.id}`,
        { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS },
      )
      expect(removeRes.status()).toBe(204)
      await expect(page.getByRole("tab", { name: inServerBotName, exact: true })).toHaveCount(0, { timeout: 15_000 })
      await expect(page.getByRole("tab", { name: "You", exact: true })).toHaveCount(0)
      await expect(page.getByText(/Choose which messages in .* notify you\./i)).toBeVisible()
    } finally {
      await machine.close()
    }
  })

  test("Read-only channel create toggle, composer notice, and Member List allowed-posters management work live across Desktop and Mobile", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob", "carol"])
    const { asUser, userId } = actors
    const { seedServer, seedChannel, seedJoinServer } = actors.seed

    const serverId = await seedServer("alice", `ReadOnly ${Date.now()}`)
    const generalId = await seedChannel("alice", serverId, "general")
    await seedJoinServer("alice", "bob", serverId)
    await seedJoinServer("alice", "carol", serverId)
    const bobId = userId("bob")
    const carolId = userId("carol")

    const { page: alicePage } = await asUser("alice")
    await alicePage.goto(`/c/channels/${serverId}/${generalId}`)
    await alicePage.waitForURL(new RegExp(generalId), { timeout: 20_000, waitUntil: "commit" })
    await expect(alicePage.getByTestId(tid.composerInput)).toBeVisible({ timeout: 15_000 })

    // 1. Open Create channel dialog from sidebar context menu, expand Advanced, and toggle Read-only ON.
    await alicePage.getByTestId(tid.channelSidebarScroll).click({ button: "right", position: { x: 80, y: 260 } })
    await alicePage.getByRole("menuitem", { name: "Create channel" }).click()
    await expect(alicePage.getByTestId(tid.createChannelAdvancedToggle)).toBeVisible({ timeout: 10_000 })
    await alicePage.getByLabel("Channel name").fill("announcements")
    await alicePage.getByTestId(tid.createChannelAdvancedToggle).click()
    await expect(alicePage.getByTestId(tid.channelReadOnlySwitch)).toBeVisible({ timeout: 5_000 })
    await alicePage.getByTestId(tid.channelReadOnlySwitch).click()
    await expect(alicePage.getByTestId(tid.channelReadOnlySwitch)).toHaveAttribute("aria-checked", "true")
    const createChannelResPromise = alicePage.waitForResponse((res) =>
      new URL(res.url()).pathname === "/api/community/channels"
      && res.request().method() === "POST",
    )
    await alicePage.getByTestId(tid.createChannelSubmit).click()
    const createChannelRes = await createChannelResPromise
    expect(createChannelRes.status()).toBe(201)
    const createdBody = (await createChannelRes.json()) as { channel: { id: string; postingPolicy: string } }
    expect(createdBody.channel.postingPolicy).toBe("admins_only")
    const announcementsId = createdBody.channel.id

    // 2. Verify sidebar lock icon, non-clickable header badge, and right-aligned clickable Read-only chip above composer.
    const announcementsRow = alicePage.getByTestId(tid.channelRow(announcementsId))
    const announcementsLock = alicePage.getByTestId(tid.channelRowReadOnly(announcementsId))
    await expect(announcementsLock).toBeVisible({ timeout: 15_000 })
    await expect(announcementsRow).toHaveAttribute("data-channel-tree-row", announcementsId)
    await expect(announcementsRow).toHaveCSS("border-radius", "10px")
    await expect(announcementsLock).not.toHaveAttribute("data-channel-tree-row")
    await expect(announcementsLock).toHaveCSS("border-radius", "0px")
    await expect(alicePage.getByTestId(tid.channelReadOnlyBadge)).toBeVisible({ timeout: 15_000 })
    await expect(alicePage.getByTestId(tid.channelReadOnlyWriterNotice)).toContainText("Read-only")
    await expect(alicePage.getByTestId(tid.composerInput)).toBeVisible()

    // Click the Read-only chip above the composer to open right-hand Member List with Can post / Read-only switch tabs.
    await alicePage.getByTestId(tid.channelReadOnlyManagePosters).click()
    await expect(alicePage.getByTestId(tid.memberListTabCanPost)).toContainText("Can post")
    await expect(alicePage.getByTestId(tid.memberListTabCanPost)).toContainText("1")
    await expect(alicePage.getByTestId(tid.memberListTabReadOnly)).toContainText("Read-only")
    await expect(alicePage.getByTestId(tid.memberListTabReadOnly)).toContainText("2")

    // Switch to Read-only tab -> Bob and Carol appear -> right-click Bob to see "Allow posting".
    await alicePage.getByTestId(tid.memberListTabReadOnly).click()
    await expect(alicePage.getByTestId(tid.memberRow(bobId))).toBeVisible({ timeout: 15_000 })
    await expect(alicePage.getByTestId(tid.memberRow(carolId))).toBeVisible()
    await alicePage.getByTestId(tid.memberRow(bobId)).click({ button: "right" })
    await expect(alicePage.getByTestId(tid.memberPosterToggleMenuItem(bobId))).toContainText("Allow posting")

    // 3. Bob opens #announcements and sees Read-only banner (no composer) + 403 on direct POST.
    const { page: bobPage } = await asUser("bob")
    await bobPage.goto(`/c/channels/${serverId}/${announcementsId}`)
    await expect(bobPage.getByTestId(tid.channelReadOnlyBadge)).toBeVisible({ timeout: 15_000 })
    await expect(bobPage.getByTestId(tid.channelReadOnlyBanner)).toContainText(
      /This channel is read-only\. Only admins and allowed posters can post\./i,
    )
    await expect(bobPage.getByTestId(tid.composerInput)).toHaveCount(0)
    const blockedPost = await bobPage.request.post(`/api/community/channels/${announcementsId}/messages`, {
      headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
      data: { content: "should be blocked" },
    })
    expect(blockedPost.status()).toBe(403)

    // 4. Alice clicks "Allow posting" from Bob's context menu -> Bob moves to Can post tab and unlocks live via WS!
    const grantResPromise = alicePage.waitForResponse((res) =>
      new URL(res.url()).pathname === `/api/community/channels/${announcementsId}/permissions/${bobId}`
      && res.request().method() === "PUT",
    )
    await alicePage.getByTestId(tid.memberPosterToggleMenuItem(bobId)).click()
    expect((await grantResPromise).status()).toBe(200)
    await expect(alicePage.getByTestId(tid.memberListTabCanPost)).toContainText("2", { timeout: 15_000 })
    await expect(alicePage.getByTestId(tid.memberListTabReadOnly)).toContainText("1")
    await alicePage.getByTestId(tid.memberListTabCanPost).click()
    await expect(alicePage.getByTestId(tid.memberRow(bobId))).toBeVisible({ timeout: 15_000 })
    await expect(alicePage.getByTestId(tid.channelReadOnlyWriterNotice)).toContainText("Read-only")

    // Bob's UI unlocks live without reload (static non-clickable Read-only indicator)!
    await expect(bobPage.getByTestId(tid.composerInput)).toBeVisible({ timeout: 15_000 })
    await expect(bobPage.getByTestId(tid.channelReadOnlyWriterNotice)).toContainText("Read-only")
    await expect(bobPage.getByTestId(tid.channelReadOnlyManagePosters)).toHaveCount(0)
    await bobPage.getByTestId(tid.composerInput).click()
    await bobPage.keyboard.type("Release notes from allowed poster!")
    await bobPage.keyboard.press("Enter")
    await expect(bobPage.getByText("Release notes from allowed poster!")).toBeVisible({ timeout: 15_000 })
    await expect(alicePage.getByText("Release notes from allowed poster!")).toBeVisible({ timeout: 15_000 })

    // 5. Mobile (390x844) visual verification + zero horizontal overflow.
    await alicePage.setViewportSize({ width: 390, height: 844 })
    await expect(alicePage.getByTestId(tid.memberListTabCanPost)).toBeVisible({ timeout: 10_000 })
    await expect.poll(() => alicePage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true)
    await alicePage.setViewportSize({ width: 1280, height: 800 })

    // 6. Alice right-clicks Bob in Can post tab -> Set to read-only -> Bob returns to read-only banner live!
    await alicePage.getByTestId(tid.memberRow(bobId)).click({ button: "right" })
    await expect(alicePage.getByTestId(tid.memberPosterToggleMenuItem(bobId))).toContainText("Set to read-only")
    const revokeResPromise = alicePage.waitForResponse((res) =>
      new URL(res.url()).pathname === `/api/community/channels/${announcementsId}/permissions/${bobId}`
      && res.request().method() === "DELETE",
    )
    await alicePage.getByTestId(tid.memberPosterToggleMenuItem(bobId)).click()
    expect((await revokeResPromise).status()).toBe(200)
    await expect(bobPage.getByTestId(tid.channelReadOnlyBanner)).toBeVisible({ timeout: 15_000 })
    await expect(bobPage.getByTestId(tid.composerInput)).toHaveCount(0)

    await bobPage.setViewportSize({ width: 390, height: 844 })
    await expect(bobPage.getByTestId(tid.channelReadOnlyBanner)).toBeVisible({ timeout: 10_000 })
    await expect.poll(() => bobPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true)
  })
})
