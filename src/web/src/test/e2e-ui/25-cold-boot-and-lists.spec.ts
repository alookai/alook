import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import type { Page, Route } from "@playwright/test"
import { communityKeys } from "@/lib/query-keys"
import { composerEditable, gotoAfterUserWsAuth } from "./_fixtures/actions"
import {
  CURRENT_COMMUNITY_FIXTURE_HEADERS,
  confirmCommunityFixtureApiResponse,
  currentCommunityFixtureError,
} from "./_fixtures/business-contract"
import { expect, test } from "./_fixtures/case-fixture"
import { proxyCommunityWebSockets } from "./_fixtures/community-ws-proxy"
import { tid } from "./_fixtures/testids"

async function persistedSnapshot(page: Page, viewerId: string, queryKey: readonly unknown[]) {
  return page.evaluate(({ key, queryKey }) => new Promise<{ timestamp: number; data: unknown } | undefined>((resolve, reject) => {
    const open = indexedDB.open("keyval-store")
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      if (!db.objectStoreNames.contains("keyval")) { db.close(); resolve(undefined); return }
      const read = db.transaction("keyval", "readonly").objectStore("keyval").get(key)
      read.onerror = () => { db.close(); reject(read.error) }
      read.onsuccess = () => {
        db.close()
        const value = typeof read.result === "string"
          ? JSON.parse(read.result) as { timestamp: number; clientState: { queries: Array<{ queryKey: unknown[]; state: { data: unknown } }> } }
          : undefined
        resolve(value ? { timestamp: value.timestamp, data: value.clientState.queries.find(query => JSON.stringify(query.queryKey) === JSON.stringify(queryKey))?.state.data } : undefined)
      }
    }
  }), { key: `alook:business:v${BUSINESS_SCHEMA_VERSION}:${viewerId}:client`, queryKey })
}

test.describe("cold community auth", () => {
  test("slow auth and an initial retry never block a cold Community page", async ({ caseActors }) => {
    test.setTimeout(90_000)

    const actors = await caseActors(["alice"])
    const { asUser } = actors
    const { seedChannel, seedServer } = actors.seed

    const serverId = await seedServer("alice", `Reconnect cold start ${Date.now()}`)
    const channelId = await seedChannel("alice", serverId, "reconnect-cold-start")
    const alice = await asUser("alice")
    const proxy = await proxyCommunityWebSockets(alice.context, {
      decideConnectionFrame: (frame) => frame.connectionId === 1 && frame.type === "auth.ok" ? "hold" : "forward",
    })
    await alice.page.setViewportSize({ width: 390, height: 844 })

    await alice.page.goto(`/c/channels/${serverId}/${channelId}`)
    const composer = composerEditable(alice.page)
    await expect(composer).toBeVisible({ timeout: 30_000 })
    await expect.poll(() => proxy.heldConnectionCount()).toBe(1)
    await alice.page.waitForTimeout(1_600)
    await expect(alice.page.getByTestId(tid.wsReconnectOverlay)).toHaveCount(0)
    await expect.poll(() => composer.evaluate((element) => element.closest("[inert]") !== null))
      .toBe(false)
    await composer.fill("Cold start stays usable")
    await expect(composer).toContainText("Cold start stays usable")

    expect(proxy.connectionCount()).toBe(1)
    await proxy.disconnect()
    await expect.poll(() => proxy.connectionFrames.filter((frame) =>
      frame.direction === "server-to-client" && frame.connectionId === 2 && frame.type === "auth.ok",
    ).length, { timeout: 20_000 }).toBe(1)
    expect(proxy.connectionCount()).toBe(2)
    await expect(composer).toContainText("Cold start stays usable")
  })
})

test.describe("cold auxiliary list canary", () => {
  test("pins restores committed read from IDB before delayed failure and recovers on retry", async ({ caseActors, caseResources }) => {
    const actors = await caseActors(["alice"])
    const serverId = await actors.seed.seedServer("alice", `Auxiliary pins ${Date.now()}`)
    const channelId = await actors.seed.seedChannel("alice", serverId, "saved-pins", "text")
    const body = "Saved pins body"
    const messageId = await actors.seed.seedMessage("alice", channelId, body)
    const { page } = await actors.asUser("alice", { viewport: { width: 1280, height: 900 } })
    const pinResponse = await confirmCommunityFixtureApiResponse(page.request.post(`/api/community/channels/${channelId}/pins`, {
      data: { messageId },
      headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
    }))
    expect(pinResponse.status()).toBe(201)

    const key = communityKeys.pins(channelId)
    const path = `/api/community/channels/${channelId}/pins`
    const href = `/c/channels/${serverId}/${channelId}`
    const retry = page.getByRole("button", { name: "Retry pinned messages", exact: true })
    const openPins = async () => {
      await page.getByRole("button", { name: "More channel options", exact: true }).click()
      await page.getByRole("menuitemcheckbox", { name: "Pinned messages", exact: true }).click()
    }
    const assertPinsVisible = async () => {
      const panel = page.getByRole("dialog", { name: "Pinned Messages", exact: true })
      await expect(panel).toBeVisible()
      await expect(panel.getByText(body, { exact: true })).toBeVisible()
    }

    const initial = page.waitForResponse(response => response.request().method() === "GET" && new URL(response.url()).pathname === path && response.ok())
    await gotoAfterUserWsAuth(page, href)
    await openPins()
    expect((await confirmCommunityFixtureApiResponse(initial)).status()).toBe(200)
    await assertPinsVisible()
    await expect.poll(async () => (await persistedSnapshot(page, actors.userId("alice"), key))?.data).toBeDefined()
    const saved = (await persistedSnapshot(page, actors.userId("alice"), key))?.data

    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let fail = true, held = 0, failedAt = 0
    const pending: Promise<void>[] = []
    const matches = (url: URL) => url.pathname === path
    const handler = (route: Route) => {
      const completion = (async () => {
        held += 1
        await gate
        if (page.isClosed()) return
        if (fail) {
          failedAt = Date.now()
          await route.fulfill(currentCommunityFixtureError("Auxiliary refresh unavailable", 503))
        } else await route.continue()
      })()
      pending.push(completion)
      return completion
    }
    await page.route(matches, handler)
    caseResources.own(release, async done => { done(); await Promise.all(pending); if (!page.isClosed()) await page.unroute(matches, handler) })

    await gotoAfterUserWsAuth(page, href)
    await openPins()
    await expect.poll(() => held).toBeGreaterThan(0)
    await assertPinsVisible()
    release()
    await expect(retry).toBeVisible()
    await assertPinsVisible()
    await expect.poll(async () => (await persistedSnapshot(page, actors.userId("alice"), key))?.timestamp ?? 0).toBeGreaterThanOrEqual(failedAt)
    await expect.poll(async () => (await persistedSnapshot(page, actors.userId("alice"), key))?.data).toEqual(saved)

    fail = false
    const recovered = page.waitForResponse(response => response.request().method() === "GET" && new URL(response.url()).pathname === path && response.ok())
    await retry.click()
    expect((await confirmCommunityFixtureApiResponse(recovered)).status()).toBe(200)
    await expect(retry).toHaveCount(0)
    await assertPinsVisible()
  })
})
