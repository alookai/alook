import type { Locator } from "@playwright/test"
import { test, expect } from "./_fixtures/case-fixture"
import { gotoAfterUserWsAuth } from "./_fixtures/actions"
import {
  communityFrameEvents,
  proxyCommunityWebSockets,
} from "./_fixtures/community-ws-proxy"
import {
  ANALYTICS_CONSENT_COOKIE,
  analyticsConsentCookieValue,
} from "../../lib/analytics-consent"
import { WEB_URL } from "./_setup/paths"

import { communityFixtureFetch } from "./_fixtures/business-contract"
import { retrySeedRequest } from "./_fixtures/seed-retry"
import { tid } from "./_fixtures/testids"
import type { CaseActors } from "./_fixtures/case-fixture"

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
)

async function uploadPng(cookie: string, path: string, filename: string) {
  const res = await retrySeedRequest(() => {
    const form = new FormData()
    form.append("file", new Blob([new Uint8Array(PNG_1X1)], { type: "image/png" }), filename)
    return communityFixtureFetch(`${WEB_URL}${path}`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: WEB_URL },
      body: form,
    })
  })
  expect(res.status, `POST ${path} failed`).toBe(200)
}

test("an offline friend comes online through reconnect and receives the invite DM", async ({ caseActors }) => {
  test.setTimeout(120_000)

  const actors = await caseActors(["alice", "bob"])
  const { asUser, userId, userName } = actors
  const { seedChannel, seedFriendship, seedServer } = actors.seed

  const serverId = await seedServer("alice", `Friend invite ${Date.now()}`)
  const channelId = await seedChannel("alice", serverId, "invite-friend")
  await seedFriendship("alice", "bob", userId("bob"))

  const alice = await asUser("alice")
  const aliceWs = await proxyCommunityWebSockets(alice.context)
  await gotoAfterUserWsAuth(alice.page, `/c/channels/${serverId}/${channelId}`)
  await expect(alice.page.getByRole("button", { name: "Invite to server" })).toBeVisible()
  await alice.page.getByRole("button", { name: "Invite to server" }).click()

  const dialog = alice.page.getByRole("dialog")
  const bobRow = dialog.getByText(userName("bob"), { exact: true }).locator("..").locator("..")
  await expect(bobRow.getByRole("button", { name: "Invite" })).toBeVisible({ timeout: 20_000 })
  await expect(bobRow.locator('[data-presence="offline"]')).toHaveCount(1)
  const inviteInput = dialog.locator("input[readonly]")
  await expect(inviteInput).not.toHaveValue("")
  const inviteUrl = await inviteInput.inputValue()
  expect(new URL(inviteUrl).pathname).toMatch(/^\/c\/invite\/[^/]+$/)

  const bob = await asUser("bob")
  const bobWs = await proxyCommunityWebSockets(bob.context)
  const alicePresenceStart = aliceWs.frames.length
  await gotoAfterUserWsAuth(bob.page, "/c/me")
  await expect(bob.page).toHaveURL(/\/c\/me\/bots$/)
  await expect(bobRow.locator('[data-presence="online"]')).toHaveCount(1, { timeout: 20_000 })
  await expect.poll(() => aliceWs.frames.slice(alicePresenceStart)
    .flatMap(communityFrameEvents)
    .some((frame) => frame.type === "community:presence.update"
      && frame.userId === userId("bob")
      && frame.online === true)).toBe(true)

  const connectionBaseline = bobWs.connectionCount()
  await bobWs.disconnect()
  await expect.poll(() => bobWs.connectionCount(), { timeout: 30_000 })
    .toBeGreaterThan(connectionBaseline)
  await expect.poll(() => bobWs.connectionFrames.some((frame) =>
    frame.connectionId > connectionBaseline
    && frame.direction === "server-to-client"
    && frame.type === "auth.ok",
  )).toBe(true)
  await expect(bobRow.locator('[data-presence="online"]')).toHaveCount(1, { timeout: 20_000 })

  const inviteMessagePosts: string[] = []
  alice.page.on("request", (request) => {
    const pathname = new URL(request.url()).pathname
    if (
      request.method() !== "POST"
      || !/^\/api\/community\/channels\/[^/]+\/messages$/.test(pathname)
    ) return
    const body = request.postDataJSON() as { content?: string } | null
    if (body?.content === inviteUrl) inviteMessagePosts.push(pathname)
  })
  const dmResponsePromise = alice.page.waitForResponse((response) =>
    response.request().method() === "POST"
    && new URL(response.url()).pathname === "/api/community/channels",
  )
  const messageResponsePromise = alice.page.waitForResponse((response) =>
    response.request().method() === "POST"
    && /^\/api\/community\/channels\/[^/]+\/messages$/.test(new URL(response.url()).pathname),
  )
  await bobRow.getByRole("button", { name: "Invite" }).click()
  const [dmResponse, messageResponse] = await Promise.all([
    dmResponsePromise,
    messageResponsePromise,
  ])
  expect(dmResponse.status()).toBe(201)
  expect(messageResponse.status()).toBe(201)
  const dmPayload = await dmResponse.json() as { conversation: { id: string } }
  const messagePayload = await messageResponse.json() as { message: { id: string } }
  await expect(bobRow.getByRole("button", { name: "Invited" })).toBeDisabled()

  await expect(bob.page.getByTestId(tid.dmRow(dmPayload.conversation.id))).toBeVisible({ timeout: 20_000 })
  await bob.page.getByTestId(tid.dmRow(dmPayload.conversation.id)).click()
  await bob.page.waitForURL(new RegExp(`/c/me/${dmPayload.conversation.id}$`), {
    timeout: 20_000,
    waitUntil: "commit",
  })
  await expect(bob.page.getByTestId(tid.message(messagePayload.message.id))).toHaveCount(1)
  await expect(bob.page.getByText(inviteUrl, { exact: false }).first()).toBeVisible({ timeout: 20_000 })
  await bob.page.waitForTimeout(500)
  expect(inviteMessagePosts).toHaveLength(1)
  await expect(bob.page.locator("[data-msg-id]").filter({ hasText: inviteUrl }))
    .toHaveCount(1)
})

