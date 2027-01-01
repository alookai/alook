import { CURRENT_COMMUNITY_FIXTURE_HEADERS, confirmCommunityFixtureApiResponse } from "./_fixtures/business-contract"
import { expectInertBackground } from "./_fixtures/inert-background"
import type { Locator, Page, Response } from "@playwright/test"
import { AccountAttentionSnapshotSchema } from "@alook/shared"
import { expect, test } from "./_fixtures/case-fixture"
import { composerEditable, gotoAfterUserWsAuth, waitForElementMotion } from "./_fixtures/actions"
import { tid } from "./_fixtures/testids"
import { communityFrameEvents, proxyCommunityWebSockets } from "./_fixtures/community-ws-proxy"

test.describe("server rail unread", () => {
  async function indicatorHeight(indicator: Locator) {
    return indicator.evaluate((element) => element.getBoundingClientRect().height)
  }

  async function expectIndicatorHeight(indicator: Locator, height: number) {
    await expect.poll(() => indicatorHeight(indicator), { timeout: 20_000 }).toBe(height)
  }

  async function combineServers(page: Page, sourceId: string, targetId: string): Promise<string> {
    const source = page.getByTestId(tid.serverIcon(sourceId))
    const target = page.getByTestId(tid.serverIcon(targetId))
    await expect(source).toHaveAttribute("draggable", "true")
    await expect(target).toHaveAttribute("draggable", "true")
    let patchResult: Response | null = null
    for (let attempt = 0; attempt < 3 && patchResult === null; attempt += 1) {
      await page.mouse.move(300, 300)
      await page.evaluate(() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      })
      await waitForElementMotion(source)
      await waitForElementMotion(target)
      const targetBox = await target.boundingBox()
      if (!targetBox) throw new Error("server rail drag target is outside the viewport")
      const patchResponse = page.waitForResponse(
        (candidate: Response) => (
          candidate.request().method() === "PATCH"
          && new URL(candidate.url()).pathname === "/api/community/users/me/server-rail"
        ),
        { timeout: 12_000 },
      ).catch(() => null)
      await source.dragTo(target, {
        targetPosition: { x: targetBox.width / 2, y: targetBox.height / 2 },
        steps: 10,
        force: true,
      })
      const response = await patchResponse
      if (response) {
        patchResult = response
        break
      }
      await expect(page.locator("[data-rail-floating-preview]")).toHaveCount(0)
    }
    expect(patchResult?.status()).toBe(200)
    if (!patchResult) throw new Error("missing server-rail PATCH response")
    const body = await patchResult.json() as { createdFolderIds?: Record<string, string> }
    const folderId = Object.values(body.createdFolderIds ?? {})[0]
    expect(folderId).toBeTruthy()
    expect(folderId).not.toMatch(/^temp_/)
    if (!folderId) throw new Error("missing canonical folder id from server-rail PATCH")
    return folderId
  }

  test("server unread owns exact rail geometry, folder aggregation, read clear, and mobile parity", async ({ caseActors, caseResources }, testInfo) => {
    test.setTimeout(150_000)

    const actors = await caseActors(["alice", "bob"])
    const { asUser, userId } = actors
    const { memberInfo, seedChannel, seedJoinServer, seedMessage, seedServer } = actors.seed

    const stamp = Date.now()
    const foregroundServer = await seedServer("alice", `Unread foreground ${stamp}`)
    const backgroundServer = await seedServer("alice", `Unread background ${stamp}`)
    const neutralServer = await seedServer("alice", `Unread neutral ${stamp}`)
    const foregroundChannel = await seedChannel("alice", foregroundServer, `foreground-${stamp}`)
    const backgroundChannel = await seedChannel("alice", backgroundServer, `background-${stamp}`)
    await seedJoinServer("alice", "bob", foregroundServer)
    await seedJoinServer("alice", "bob", backgroundServer)
    await seedJoinServer("alice", "bob", neutralServer)
    const bobInfo = await memberInfo("alice", backgroundServer, userId("bob"))
    const { page, context } = await asUser("bob")
    const ws = await proxyCommunityWebSockets(context)
    const snapshots: Array<Record<string, unknown>> = []
    actors.onCleanup(async () => {
      try {
        if (testInfo.status !== testInfo.expectedStatus) {
          await testInfo.attach("server-digits-stages.json", {
            body: JSON.stringify({ snapshots, frames: ws.frames }, null, 2), contentType: "application/json",
          })
        }
      } finally {
        await caseResources.closeContext(context)
      }
    })
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.goto(`/c/channels/${foregroundServer}/${foregroundChannel}`)
    await expect(page.getByTestId(tid.serverIcon(backgroundServer))).toBeVisible({ timeout: 30_000 })

    const indicatorBefore = (testId: string) => page.getByTestId(testId)
      .locator('xpath=preceding-sibling::*[@data-slot="community-server-rail-indicator"][1]')
    const foregroundIndicator = page.getByTestId(tid.serverRailIndicator(foregroundServer))
    const homeButton = page.getByTestId(tid.homeButton)
    const homeIndicator = page.getByTestId(tid.homeRailIndicator)
    const addButton = page.getByTestId(tid.serverAdd)
    const addIndicator = indicatorBefore(tid.serverAdd)
    await expectIndicatorHeight(foregroundIndicator, 32)
    await expectIndicatorHeight(homeIndicator, 0)
    await homeButton.hover()
    await expectIndicatorHeight(homeIndicator, 20)
    await page.mouse.move(300, 300)
    await expectIndicatorHeight(homeIndicator, 0)
    await addButton.hover()
    await expectIndicatorHeight(addIndicator, 20)
    await page.mouse.move(300, 300)
    await expectIndicatorHeight(addIndicator, 0)

    const backgroundIndicator = page.getByTestId(tid.serverRailIndicator(backgroundServer))
    await expectIndicatorHeight(backgroundIndicator, 0)
    const firstBody = `background unread ${stamp}`
    await seedMessage("alice", backgroundChannel, firstBody)
    await expectIndicatorHeight(backgroundIndicator, 10)

    const backgroundIcon = page.getByTestId(tid.serverIcon(backgroundServer))
    await backgroundIcon.hover()
    await expectIndicatorHeight(backgroundIndicator, 20)
    await page.mouse.move(300, 300)
    await expectIndicatorHeight(backgroundIndicator, 10)
    await backgroundIcon.focus()
    await expectIndicatorHeight(backgroundIndicator, 20)
    await page.getByTestId(tid.serverIcon(foregroundServer)).focus()
    await expectIndicatorHeight(backgroundIndicator, 10)

    const folderId = await combineServers(page, backgroundServer, neutralServer)
    const folder = page.getByTestId(tid.serverRailFolder(folderId))
    await expect(folder).toBeVisible()
    const folderIndicator = page.getByTestId(tid.serverRailFolderIndicator(folderId))
    await page.mouse.move(300, 300)
    await page.getByRole("link", { name: "Home" }).focus()
    await expectIndicatorHeight(folderIndicator, 0)
    await page.getByTestId(tid.serverIcon(foregroundServer)).focus()
    await expectIndicatorHeight(backgroundIndicator, 10)
    await folder.click()
    await expect(folder).toHaveAttribute("aria-expanded", "false")
    await expect(backgroundIcon).not.toBeInViewport()
    await page.mouse.move(300, 300)
    await page.getByTestId(tid.serverIcon(foregroundServer)).focus()
    await expectIndicatorHeight(folderIndicator, 10)
    await folder.click()
    await expect(backgroundIcon).toBeVisible()
    await page.mouse.move(300, 300)
    await page.getByTestId(tid.serverIcon(foregroundServer)).focus()
    await expectIndicatorHeight(backgroundIndicator, 10)

    await backgroundIcon.click()
    await expectIndicatorHeight(backgroundIndicator, 32)
    await folder.click()
    await expect(folder).toHaveAttribute("aria-expanded", "false")
    await expect(backgroundIcon).not.toBeInViewport()
    await expectIndicatorHeight(folderIndicator, 32)
    await folder.click()
    await expect(backgroundIcon).toBeVisible()
    await expectIndicatorHeight(backgroundIndicator, 32)
    const backgroundChannelRow = page.getByTestId(tid.channelRow(backgroundChannel))
    await expect(backgroundChannelRow).toBeVisible({ timeout: 30_000 })
    const readResponse = page.waitForResponse((response) => (
      response.request().method() === "PUT"
      && new URL(response.url()).pathname === `/api/community/channels/${backgroundChannel}/read`
    ))
    await page.goto(`/c/channels/${backgroundServer}/${backgroundChannel}`)
    await expect(page.getByText(firstBody, { exact: true })).toBeVisible({ timeout: 30_000 })
    expect((await readResponse).status()).toBe(200)
    await page.getByTestId(tid.serverIcon(foregroundServer)).click()
    await expect.poll(() => new URL(page.url()).pathname).toBe(
      `/c/channels/${foregroundServer}/${foregroundChannel}`,
    )
    await expectIndicatorHeight(folderIndicator, 0)

    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole("banner").getByRole("button", { name: "Back" }).click()
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/c/channels/${foregroundServer}`)
    if (await folder.getAttribute("aria-expanded") !== "true") {
      await folder.click()
      await expect(backgroundIcon).toBeVisible()
    }
    await page.mouse.move(300, 300)
    await page.getByTestId(tid.serverIcon(foregroundServer)).focus()
    const alice = await asUser("alice")
    await gotoAfterUserWsAuth(alice.page, `/c/channels/${backgroundServer}/${backgroundChannel}`)
    const editable = composerEditable(alice.page)
    const sendMention = async (content: string) => {
      const frameStart = ws.frames.length
      const response = alice.page.waitForResponse((candidate) => (
        candidate.request().method() === "POST"
        && new URL(candidate.url()).pathname === `/api/community/channels/${backgroundChannel}/messages`
      ))
      void response.catch(() => {})
      await editable.click()
      await editable.pressSequentially(`@${bobInfo.name.slice(0, 3)}`)
      await alice.page.getByTestId(tid.mentionOption(bobInfo.id)).click()
      await editable.pressSequentially(` ${content}`)
      await alice.page.keyboard.press("Enter")
      const result = await response
      expect(result.status()).toBe(201)
      const messageId = (await result.json() as { message: { id: string } }).message.id
      await expect.poll(() => {
        const events = ws.frames.slice(frameStart).flatMap(communityFrameEvents)
        return events.some((event) => event.type === "community:message.create" && event.message?.id === messageId)
          && events.some((event) => event.type === "community:unread.bump"
            && event.channelId === backgroundChannel && event.serverId === backgroundServer
            && event.userId === userId("bob") && event.isMention === true)
      }).toBe(true)
      snapshots.push({ stage: "mention-receipt", at: Date.now(), content, messageId,
        status: result.status(), events: ws.frames.slice(frameStart).flatMap(communityFrameEvents) })
      return messageId
    }
    const secondBody = `mobile background mention ${stamp}`
    await sendMention(secondBody)
    await expectIndicatorHeight(backgroundIndicator, 10)
    await expect(page.getByTestId(tid.railUnreadBadge(backgroundServer))).toBeVisible()
    await page.screenshot({
      path: testInfo.outputPath("server-rail-unread-390.png"),
      fullPage: true,
    })

    const seed = await confirmCommunityFixtureApiResponse(page.request.get("/api/community/servers", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS }))
    expect(seed.status()).toBe(200)
    const body = await seed.json() as { servers: Array<{ id: string; unread: boolean }> }
    expect(body.servers.find((server) => server.id === backgroundServer)?.unread).toBe(true)

    const badge = page.getByTestId(tid.railUnreadBadge(backgroundServer))
    const flow = badge.locator('[data-slot="number-ticker"]')
    const railContainer = backgroundIcon.locator("xpath=ancestor::nav[1]/..")
    const readDigits = () => flow.evaluate((element) => {
      const bounds = element.getBoundingClientRect()
      const badgeBounds = element.parentElement!.getBoundingClientRect()
      const characters = [...element.querySelectorAll<HTMLElement>('[data-ticker-part="active"]')]
      return {
        text: characters.map((character) => character.textContent).join(""),
        width: bounds.width, height: bounds.height,
        characters: characters.map((character) => {
          const rect = character.getBoundingClientRect()
          const style = getComputedStyle(character)
          return { text: character.textContent, width: rect.width, height: rect.height,
            visibility: style.visibility, opacity: style.opacity,
            intersectsBadge: rect.right > badgeBounds.left && rect.left < badgeBounds.right
              && rect.bottom > badgeBounds.top && rect.top < badgeBounds.bottom }
        }),
        animations: element.getAnimations({ subtree: true }).map((animation) => ({
          playState: animation.playState, pending: animation.pending, currentTime: animation.currentTime,
        })),
      }
    })
    const expectPrimaryCount = async (stage: string, count: number) => {
      const response = await confirmCommunityFixtureApiResponse(page.request.get("/api/community/users/me/attention", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS }))
      expect(response.status()).toBe(200)
      const raw: unknown = await response.json()
      expect(raw).not.toHaveProperty("stale", true)
      const snapshot = AccountAttentionSnapshotSchema.parse(raw)
      const actualCount = snapshot.scopes.filter((scope) => scope.serverId === backgroundServer)
        .reduce((total, scope) => total + scope.attentionCount, 0)
      snapshots.push({ stage: `${stage}-primary`, at: Date.now(), count, actualCount,
        status: response.status(), snapshot })
      expect(actualCount).toBe(count)
    }
    const capture = async (stage: string, count: number) => {
      const mounted = await flow.count()
      snapshots.push({ stage, at: Date.now(), count, mounted, digits: mounted ? await readDigits() : null })
      await testInfo.attach(`server-digits-${stage}.png`, {
        body: await page.screenshot(), contentType: "image/png",
      })
      if (await badge.isVisible()) await testInfo.attach(`server-digits-${stage}-badge.png`, {
        body: await badge.screenshot(), contentType: "image/png",
      })
    }
    const expectVisibleDigits = async (stage: string, count: number) => {
      await expect(badge).toBeVisible()
      await expect(flow).toHaveCount(1)
      await expect.poll(async () => (await readDigits()).text).toBe(String(count))
      await capture(`${stage}-transition`, count)
      await expect.poll(async () => (await readDigits()).animations.filter((animation) => (
        animation.playState === "running" || animation.pending
      )).length).toBe(0)
      const digits = await readDigits()
      expect(digits.width).toBeGreaterThan(0)
      expect(digits.height).toBeGreaterThan(0)
      expect(digits.characters).toHaveLength(String(count).length)
      for (const character of digits.characters) {
        expect(character.width).toBeGreaterThan(0)
        expect(character.height).toBeGreaterThan(0)
        expect(character.visibility).toBe("visible")
        expect(Number(character.opacity)).toBeGreaterThan(0)
        expect(character.intersectsBadge).toBe(true)
      }
      await expectPrimaryCount(stage, count)
      await capture(stage, count)
    }
    await expectVisibleDigits("visible", 1)
    for (let count = 2; count <= 9; count += 1) {
      await sendMention(`Server digit precondition ${stamp} ${count}`)
      await expect.poll(async () => (await readDigits()).text).toBe(String(count))
    }
    await expectVisibleDigits("before-detail", 9)
    const retained = await flow.elementHandle()
    expect(retained).not.toBeNull()
    await page.getByTestId(tid.channelRow(foregroundChannel)).click()
    await expect(page).toHaveURL(`/c/channels/${foregroundServer}/${foregroundChannel}`)
    await expectInertBackground(railContainer)
    await expect(railContainer).toHaveAttribute("inert", "")
    await expect(railContainer).toHaveAttribute("aria-hidden", "true")
    let lastMessageId = await sendMention(`Hidden Server digit ${stamp}`)
    await expect.poll(async () => (await readDigits()).text).toBe("10")
    await expectPrimaryCount("hidden-update", 10)
    await capture("hidden-update", 10)
    await page.getByRole("banner").getByRole("button", { name: "Back", exact: true }).click()
    await expect(page).toHaveURL(`/c/channels/${foregroundServer}`)
    expect(await flow.evaluate((element, prior) => element === prior, retained)).toBe(true)
    await expectVisibleDigits("first-return", 10)

    for (let cycle = 0; cycle < 2; cycle += 1) {
      await page.getByTestId(tid.channelRow(foregroundChannel)).click()
      await expectInertBackground(railContainer)
      await expect(railContainer).toHaveAttribute("inert", "")
      await expect(railContainer).toHaveAttribute("aria-hidden", "true")
      lastMessageId = await sendMention(`Repeated hidden Server ${stamp} ${cycle}`)
      const count = 11 + cycle
      await expect.poll(async () => (await readDigits()).text).toBe(String(count))
      await expectPrimaryCount(`hidden-repeat-${cycle}`, count)
      await capture(`hidden-repeat-${cycle}`, count)
      await page.getByRole("banner").getByRole("button", { name: "Back", exact: true }).click()
      await expect(page).toHaveURL(`/c/channels/${foregroundServer}`)
      expect(await flow.evaluate((element, prior) => element === prior, retained)).toBe(true)
      await expectVisibleDigits(`repeat-return-${cycle}`, count)
    }

    await backgroundIcon.click()
    await expect(page).toHaveURL(`/c/channels/${backgroundServer}`)
    const clearResponse = page.waitForResponse((response) => (
      response.request().method() === "PUT"
      && new URL(response.url()).pathname === `/api/community/channels/${backgroundChannel}/read`
      && (response.request().postDataJSON() as { lastReadMessageId?: string } | null)?.lastReadMessageId === lastMessageId
    ))
    void clearResponse.catch(() => {})
    await page.getByTestId(tid.channelRow(backgroundChannel)).click()
    await expect(page.getByTestId(tid.message(lastMessageId))).toBeVisible()
    await expect(page.getByTestId(tid.message(lastMessageId))).toBeInViewport({ ratio: 0.2 })
    const cleared = await clearResponse
    expect(cleared.status()).toBe(200)
    expect(await cleared.json()).toMatchObject({ targetSeq: 13 })
    await expect(badge).toHaveCount(0)
    await expectPrimaryCount("read-clear", 0)
    await capture("read-clear", 0)
    await page.getByRole("banner").getByRole("button", { name: "Back", exact: true }).click()
    await expect(page).toHaveURL(`/c/channels/${backgroundServer}`)
    await expect(badge).toHaveCount(0)
    await sendMention(`Server positive again ${stamp}`)
    await expectVisibleDigits("positive-again", 1)
    expect(await flow.evaluate((element, prior) => element === prior, retained)).toBe(false)
    const beforeFolder = await flow.elementHandle()
    expect(beforeFolder).not.toBeNull()
    await folder.click()
    await expect(folder).toHaveAttribute("aria-expanded", "false")
    await expect(backgroundIcon).not.toBeInViewport()
    await sendMention(`Server folder update ${stamp}`)
    await expectPrimaryCount("folder-hidden", 2)
    await capture("folder-hidden", 2)
    await folder.click()
    await expectVisibleDigits("folder-reopen", 2)
    expect(await flow.evaluate((element, prior) => element === prior, beforeFolder)).toBe(true)
  })


  test("Home retains touch focus without an inactive bar and keeps keyboard feedback", async ({ caseActors }) => {
    test.setTimeout(150_000)
    const actors = await caseActors(["alice", "bob"])
    const serverId = await actors.seed.seedServer("alice", `Touch focus ${Date.now()}`)
    const otherServerId = await actors.seed.seedServer("alice", `Touch target ${Date.now()}`)
    await actors.seed.seedJoinServer("alice", "bob", serverId)
    await actors.seed.seedJoinServer("alice", "bob", otherServerId)
    const { page } = await actors.asUser("bob", {
      viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true,
    })
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}`)
    const home = page.getByTestId(tid.homeButton)
    const server = page.getByTestId(tid.serverIcon(serverId))
    const homeIndicator = page.getByTestId(tid.homeRailIndicator)
    await home.tap()
    await expect(page).toHaveURL(/\/c\/me$/)
    await expect(home).toHaveAttribute("aria-current", "page")
    await expectIndicatorHeight(homeIndicator, 32)
    await server.tap()
    await expect(page).toHaveURL(new RegExp(`/c/channels/${serverId}$`))
    await expect(server).toHaveAttribute("aria-current", "page")
    await expect(home).not.toHaveAttribute("aria-current", "page")
    await expectIndicatorHeight(page.getByTestId(tid.serverRailIndicator(serverId)), 32)
    await home.focus()
    expect(await home.evaluate((element) => element.matches(":focus-visible"))).toBe(false)
    await expectIndicatorHeight(homeIndicator, 0)
    await page.keyboard.press("Tab")
    await home.focus()
    expect(await home.evaluate((element) => element.matches(":focus-visible"))).toBe(true)
    await expectIndicatorHeight(homeIndicator, 20)
    await page.keyboard.press("Enter")
    await expect(page).toHaveURL(/\/c\/me$/)
    await expectIndicatorHeight(homeIndicator, 32)
  })
})
