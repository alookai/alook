import { test, expect } from "./_fixtures/case-fixture"
import { tid } from "./_fixtures/testids"
import { sendMessage } from "./_fixtures/actions"

// Journey 65 — Home temporary group chat (group_dm, max 32, /.group/<8char>).
// Covers: create group -> member invites own friend -> rename -> owner leaves
// with automatic handoff -> new owner dissolves with live eviction.
test.describe("home temporary group chat", () => {
  test("creates a group, invites a member's friend, renames, hands off ownership on leave, and dissolves live", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob", "carol"])
    const { asUser, userId, userName } = actors
    const { seedFriendship } = actors.seed

    // Alice ↔ Bob and Bob ↔ Carol (Alice and Carol are NOT friends).
    await seedFriendship("alice", "bob", userId("bob"))
    await seedFriendship("bob", "carol", userId("carol"))

    const alice = await asUser("alice")
    const bob = await asUser("bob")
    const carol = await asUser("carol")

    await alice.page.goto("/c/me/friends")
    await expect(alice.page.getByTestId(tid.groupDmCreateOpen)).toBeVisible({ timeout: 20_000 })

    // 1. Alice creates a group with Bob.
    await alice.page.getByTestId(tid.groupDmCreateOpen).click()
    await alice.page.getByTestId(tid.contactsMenuNewGroup).click()
    await expect(alice.page.getByTestId(tid.groupDmCreateDialog)).toBeVisible()
    await alice.page.getByTestId(tid.groupDmCreateName).fill("Sprint Sync")
    await alice.page.getByTestId(tid.groupDmCreateCandidate(userId("bob"))).click()
    await expect(alice.page.getByTestId(tid.groupDmCreateCounter)).toHaveText("2 / 32")
    await alice.page.getByTestId(tid.groupDmCreateSubmit).click()

    await alice.page.waitForURL(/\/c\/me\/[0-9a-z]{8}$/, { timeout: 20_000 })
    const groupId = new URL(alice.page.url()).pathname.split("/").pop()!
    await expect(alice.page.getByTestId(tid.groupDmHeaderTitle)).toHaveText("Sprint Sync")
    await expect(alice.page.getByTestId(tid.groupDmHeaderCount)).toHaveText("2 / 32")

    // Send a message referencing /.group/<groupId> to verify group ref Pill rendering.
    await sendMessage(alice.page, `Welcome to /.group/${groupId}`)
    await expect(alice.page.getByTestId(tid.channelRefPill(groupId))).toBeVisible({ timeout: 15_000 })
    await expect(alice.page.getByTestId(tid.channelRefPill(groupId))).toContainText("Sprint Sync")

    // 2. Bob opens the group and invites his own friend Carol via the reused Members drawer + AddMembersDialog.
    await bob.page.goto(`/c/me/${groupId}`)
    await expect(bob.page.getByTestId(tid.groupDmHeaderTitle)).toHaveText("Sprint Sync", { timeout: 20_000 })
    await bob.page.getByRole("button", { name: "Member list" }).click()
    await bob.page.getByRole("button", { name: "Add members" }).click()
    const inviteDialog = bob.page.getByRole("dialog")
    await expect(inviteDialog).toBeVisible()
    await inviteDialog.locator("[data-slot='people-picker-row']").filter({ hasText: userName("carol") }).getByRole("button", { name: "Add" }).click()
    await bob.page.keyboard.press("Escape")
    await bob.page.keyboard.press("Escape")
    await expect(bob.page.getByTestId(tid.groupDmHeaderCount)).toHaveText("3 / 32", { timeout: 15_000 })

    // Carol sees the group and opens it.
    await carol.page.goto(`/c/me/${groupId}`)
    await expect(carol.page.getByTestId(tid.groupDmHeaderTitle)).toHaveText("Sprint Sync", { timeout: 20_000 })

    // 3. Alice (owner) renames the group via reused ChannelHeader rename dialog.
    await alice.page.getByTestId(tid.groupDmHeaderRename).click()
    await alice.page.getByTestId(tid.groupDmRenameInput).fill("Launch Crew")
    await alice.page.getByTestId(tid.groupDmRenameSubmit).click()
    await expect(alice.page.getByTestId(tid.groupDmHeaderTitle)).toHaveText("Launch Crew", { timeout: 15_000 })
    await expect(bob.page.getByTestId(tid.groupDmHeaderTitle)).toHaveText("Launch Crew", { timeout: 15_000 })

    // 4. Alice checks member list drawer (reused CommunityPanel) and leaves -> ownership hands off to Bob.
    await alice.page.getByRole("button", { name: "Member list" }).click()
    await expect(alice.page.getByTestId(tid.memberRow(userId("carol")))).toContainText(`Invited by ${userName("bob")}`, { timeout: 15_000 })
    await alice.page.keyboard.press("Escape")
    await alice.page.getByRole("button", { name: "More channel options" }).click()
    await alice.page.getByTestId(tid.groupDmLeave).click()
    await alice.page.getByRole("button", { name: "Leave" }).last().click()
    await alice.page.waitForURL(/\/c\/me(\/(?:bots|friends))?$/, { timeout: 20_000 })

    // 5. Bob becomes the new owner and dissolves the group -> Carol is evicted live.
    await bob.page.getByRole("button", { name: "More channel options" }).click()
    await expect(bob.page.getByTestId(tid.groupDmDissolve)).toBeVisible({ timeout: 15_000 })
    await bob.page.getByTestId(tid.groupDmDissolve).click()
    await bob.page.getByRole("button", { name: "Dissolve Group" }).last().click()
    await bob.page.waitForURL(/\/c\/me(\/(?:bots|friends))?$/, { timeout: 20_000 })

    await carol.page.waitForURL(/\/c\/me(\/(?:bots|friends))?$/, { timeout: 20_000 })
    await expect(carol.page.getByTestId(tid.dmRow(groupId))).toHaveCount(0, { timeout: 15_000 })
  })
})
