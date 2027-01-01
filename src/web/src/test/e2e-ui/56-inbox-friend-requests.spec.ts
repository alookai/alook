import { CommunityAcceptedFriendsReadSchema } from "@alook/shared"
import { CURRENT_COMMUNITY_FIXTURE_HEADERS, confirmCommunityFixtureApiResponse, currentCommunityFixtureError } from "./_fixtures/business-contract"
import type { Locator, Page } from "@playwright/test"
import { expect, test } from "./_fixtures/case-fixture"
import {
  GEOMETRY_EPSILON,
  gotoAfterUserWsAuth,
  measureTouchTarget,
  waitForElementMotion,
} from "./_fixtures/actions"
import { tid } from "./_fixtures/testids"

async function expectInboxUnreadCount(page: Page) {
  await expect(page.getByTestId(tid.inboxTrigger).locator('[data-slot="inbox-unread-indicator"]')).not.toHaveAttribute("data-count", "0")
}

async function expectNoInboxUnreadCount(page: Page) {
  await expect(page.getByTestId(tid.inboxTrigger).locator('[data-slot="inbox-unread-indicator"]')).toHaveAttribute("data-count", "0")
}

async function clearMessageInbox(page: Page) {
  for (const path of [
    "/api/community/users/me/inbox/mentions/read-all",
    "/api/community/users/me/inbox/unreads/read-all",
    "/api/community/users/me/inbox/dms/read-all",
  ]) {
    expect((await confirmCommunityFixtureApiResponse(page.request.post(path, { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS }))).ok()).toBe(true)
  }
}

async function clientRect(locator: Locator) {
  return locator.evaluate((element) => {
    const { width, height } = element.getBoundingClientRect()
    return { width, height }
  })
}

async function siblingActionStructure(
  navigation: Locator,
  acceptName: string,
  rejectName: string,
) {
  return navigation.evaluate((node, names) => {
    const layout = node.parentElement
    const row = layout?.parentElement
    const buttons = Array.from(row?.querySelectorAll("button") ?? [])
    const accept = buttons.find((button) => button.getAttribute("aria-label") === names.acceptName)
    const reject = buttons.find((button) => button.getAttribute("aria-label") === names.rejectName)
    return {
      actionsAreSiblings: accept?.parentElement?.parentElement === layout
        && reject?.parentElement?.parentElement === layout,
      navigationContainsAction: Boolean(accept && node.contains(accept))
        || Boolean(reject && node.contains(reject)),
      nestedInteractiveCount: row?.querySelectorAll("button button").length ?? -1,
    }
  }, { acceptName, rejectName })
}

function expectMinimumRect(
  label: string,
  rect: { width: number; height: number },
  minimum: number,
) {
  expect.soft(rect.width, `${label} width`).toBeGreaterThanOrEqual(minimum - GEOMETRY_EPSILON)
  expect.soft(rect.height, `${label} height`).toBeGreaterThanOrEqual(minimum - GEOMETRY_EPSILON)
}

async function expectCompactTouchTarget(
  label: string,
  locator: Locator,
  expectedVisualHeight: number,
  minimumTouch = 44,
) {
  const metrics = await measureTouchTarget(locator)
  expect.soft(metrics.visualHeight, `${label} visual height min`)
    .toBeGreaterThanOrEqual(expectedVisualHeight - 1)
  expect.soft(metrics.visualHeight, `${label} visual height max`)
    .toBeLessThanOrEqual(expectedVisualHeight + 1)
  expect.soft(metrics.touchWidth, `${label} touch width`)
    .toBeGreaterThanOrEqual(minimumTouch - GEOMETRY_EPSILON)
  expect.soft(metrics.touchHeight, `${label} touch height`)
    .toBeGreaterThanOrEqual(minimumTouch - GEOMETRY_EPSILON)
}

async function expectExactRect(
  label: string,
  locator: Locator,
  size: number,
) {
  await expect.poll(
    () => clientRect(locator),
    { message: `${label} stable rect` },
  ).toEqual({ width: size, height: size })
}

