import type { Page, Request, Route } from "@playwright/test"
import { type CaseResources, expect, test } from "./_fixtures/case-fixture"
import { tid } from "./_fixtures/testids"
import { CURRENT_COMMUNITY_FIXTURE_HEADERS, confirmCommunityFixtureApiResponse } from "./_fixtures/business-contract"
import { expectNoWrongMeConversationLoading, installMeLoadingProbe, prepareCase1 } from "./08-mobile.helpers"

// Journey 8 — adaptive list/detail routing. At <640px semantic roots render
// lists and leaf paths render detail. Server and verified-parent header crumbs
// replace directly to their canonical hierarchy targets; DM keeps Header Back.
test.use({ viewport: { width: 390, height: 844 } })

test.describe("mobile layout navigation", () => {
  test("rejects the removed nested route and clears nested last-channel memory", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { serverId, channelId, childChannelId } = await prepareCase1(actors)

    const { page } = await asUser("alice")
    const response = await page.goto(
      `/c/channels/${serverId}/${channelId}/${childChannelId}`,
    )
    expect(response?.status()).toBe(404)
    expect(await response!.text()).not.toMatch(/initialSeed|viewerId|sessionToken/)
    await expect(page.getByText("Undeliverable — page not found", { exact: false })).toBeVisible()
    await expect(page.getByTestId(tid.composerInput)).toHaveCount(0)

    await page.goto("/c/me")
    await page.evaluate(
      ([key, value]) => localStorage.setItem(key, value),
      [`community:lastChannel:${serverId}`, `${channelId}/${childChannelId}`],
    )
    await page.setViewportSize({ width: 900, height: 844 })
    await page.goto(`/c/channels/${serverId}`)
    await expect.poll(() => {
      const segments = new URL(page.url()).pathname.split("/").filter(Boolean)
      return segments.length === 4 ? segments.at(-1) : null
    }).not.toBeNull()
    const selectedChannelId = new URL(page.url()).pathname.split("/").at(-1)
    expect(selectedChannelId).not.toBe(childChannelId)
    await expect(page.getByTestId(tid.composerInput)).toBeVisible()
    await expect.poll(() => page.evaluate(
      (key) => localStorage.getItem(key),
      `community:lastChannel:${serverId}`,
    )).toBe(selectedChannelId)
  })

  test("server-root modal markers are one-shot on mobile", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { serverId } = await prepareCase1(actors)

    for (const marker of ["settings", "invite"]) {
      const { page } = await asUser("alice")
      await page.goto(`/c/channels/${serverId}?${marker}=1&keep=${marker}`)

      if (marker === "settings") {
        await expect(page.getByTestId(tid.settingsShell)).toBeVisible()
        await page.getByTestId(tid.settingsClose).click()
        await expect(page.getByTestId(tid.settingsShell)).toBeHidden()
      } else {
        const inviteDialog = page.getByRole("dialog")
        await expect(inviteDialog).toBeVisible()
        await expect(inviteDialog.getByText(/^Invite friends to Mobile-/)).toBeVisible()
        await inviteDialog.getByRole("button", { name: "Close" }).click()
        await expect(inviteDialog).toBeHidden()
      }

      await expect.poll(() => new URL(page.url()).pathname).toBe(
        `/c/channels/${serverId}`,
      )
      await expect.poll(() => new URL(page.url()).searchParams.has(marker)).toBe(false)
      expect(new URL(page.url()).searchParams.get("keep")).toBe(marker)

      await page.reload()
      expect(new URL(page.url()).searchParams.has(marker)).toBe(false)
      await expect(page.getByTestId(tid.serverIcon(serverId))).toBeVisible()
      if (marker === "settings") {
        await expect(page.getByTestId(tid.settingsShell)).toBeHidden()
      } else {
        await expect(page.getByRole("dialog")).toBeHidden()
      }
      await page.close()
    }
  })

  test("a direct DM opens detail and Header Back replaces it with Me root", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { dmId } = await prepareCase1(actors)

    const { page } = await asUser("alice")
    await installMeLoadingProbe(page)
    await page.goto(`/c/me/${dmId}`)
    await expect(page.getByTestId(tid.composerInput)).toBeVisible()
    await expectNoWrongMeConversationLoading(page)

    await page.getByRole("button", { name: "Back" }).click()
    await expect.poll(() => new URL(page.url()).pathname).toBe("/c/me")
    expect(new URL(page.url()).searchParams.has("pane")).toBe(false)
    await expect(page.getByTestId(tid.dmRow(dmId))).toBeVisible()
    await expect(page.getByTestId(tid.composerInput)).toBeHidden()
  })

  test("cross-layout Back and Forward restore each route-owned surface", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { serverId, channelId, dmId } = await prepareCase1(actors)

    const { page } = await asUser("alice")
    await page.goto(`/c/channels/${serverId}`)
    await expect(page.getByTestId(tid.homeButton)).toBeVisible()

    await page.getByTestId(tid.homeButton).click()
    await expect.poll(() => new URL(page.url()).pathname).toBe("/c/me")
    await page.getByTestId(tid.dmRow(dmId)).click()
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/c/me/${dmId}`)
    await expect(page.getByTestId(tid.composerInput)).toBeVisible()

    await page.goBack()
    await expect.poll(() => new URL(page.url()).pathname).toBe("/c/me")
    await expect(page.getByTestId(tid.dmRow(dmId))).toBeVisible()

    await page.goBack()
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/c/channels/${serverId}`)
    await expect(page.getByTestId(tid.channelRow(channelId))).toBeVisible()

    await page.goForward()
    await page.goForward()
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/c/me/${dmId}`)
    await expect(page.getByTestId(tid.composerInput)).toBeVisible()
  })

  test("resizing resolves desktop roots to detail without inventing layout URL state", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { serverId, channelId } = await prepareCase1(actors)

    const { page } = await asUser("alice")
    await page.goto(`/c/channels/${serverId}/${channelId}`)
    await expect(page.getByTestId(tid.composerInput)).toBeVisible()
    await page.getByRole("banner").getByRole("button", { name: "Back" }).click()
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/c/channels/${serverId}`)
    await expect(page.getByTestId(tid.channelRow(channelId))).toBeVisible()

    await page.setViewportSize({ width: 900, height: 844 })
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/c/channels/${serverId}/${channelId}`)
    await expect(page.getByTestId(tid.channelRow(channelId))).toBeVisible()
    await expect(page.getByTestId(tid.composerInput)).toBeVisible()

    await page.setViewportSize({ width: 390, height: 844 })
    await expect(page.getByTestId(tid.composerInput)).toBeVisible()
    expect(new URL(page.url()).searchParams.has("pane")).toBe(false)
  })
})


test.describe("mobile parent return", () => {
  async function holdReturnDocumentRoutes(page: Page, pathnames: string[], resources: CaseResources) {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const pattern = (url: URL) => pathnames.includes(url.pathname)
    let held = 0
    const pending = new Set<Request>()
    const continuations: Promise<void>[] = []
    const settled = (request: Request) => { pending.delete(request) }
    page.on("requestfinished", settled)
    page.on("requestfailed", settled)
    const handler = (route: Route) => {
      held += 1
      const request = route.request()
      pending.add(request)
      const continuation = (async () => {
        await gate
        if (pending.has(request)) await route.continue()
      })()
      continuations.push(continuation)
      return continuation
    }
    await page.route(pattern, handler)
    let finishing: Promise<void> | undefined
    const finish = () => finishing ??= (async () => {
      release()
      await Promise.all(continuations)
      await page.unroute(pattern, handler)
      await expect.poll(() => pending.size).toBe(0)
      page.off("requestfinished", settled)
      page.off("requestfailed", settled)
    })()
    resources.own(finish, async cleanup => cleanup())
    return { held: () => held, release: finish }
  }

  for (const parentType of ["forum", "text"] as const) {
    for (const input of ["button", "system"] as const) {
      test(`mobile ${parentType} parent accepts consecutive ${input} Back without framework route reads`, async ({ caseActors, caseResources }, testInfo) => {
        const actors = await caseActors(["alice"])
        const { seedServer, seedChannel, seedMessage, seedThread, seedForumThread } = actors.seed
        const serverId = await seedServer("alice", `Parent return ${parentType} ${input}`)
        const parentId = await seedChannel("alice", serverId, "return-parent", parentType)
        const childId = parentType === "forum"
          ? await seedForumThread("alice", parentId, "Return child", "Child reply")
          : await seedThread("alice", await seedMessage("alice", parentId, "Thread opener"), "Return child")
        const rootPath = `/c/channels/${serverId}`
        const childPath = `${rootPath}/${childId}`
        const parentPath = `${rootPath}/${parentId}`
        const { page } = await actors.asUser("alice")
        await page.setViewportSize({ width: 390, height: 844 })
        await page.emulateMedia({ reducedMotion: "reduce" })

        await page.goto(childPath, { waitUntil: "commit" })

        const foreground = page.locator('[data-mobile-page-active="true"]')
        const back = foreground.getByRole("banner").getByRole("button", { name: "Back", exact: true })
        await expect(back).toBeVisible()
        const [childResponse, parentResponse] = await Promise.all([
          confirmCommunityFixtureApiResponse(page.request.get(new URL(`/api/community/channels/${childId}`, page.url()).href, { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS })),
          confirmCommunityFixtureApiResponse(page.request.get(new URL(`/api/community/channels/${parentId}`, page.url()).href, { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS })),
        ])
        expect(childResponse.status()).toBe(200)
        expect(parentResponse.status()).toBe(200)
        const { channel } = await childResponse.json() as { channel: {
          id: string; serverId: string; parentChannelId: string
        } }
        const { channel: parent } = await parentResponse.json() as { channel: { id: string; type: string } }
        expect(channel).toMatchObject({ id: childId, serverId, parentChannelId: parentId })
        expect(parent).toMatchObject({ id: parentId, type: parentType })

        const parentRoute = await holdReturnDocumentRoutes(page, [parentPath, rootPath], caseResources)
        await back.click()
        await expect(foreground.locator(`[data-community-target-href="${parentPath}"]`)).toBeVisible()
        expect(new URL(page.url()).pathname).toBe(parentPath)

        if (input === "button") await back.click()
        else await page.evaluate(() => window.dispatchEvent(new Event("alook:native-back", { cancelable: true })))

        const parentRow = page.getByTestId(tid.channelRow(parentId))
        await expect(parentRow).toBeVisible()
        await expect(page.locator(`[data-mobile-page-active="true"] [data-community-target-href="${childPath}"]`)).toBeHidden()
        const screenshot = testInfo.outputPath("list-before-parent-release.png")
        await page.screenshot({ path: screenshot })
        await testInfo.attach("list-before-parent-release", { path: screenshot, contentType: "image/png" })
        expect(parentRoute.held()).toBe(0)
        await parentRoute.release()
        await expect.poll(() => new URL(page.url()).pathname).toBe(rootPath)
        await expect(parentRow).toBeVisible()
        await expect(foreground).toBeHidden()
        await testInfo.attach("parent-return-result", {
          body: JSON.stringify({ parentType, input, metadataStatuses: [childResponse.status(), parentResponse.status()], heldParentRequests: parentRoute.held(), finalPath: rootPath,
            channel: { id: channel.id, serverId: channel.serverId, parentChannelId: channel.parentChannelId }, parent: { id: parent.id, type: parent.type } }),
          contentType: "application/json",
        })
      })
    }
  }

  test("mobile sidebar thread returns directly to server channel list instead of structural parent", async ({ caseActors }) => {
    const actors = await caseActors(["alice"])
    const { seedServer, seedChannel, seedForumThread } = actors.seed
    const serverId = await seedServer("alice", "Sidebar thread direct return")
    const parentId = await seedChannel("alice", serverId, "ideas", "forum")
    const childId = await seedForumThread("alice", parentId, "Direct return post", "Body")
    const rootPath = `/c/channels/${serverId}`
    const { page } = await actors.asUser("alice")
    await page.setViewportSize({ width: 390, height: 844 })
    await page.emulateMedia({ reducedMotion: "reduce" })

    await page.goto(rootPath, { waitUntil: "commit" })
    await page.getByTestId(tid.forumSidebarThread(childId)).click()

    const foreground = page.locator('[data-mobile-page-active="true"]')
    const back = foreground.getByRole("banner").getByRole("button", { name: "Back", exact: true })
    await expect(back).toBeVisible()
    await expect(page.locator('[data-mobile-page-active="false"]')).toHaveCount(0)

    await back.click()
    await expect.poll(() => new URL(page.url()).pathname).toBe(rootPath)
    await expect(page.getByTestId(tid.channelRow(parentId))).toBeVisible()
    await expect(foreground).toBeHidden()
  })
})