// Journey 7 — invite accept (second identity). Alice creates a server + invite
// via API, Bob accepts it through the UI, and the new server appears in Bob's
// rail without a manual reload (regression 1c2e2a05).
test.describe("invite accept", () => {
  async function prepareCase1(actors: CaseActors) {
    const { seedServer, createInvite } = actors.seed
    const serverId: string = await seedServer("alice", `Invite ${Date.now()}`)
    const inviteToken: string = await createInvite("alice", serverId)
    return { serverId, inviteToken }
  }

  test("Bob accepts the invite and lands in the server", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { serverId, inviteToken } = await prepareCase1(actors)

    const { page } = await asUser("bob")
    await page.goto(`/c/invite/${inviteToken}`)
    // Accept via the join CTA.
    await page.getByRole("button", { name: /join server/i }).first().click()
    await page.waitForURL(new RegExp(`/c/channels/${serverId}`), { timeout: 20_000, waitUntil: "commit" })
    await expect(page).toHaveURL(new RegExp(`/c/channels/${serverId}`))
  })

  test("new user signing up through an invite link lands in the server without auto-opening onboarding", async ({ caseActors, caseResources }) => {
    const actors = await caseActors(["alice"])
    const { serverId, inviteToken } = await prepareCase1(actors)

    const context = await caseResources.newContext()
    try {
      await context.addCookies([{
        name: ANALYTICS_CONSENT_COOKIE,
        value: analyticsConsentCookieValue("denied"),
        url: WEB_URL,
        sameSite: "Lax",
      }])
      const page = await context.newPage()
      await page.goto(`/c/invite/${inviteToken}`)
      await page.getByRole("button", { name: /join server/i }).first().click()
      await page.waitForURL(/\/sign-in/, { timeout: 20_000, waitUntil: "commit" })
      expect(new URL(page.url()).searchParams.get("redirect")).toBe(`/c/invite/${inviteToken}?autojoin=1`)

      await page.getByRole("button", { name: "Continue with email", exact: true }).click()
      const emailInput = page.getByRole("textbox", { name: "Email" })
      await emailInput.waitFor({ state: "visible", timeout: 15_000 })
      const freshEmail = `invite-signup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.test`
      await emailInput.fill(freshEmail)
      await page.getByRole("button", { name: "Sign in", exact: true }).click()

      await page.waitForURL(new RegExp(`/c/channels/${serverId}`), { timeout: 20_000, waitUntil: "commit" })
      await expect(page.getByTestId(tid.userBar)).toBeVisible({ timeout: 20_000 })
      await expect(page).toHaveURL(new RegExp(`/c/channels/${serverId}`))

      const cookies = await context.cookies(WEB_URL)
      expect(cookies.some((cookie) => cookie.name === "is_new_signup" || cookie.name === "is_pending_onboarding")).toBe(false)
    } finally {
      await caseResources.closeContext(context)
    }
  })

  test("generates a custom invite link with expiration and max uses and shows formatted expiry in Server Settings", async ({ caseActors }) => {
    test.setTimeout(120_000)

    const actors = await caseActors(["alice", "bob"])
    const { asUser, userId } = actors
    const { seedChannel, seedFriendship, seedServer } = actors.seed

    const serverName = `Invite limits ${Date.now()}`
    const serverId = await seedServer("alice", serverName)
    const channelId = await seedChannel("alice", serverId, "general")
    await seedFriendship("alice", "bob", userId("bob"))

    const { page } = await asUser("alice")
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)
    await page.getByRole("button", { name: "Invite to server" }).click()

    const dialog = page.getByRole("dialog")
    const inviteInput = dialog.locator("input[readonly]")
    await expect(inviteInput).not.toHaveValue("", { timeout: 20_000 })
    const initialUrl = await inviteInput.inputValue()
    await expect(dialog.locator('[data-slot="invite-link-summary"]')).toHaveText("Never expires · Unlimited uses")

    await dialog.getByRole("button", { name: "New link options" }).click()
    await expect(dialog.locator('[data-slot="invite-link-settings"]')).toBeVisible()

    await dialog.getByRole("combobox", { name: "Expire after" }).click()
    await page.getByRole("option", { name: "7 days", exact: true }).click()
    await dialog.getByRole("combobox", { name: "Max uses" }).click()
    await page.getByRole("option", { name: "10 uses", exact: true }).click()

    const createResponsePromise = page.waitForResponse((response) =>
      response.request().method() === "POST"
      && new URL(response.url()).pathname === `/api/community/servers/${serverId}/invites`,
    )
    await dialog.getByRole("button", { name: "Create new link", exact: true }).click()
    const createResponse = await createResponsePromise
    expect(createResponse.status()).toBe(201)
    const reqBody = createResponse.request().postDataJSON() as { maxUses?: number; expiresAt?: string }
    expect(reqBody.maxUses).toBe(10)
    expect(typeof reqBody.expiresAt).toBe("string")
    const deltaDays = (Date.parse(reqBody.expiresAt!) - Date.now()) / 86_400_000
    expect(deltaDays).toBeGreaterThan(6.9)
    expect(deltaDays).toBeLessThanOrEqual(7.05)

    const payload = await createResponse.json() as { invite: { token: string; maxUses: number | null; expiresAt: string | null } }
    expect(payload.invite.maxUses).toBe(10)
    expect(payload.invite.expiresAt).not.toBeNull()
    await expect(inviteInput).toHaveValue(new RegExp(`/c/invite/${payload.invite.token}$`))
    expect(await inviteInput.inputValue()).not.toBe(initialUrl)
    await expect(dialog.locator('[data-slot="invite-link-settings"]')).toBeHidden()
    await expect(dialog.locator('[data-slot="invite-link-summary"]')).toHaveText("Expires in 7d · 0 / 10 uses")

    await dialog.getByRole("button", { name: "Close" }).click()
    await expect(dialog).toBeHidden()

    await page.locator('[data-slot="community-sidebar-server-name"]').click()
    await page.getByRole("menuitem", { name: "Invites", exact: true }).click()
    const tokenEl = page.getByTestId(tid.inviteToken).filter({ hasText: payload.invite.token })
    await expect(tokenEl).toBeVisible({ timeout: 20_000 })
    const inviteRow = tokenEl.locator("..")
    await expect(inviteRow).toContainText("0 / 10 uses")
    await expect(inviteRow).toContainText("expires in 7d")
    await expect(inviteRow).not.toContainText("expires now")
  })

  test("server owner bans a member with reason, blocks invite rejoin with 403, then unbans so they can rejoin", async ({ caseActors }) => {
    test.setTimeout(120_000)

    const actors = await caseActors(["alice", "bob"])
    const { asUser, userId, userName } = actors
    const { seedServer, seedChannel, createInvite } = actors.seed

    const serverName = `Ban Guard ${Date.now()}`
    const serverId = await seedServer("alice", serverName)
    const channelId = await seedChannel("alice", serverId, "general")
    const inviteToken = await createInvite("alice", serverId)

    // Bob joins via invite first so he is a real server member.
    const bob = await asUser("bob")
    await bob.page.goto(`/c/invite/${inviteToken}`)
    await bob.page.getByRole("button", { name: /join server/i }).first().click()
    await bob.page.waitForURL(new RegExp(`/c/channels/${serverId}`), { timeout: 20_000, waitUntil: "commit" })

    // Alice opens Server Settings -> Members and bans Bob with a reason.
    const alice = await asUser("alice")
    await gotoAfterUserWsAuth(alice.page, `/c/channels/${serverId}/${channelId}`)
    await alice.page.locator('[data-slot="community-sidebar-server-name"]').click()
    await alice.page.getByRole("menuitem", { name: "Members", exact: true }).click()

    await expect(alice.page.getByText(userName("bob"), { exact: true }).first()).toBeVisible({ timeout: 20_000 })
    const actionsBtn = alice.page.getByTestId(tid.serverMemberActions(userId("bob")))
    await expect(actionsBtn).toBeVisible({ timeout: 20_000 })
    await actionsBtn.click()
    await alice.page.getByTestId(tid.serverMemberBan(userId("bob"))).click()

    const banDialog = alice.page.getByRole("alertdialog", { name: new RegExp(`Ban ${userName("bob")}`) })
    await expect(banDialog).toBeVisible()
    await banDialog.getByTestId(tid.serverBanReasonInput).fill("Spamming promo links")

    const banResponsePromise = alice.page.waitForResponse((response) =>
      response.request().method() === "POST"
      && new URL(response.url()).pathname === `/api/community/servers/${serverId}/bans`,
    )
    await banDialog.getByTestId(tid.serverBanConfirm).click()
    const banResponse = await banResponsePromise
    expect(banResponse.status()).toBe(201)
    await expect(banDialog).toBeHidden()

    // Switch to Banned tab and verify Bob appears with reason + count badge.
    const bannedTab = alice.page.getByTestId(tid.serverBansTab)
    await expect(bannedTab).toContainText("1", { timeout: 20_000 })
    await bannedTab.click()
    const banRow = alice.page.getByTestId(tid.serverBanRow(userId("bob")))
    await expect(banRow).toBeVisible({ timeout: 20_000 })
    await expect(banRow).toContainText(userName("bob"))
    await expect(banRow).toContainText("Spamming promo links")

    // Bob tries to rejoin using the invite link -> rejected with 403 and clear message.
    await bob.page.goto(`/c/invite/${inviteToken}`)
    const joinResPromise = bob.page.waitForResponse((response) =>
      response.request().method() === "POST"
      && new URL(response.url()).pathname === `/api/community/invites/${inviteToken}/join`,
    )
    await bob.page.getByRole("button", { name: /join server/i }).first().click()
    const joinRes = await joinResPromise
    expect(joinRes.status()).toBe(403)
    await expect(bob.page.getByText(/banned from this server/i)).toBeVisible({ timeout: 10_000 })

    // Alice unbans Bob from the Banned tab.
    await alice.page.getByTestId(tid.serverUnbanButton(userId("bob"))).click()
    const unbanDialog = alice.page.getByRole("alertdialog", { name: new RegExp(`Unban ${userName("bob")}`) })
    await expect(unbanDialog).toBeVisible()
    const unbanResPromise = alice.page.waitForResponse((response) =>
      response.request().method() === "DELETE"
      && new URL(response.url()).pathname === `/api/community/servers/${serverId}/bans/${userId("bob")}`,
    )
    await unbanDialog.getByRole("button", { name: "Unban", exact: true }).click()
    const unbanRes = await unbanResPromise
    expect(unbanRes.status()).toBe(204)
    await expect(banRow).toHaveCount(0)
    await expect(alice.page.getByText("No banned users", { exact: true })).toBeVisible({ timeout: 20_000 })

    // Bob can now rejoin via the same invite link!
    await bob.page.goto(`/c/invite/${inviteToken}`)
    await bob.page.getByRole("button", { name: /join server/i }).first().click()
    await bob.page.waitForURL(new RegExp(`/c/channels/${serverId}`), { timeout: 20_000, waitUntil: "commit" })
    await expect(bob.page).toHaveURL(new RegExp(`/c/channels/${serverId}`))
  })

  test("unauthenticated visitor loads server icon and inviter/member avatars on /c/invite/:token", async ({ caseActors, caseResources }) => {
    const actors = await caseActors(["alice", "bob"])
    const { sessionCookie, userId } = actors
    const { seedServer, seedJoinServer, createInvite } = actors.seed

    const serverId = await seedServer("alice", `Public Media ${Date.now()}`)
    await seedJoinServer("alice", "bob", serverId)
    await Promise.all([
      uploadPng(sessionCookie("alice"), `/api/community/servers/${serverId}/icon`, "server-icon.png"),
      uploadPng(sessionCookie("alice"), "/api/community/users/me/avatar", "alice-avatar.png"),
      uploadPng(sessionCookie("bob"), "/api/community/users/me/avatar", "bob-avatar.png"),
    ])
    const inviteToken = await createInvite("alice", serverId)
    const encodedToken = encodeURIComponent(inviteToken)
    const iconPath = `/api/community/invites/${encodedToken}/icon`
    const avatarPathPrefix = `/api/community/invites/${encodedToken}/avatars/`
    const avatarPaths = [userId("alice"), userId("bob")].map((uid) => `${avatarPathPrefix}${encodeURIComponent(uid)}`)

    const expectReadyImages = async (locator: Locator, expectedCount: number, expectedPrefix: string) => {
      await expect(locator).toHaveCount(expectedCount, { timeout: 20_000 })
      for (let i = 0; i < expectedCount; i += 1) {
        await expect(locator.nth(i)).toHaveAttribute("data-remote-image-state", "ready", { timeout: 20_000 })
      }
      const imgs = await locator.evaluateAll((els) =>
        els.map((el) => {
          const img = el as HTMLImageElement
          return { src: img.getAttribute("src") ?? "", complete: img.complete, naturalWidth: img.naturalWidth }
        }),
      )
      for (const img of imgs) {
        expect(img.src).toContain(expectedPrefix)
        expect(img.complete).toBe(true)
        expect(img.naturalWidth).toBeGreaterThan(0)
      }
      return imgs.map((img) => img.src)
    }

    const context = await caseResources.newContext()
    try {
      expect((await context.cookies(WEB_URL)).filter((c) => c.name.startsWith("better-auth"))).toEqual([])
      const page = await context.newPage()
      const pageErrors: string[] = []
      page.on("pageerror", (error) => {
        pageErrors.push(error.message)
      })
      const mediaResponses: Array<{ pathname: string; status: number; nosniff: string | undefined }> = []
      const failedMediaResponses: Array<{ pathname: string; status: number }> = []
      page.on("response", (response) => {
        const { pathname } = new URL(response.url())
        if (!pathname.startsWith("/api/community/") || !/(?:\/icon|\/avatars?(?:\/|$)|\/attachments\/)/.test(pathname)) return
        const status = response.status()
        if (status >= 400) failedMediaResponses.push({ pathname, status })
        if (pathname === iconPath || pathname.startsWith(avatarPathPrefix)) {
          mediaResponses.push({ pathname, status, nosniff: response.headers()["x-content-type-options"] })
        }
      })

      await page.goto(`/c/invite/${inviteToken}`)

      await expectReadyImages(
        page.locator('[data-alook="invite-landing-icon"] img[data-remote-image-kind="identity"]'),
        1,
        iconPath,
      )
      const avatarSrcs = await expectReadyImages(
        page.locator('[data-alook="invite-landing-card"] img[data-slot="avatar-image"][data-remote-image-kind="identity"]'),
        3,
        avatarPathPrefix,
      )
      for (const avatarPath of avatarPaths) {
        expect(avatarSrcs.some((src) => src.includes(avatarPath))).toBe(true)
      }

      expect(pageErrors).toEqual([])
      expect(failedMediaResponses).toEqual([])
      for (const pathname of [iconPath, ...avatarPaths]) {
        expect(mediaResponses.find((r) => r.pathname === pathname)).toEqual({
          pathname,
          status: 200,
          nosniff: "nosniff",
        })
      }
    } finally {
      await caseResources.closeContext(context)
    }
  })
})