test.describe("actionable Inbox friend requests", () => {
  test.setTimeout(120_000)

  test("fans out live, survives opening, and owns the Friends New URL", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser, userId } = actors
    const { seedPendingFriendRequest, seedCancelFriendRequest } = actors.seed

    const bob = await asUser("bob")
    await bob.page.setViewportSize({ width: 1280, height: 900 })
    await clearMessageInbox(bob.page)
    await gotoAfterUserWsAuth(bob.page, "/c/me/friends")

    const friendshipId = await seedPendingFriendRequest("alice", "bob", userId("bob"))
    actors.onCleanup(() => seedCancelFriendRequest("alice", friendshipId))
    try {
      await expect(bob.page.getByTestId(tid.friendsShortcutBadge)).toHaveText("1")
      await expect(bob.page.getByTestId(tid.friendsNewBadge)).toHaveText("1")
      await expectInboxUnreadCount(bob.page)

      const trigger = bob.page.getByTestId(tid.inboxTrigger)
      const indicator = trigger.locator('[data-slot="inbox-unread-indicator"]')
      await expect(indicator).toHaveAttribute("data-unread", "true")
      const circle = indicator.locator('[data-slot="inbox-unread-circle"]')
      await waitForElementMotion(circle)
      const beforeColor = await circle.evaluate((node) => getComputedStyle(node).backgroundColor)
      await bob.page.emulateMedia({ reducedMotion: "reduce" })
      await expect.poll(() => circle.evaluate((node) => getComputedStyle(node).backgroundColor)).toBe(beforeColor)
      const circleBox = await circle.boundingBox()
      const buttonBox = await trigger.boundingBox()
      const settingsBox = await bob.page.getByTestId(tid.userSettingsOpen).boundingBox()
      const userBarBox = await bob.page.getByTestId(tid.userBar).boundingBox()
      expect(circleBox).not.toBeNull()
      expect(buttonBox).not.toBeNull()
      expect(settingsBox).not.toBeNull()
      expect(userBarBox).not.toBeNull()
      expect(circleBox!.x).toBeGreaterThanOrEqual(buttonBox!.x)
      expect(circleBox!.x + circleBox!.width).toBeLessThanOrEqual(buttonBox!.x + buttonBox!.width)
      expect(Math.abs(circleBox!.y + circleBox!.height / 2 - (buttonBox!.y + buttonBox!.height / 2))).toBeLessThan(1)
      expect(buttonBox!.x).toBeGreaterThanOrEqual(userBarBox!.x)
      expect(buttonBox!.x + buttonBox!.width).toBeLessThanOrEqual(settingsBox!.x)
      expect(settingsBox!.x + settingsBox!.width).toBeLessThanOrEqual(userBarBox!.x + userBarBox!.width)
      expect(Math.abs(buttonBox!.y + buttonBox!.height / 2 - (settingsBox!.y + settingsBox!.height / 2))).toBeLessThan(1)
      await bob.page.emulateMedia({ reducedMotion: "no-preference" })
      await trigger.click()
      await expect(indicator).toHaveAttribute("data-unread", "false")
      const row = bob.page.getByTestId(tid.inboxFriendRequest(friendshipId))
      await expect(row).toBeVisible()
      await expect(bob.page.getByText("Friend requests — 1", { exact: true })).toBeVisible()
      await expect(bob.page.getByText("Caught up", { exact: true })).toHaveCount(0)
      await expect(bob.page.getByRole("button", { name: "Mark all read" })).toHaveCount(0)

      await trigger.click()
      await expectInboxUnreadCount(bob.page)
      await trigger.click()
      await expect(row).toBeVisible()

      const open = bob.page.getByTestId(tid.inboxFriendRequestOpen(friendshipId))
      const accept = bob.page.getByTestId(tid.inboxFriendRequestAccept(friendshipId))
      const reject = bob.page.getByTestId(tid.inboxFriendRequestReject(friendshipId))
      expect(await open.evaluate((node, actionIds) => (
        actionIds.every((id) => !node.contains(document.querySelector(`[data-testid='${id}']`)))
      ), [tid.inboxFriendRequestAccept(friendshipId), tid.inboxFriendRequestReject(friendshipId)])).toBe(true)
      await expect(accept).toHaveAccessibleName(/Accept .+ friend request/)
      await expect(reject).toHaveAccessibleName(/Reject .+ friend request/)

      await open.click()
      await expect(bob.page).toHaveURL(/\/c\/me\/friends\?tab=new$/)
      await expect(bob.page.getByRole("tab", { name: /New/ })).toHaveAttribute("aria-selected", "true")
    } finally {
      await seedCancelFriendRequest("alice", friendshipId)
    }
  })

  test("keeps requests above DM/server unread and Mark all is message-only", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob", "carol"])
    const { asUser, userId } = actors
    const {
      seedServer,
      seedChannel,
      seedJoinServer,
      seedDm,
      seedMessage,
      seedDmMessage,
      seedPendingFriendRequest,
      seedCancelFriendRequest,
    } = actors.seed

    const stamp = Date.now()
    const serverName = `Friend request mix ${stamp}`
    const serverId = await seedServer("alice", serverName)
    const channelId = await seedChannel("alice", serverId, `friend-mix-${stamp}`)
    await seedJoinServer("alice", "bob", serverId)
    const dmId = await seedDm("alice", userId("bob"))

    const bob = await asUser("bob")
    await clearMessageInbox(bob.page)
    await gotoAfterUserWsAuth(bob.page, "/c/me/friends")
    const friendshipId = await seedPendingFriendRequest("carol", "bob", userId("bob"))
    actors.onCleanup(() => seedCancelFriendRequest("carol", friendshipId))
    try {
      await seedMessage("alice", channelId, `Friend request channel unread ${stamp}`)
      await seedDmMessage("alice", dmId, `Friend request DM unread ${stamp}`)

      await expect(
        bob.page.getByTestId(tid.inboxTrigger).locator('[data-slot="inbox-unread-indicator"]'),
      ).toHaveAttribute("data-count", "3")
      await bob.page.getByTestId(tid.inboxTrigger).click()
      const requestRow = bob.page.getByTestId(tid.inboxFriendRequest(friendshipId))
      const dmRow = bob.page.getByTestId(tid.inboxUnreadDm(dmId))
      const serverRow = bob.page.getByTestId(tid.inboxUnreadChannel(channelId))
      await expect(requestRow).toBeVisible()
      await expect(dmRow).toBeVisible()
      await expect(serverRow).toBeVisible()
      await waitForElementMotion(bob.page.getByTestId(tid.inboxUnreadDeck))

      await expect.poll(async () => {
        const [requestBox, dmBox, serverBox] = await Promise.all([
          requestRow.boundingBox(),
          dmRow.boundingBox(),
          serverRow.boundingBox(),
        ])
        if (!requestBox || !dmBox || !serverBox) return false
        return requestBox.y < serverBox.y && serverBox.y < dmBox.y
      }).toBe(true)
      await expect(bob.page.locator('[data-deck-slot="0"]').getByTestId(tid.inboxUnreadDm(dmId))).toBeVisible()
      await expect(bob.page.locator('[data-deck-slot="1"]').getByTestId(tid.inboxUnreadChannel(channelId))).toBeVisible()

      await bob.page.getByRole("button", { name: "Mark all read" }).click()
      await expect(requestRow).toBeVisible()
      await expect(dmRow).toHaveCount(0)
      await expect(serverRow).toHaveCount(0)
      await expect(bob.page.getByRole("button", { name: "Mark all read" })).toHaveCount(0)
      await expectInboxUnreadCount(bob.page)
    } finally {
      await seedCancelFriendRequest("carol", friendshipId)
    }
  })

  test("a failed action keeps its keyed row while another request remains usable", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob", "carol"])
    const { asUser, userId } = actors
    const { seedPendingFriendRequest, seedCancelFriendRequest } = actors.seed

    const firstId = await seedPendingFriendRequest("alice", "bob", userId("bob"))
    actors.onCleanup(() => seedCancelFriendRequest("alice", firstId))
    const secondId = await seedPendingFriendRequest("carol", "bob", userId("bob"))
    actors.onCleanup(() => seedCancelFriendRequest("carol", secondId))
    const bob = await asUser("bob")
    let releaseFailure!: () => void
    let markFirstAttempt!: () => void
    const failureGate = new Promise<void>((resolve) => { releaseFailure = resolve })
    const firstAttempt = new Promise<void>((resolve) => { markFirstAttempt = resolve })
    let attempts = 0
    actors.onCleanup(async () => {
      if (!bob.page.isClosed()) await bob.page.unroute(`**/api/community/friends/${firstId}/accept`)
    })
    actors.onCleanup(async () => { releaseFailure() })
    await bob.page.route(`**/api/community/friends/${firstId}/accept`, async (route) => {
      attempts += 1
      if (attempts === 1) {
        markFirstAttempt()
        await failureGate
        await route.fulfill(currentCommunityFixtureError("forced retry", 503))
        return
      }
      await route.continue()
    })

    try {
      await clearMessageInbox(bob.page)
      await gotoAfterUserWsAuth(bob.page, "/c/me/friends")
      await expect(bob.page.getByTestId(tid.friendsShortcutBadge)).toHaveText("2")
      await expect(bob.page.getByTestId(tid.friendsNewBadge)).toHaveText("2")
      await bob.page.getByTestId(tid.inboxTrigger).click()

      const firstRow = bob.page.getByTestId(tid.inboxFriendRequest(firstId))
      const secondRow = bob.page.getByTestId(tid.inboxFriendRequest(secondId))
      const firstAccept = bob.page.getByTestId(tid.inboxFriendRequestAccept(firstId))
      const secondReject = bob.page.getByTestId(tid.inboxFriendRequestReject(secondId))
      await firstAccept.click()
      await firstAttempt
      await expect(firstRow).toHaveAttribute("aria-busy", "true")
      await expect(firstAccept).toBeDisabled()
      await expect(secondReject).toBeEnabled()
      await expect(bob.page).toHaveURL(/\/c\/me\/friends$/)

      releaseFailure()
      await expect(firstRow.getByRole("status")).toContainText("Couldn’t accept")
      await expect(firstRow.getByRole("button", { name: "Retry" })).toBeVisible()
      await expect(bob.page.getByText("Friend requests — 2", { exact: true })).toBeVisible()
      await expect(bob.page.getByTestId(tid.friendsShortcutBadge)).toHaveText("2")

      await firstRow.getByRole("button", { name: "Retry" }).click()
      await expect(firstRow).toHaveCount(0)
      await expect(bob.page.getByText("Friend requests — 1", { exact: true })).toBeVisible()
      await expect(bob.page.getByTestId(tid.friendsShortcutBadge)).toHaveText("1")
      await expect(bob.page.getByTestId(tid.friendsNewBadge)).toHaveText("1")

      await secondReject.focus()
      await expect(secondReject).toBeFocused()
      await secondReject.press("Enter")
      await expect(secondRow).toHaveCount(0)
      await expect(bob.page.getByTestId(tid.friendsShortcutBadge)).toHaveCount(0)
      await expect(bob.page.getByTestId(tid.friendsNewBadge)).toHaveCount(0)
      await expectNoInboxUnreadCount(bob.page)

      await bob.page.getByTestId(tid.inboxTrigger).click()
      await bob.page.getByRole("link", { name: "Friends", exact: true }).click()
      const accepted = await confirmCommunityFixtureApiResponse(bob.page.request.get("/api/community/friends/accepted", { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS }))
      expect(accepted.ok()).toBe(true)
      const acceptedBody = CommunityAcceptedFriendsReadSchema.parse(await accepted.json())
      if (acceptedBody.stale) throw new Error("Accepted friend fixture read is stale")
      const relation = acceptedBody.friends.find(friend => friend.userId === userId("alice"))
      const alice = acceptedBody.resources.profiles.find(profile => profile.id === relation?.userId)
      expect(alice).toBeDefined()
      const allFriends = bob.page.getByRole("tabpanel", { name: "All", exact: true })
        .getByText("All friends — 1", { exact: true }).locator("..")
      await expect(allFriends).toHaveCount(1)
      const aliceRow = allFriends.getByRole("button", { name: `${alice!.name}#${alice!.discriminator}`, exact: true })
      await expect(aliceRow).toHaveCount(1)
      await expect(aliceRow).toBeVisible()
    } finally {
      releaseFailure()
      await bob.page.unroute(`**/api/community/friends/${firstId}/accept`)
      await seedCancelFriendRequest("alice", firstId)
      await seedCancelFriendRequest("carol", secondId)
    }
  })

  test("reconnect reconciles a request cancelled while its event was missed", async ({ caseActors }) => {
    const actors = await caseActors(["bob", "dave"])
    const { asUser, userId } = actors
    const { seedPendingFriendRequest, seedCancelFriendRequest } = actors.seed

    const bob = await asUser("bob")
    actors.onCleanup(() => bob.context.setOffline(false))
    await gotoAfterUserWsAuth(bob.page, "/c/me/friends")
    const friendshipId = await seedPendingFriendRequest("dave", "bob", userId("bob"))
    actors.onCleanup(() => seedCancelFriendRequest("dave", friendshipId))
    const row = bob.page.getByTestId(tid.inboxFriendRequest(friendshipId))

    try {
      await bob.page.getByTestId(tid.inboxTrigger).click()
      await expect(row).toBeVisible()
      await bob.context.setOffline(true)
      await seedCancelFriendRequest("dave", friendshipId)
      await expect(row).toBeVisible()
      await bob.context.setOffline(false)
      await expect(row).toHaveCount(0, { timeout: 30_000 })
    } finally {
      await bob.context.setOffline(false)
      await seedCancelFriendRequest("dave", friendshipId)
    }
  })

  test("mobile actions keep 44px targets, readable labels, focus, and row-local busy state", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser, userId } = actors
    const {
      seedServer,
      seedChannel,
      seedJoinServer,
      seedPendingFriendRequest,
      seedCancelFriendRequest,
    } = actors.seed

    const stamp = Date.now()
    const serverId = await seedServer("alice", `Friend request mobile ${stamp}`)
    await seedChannel("alice", serverId, `friend-mobile-${stamp}`)
    await seedJoinServer("alice", "bob", serverId)
    const bob = await asUser("bob")
    await bob.page.setViewportSize({ width: 390, height: 844 })
    await clearMessageInbox(bob.page)
    await gotoAfterUserWsAuth(bob.page, `/c/channels/${serverId}`)
    const inboxTrigger = bob.page.getByTestId(tid.inboxTrigger)
    await expect(inboxTrigger).toBeVisible()
    const startingUrl = bob.page.url()
    const friendshipId = await seedPendingFriendRequest("alice", "bob", userId("bob"))
    actors.onCleanup(() => seedCancelFriendRequest("alice", friendshipId))

    try {
      await inboxTrigger.click()
      const inboxSurface = bob.page.getByTestId(tid.userBarExtension)
      await expect(inboxSurface).toBeVisible()
      await expect(inboxSurface).toHaveAttribute("data-extension", "inbox")
      const row = bob.page.getByTestId(tid.inboxFriendRequest(friendshipId))
      const accept = bob.page.getByTestId(tid.inboxFriendRequestAccept(friendshipId))
      const reject = bob.page.getByTestId(tid.inboxFriendRequestReject(friendshipId))
      await expect(accept).toHaveAccessibleName(/Accept .+ friend request/)
      await expect(reject).toHaveAccessibleName(/Reject .+ friend request/)
      await waitForElementMotion(inboxSurface)
      for (const action of [accept, reject]) {
        const box = await action.boundingBox()
        expect(box).not.toBeNull()
        expect(box!.width).toBeGreaterThanOrEqual(44 - GEOMETRY_EPSILON)
        expect(box!.height).toBeGreaterThanOrEqual(44 - GEOMETRY_EPSILON)
      }

      await reject.focus()
      await expect(reject).toBeFocused()
      const response = bob.page.waitForResponse((candidate) => (
        candidate.request().method() === "POST"
        && new URL(candidate.url()).pathname === `/api/community/friends/${friendshipId}/reject`
      ))
      await reject.press("Enter")
      expect((await response).status()).toBe(200)
      await expect(row).toHaveCount(0)
      expect(bob.page.url()).toBe(startingUrl)
    } finally {
      await seedCancelFriendRequest("alice", friendshipId)
    }
  })

  test("locks 390px navigation and retry targets plus 640px action geometry on both surfaces", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob", "carol"])
    const { asUser, userId, userName } = actors
    const {
      seedServer,
      seedChannel,
      seedJoinServer,
      seedPendingFriendRequest,
      seedCancelFriendRequest,
    } = actors.seed

    const stamp = Date.now()
    const serverId = await seedServer("alice", `Friend request geometry ${stamp}`)
    await seedChannel("alice", serverId, `friend-geometry-${stamp}`)
    await seedJoinServer("alice", "bob", serverId)
    const inboxRequestId = await seedPendingFriendRequest("alice", "bob", userId("bob"))
    actors.onCleanup(() => seedCancelFriendRequest("alice", inboxRequestId))
    const friendsRequestId = await seedPendingFriendRequest("carol", "bob", userId("bob"))
    actors.onCleanup(() => seedCancelFriendRequest("carol", friendsRequestId))
    const bob = await asUser("bob")
    const inboxAcceptPath = `/api/community/friends/${inboxRequestId}/accept`
    const friendsAcceptPath = `/api/community/friends/${friendsRequestId}/accept`
    actors.onCleanup(async () => {
      if (!bob.page.isClosed()) await bob.page.unroute(`**${inboxAcceptPath}`)
    })
    actors.onCleanup(async () => {
      if (!bob.page.isClosed()) await bob.page.unroute(`**${friendsAcceptPath}`)
    })
    await bob.page.route(`**${inboxAcceptPath}`, async (route) => {
      await route.fulfill(currentCommunityFixtureError("forced inbox geometry retry", 503))
    })
    await bob.page.route(`**${friendsAcceptPath}`, async (route) => {
      await route.fulfill(currentCommunityFixtureError("forced friends geometry retry", 503))
    })

    try {
      await bob.page.setViewportSize({ width: 390, height: 844 })
      await clearMessageInbox(bob.page)
      await gotoAfterUserWsAuth(bob.page, `/c/channels/${serverId}`)

      const inboxTrigger = bob.page.getByTestId(tid.inboxTrigger)
      await inboxTrigger.click()
      const inboxRow = bob.page.getByTestId(tid.inboxFriendRequest(inboxRequestId))
      await expect(inboxRow).toBeVisible()
      const inboxNavigation = bob.page.getByTestId(tid.inboxFriendRequestOpen(inboxRequestId))
      const inboxAccept = bob.page.getByTestId(tid.inboxFriendRequestAccept(inboxRequestId))
      const inboxReject = bob.page.getByTestId(tid.inboxFriendRequestReject(inboxRequestId))
      const inboxAcceptName = `Accept ${userName("alice")}'s friend request`
      const inboxRejectName = `Reject ${userName("alice")}'s friend request`
      const inboxStructure = await siblingActionStructure(inboxNavigation, inboxAcceptName, inboxRejectName)
      expect.soft(inboxStructure.actionsAreSiblings, "Inbox navigation/action groups are siblings").toBe(true)
      expect.soft(inboxStructure.navigationContainsAction, "Inbox navigation has no nested action").toBe(false)
      expect.soft(inboxStructure.nestedInteractiveCount, "Inbox row has no nested interactive control").toBe(0)
      expectMinimumRect("390px Inbox navigation", await clientRect(inboxNavigation), 44)
      expectMinimumRect("390px Inbox Accept", await clientRect(inboxAccept), 44)
      expectMinimumRect("390px Inbox Reject", await clientRect(inboxReject), 44)

      await inboxAccept.click()
      const inboxRetry = inboxRow.getByRole("button", { name: "Retry" })
      await expect(inboxRetry).toBeVisible()
      await expectCompactTouchTarget("390px Inbox Retry", inboxRetry, 28)

      await inboxNavigation.click()
      await expect(bob.page).toHaveURL(/\/c\/me\/friends\?tab=new$/)
      const friendsName = userName("carol")
      const friendsNavigation = bob.page.getByRole("button", { name: friendsName, exact: true })
      const friendsRow = friendsNavigation.locator("..").locator("..")
      const friendsAcceptName = `Accept ${friendsName}'s friend request`
      const friendsRejectName = `Reject ${friendsName}'s friend request`
      const friendsAccept = friendsRow.getByRole("button", { name: friendsAcceptName })
      const friendsReject = friendsRow.getByRole("button", { name: friendsRejectName })
      await expect(friendsNavigation).toBeVisible()
      const friendsStructure = await siblingActionStructure(friendsNavigation, friendsAcceptName, friendsRejectName)
      expect.soft(friendsStructure.actionsAreSiblings, "Friends navigation/action groups are siblings").toBe(true)
      expect.soft(friendsStructure.navigationContainsAction, "Friends navigation has no nested action").toBe(false)
      expect.soft(friendsStructure.nestedInteractiveCount, "Friends row has no nested interactive control").toBe(0)
      expectMinimumRect("390px Friends profile navigation", await clientRect(friendsNavigation), 44)
      expectMinimumRect("390px Friends Accept", await clientRect(friendsAccept), 44)
      expectMinimumRect("390px Friends Reject", await clientRect(friendsReject), 44)

      await friendsAccept.click()
      const friendsRetry = friendsRow.getByRole("button", { name: "Retry" })
      await expect(friendsRetry).toBeVisible()
      await expectCompactTouchTarget("390px Friends Retry", friendsRetry, 28)

      await bob.page.setViewportSize({ width: 640, height: 900 })
      await bob.page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
      await expectExactRect("640px Friends Accept", friendsAccept, 32)
      await expectExactRect("640px Friends Reject", friendsReject, 32)

      await inboxTrigger.click()
      await expect(inboxRow).toBeVisible()
      await expectExactRect("640px Inbox Accept", inboxAccept, 44)
      await expectExactRect("640px Inbox Reject", inboxReject, 44)
    } finally {
      if (!bob.page.isClosed()) {
        await bob.page.unroute(`**${inboxAcceptPath}`)
        await bob.page.unroute(`**${friendsAcceptPath}`)
      }
      await seedCancelFriendRequest("alice", inboxRequestId)
      await seedCancelFriendRequest("carol", friendsRequestId)
    }
  })
})
