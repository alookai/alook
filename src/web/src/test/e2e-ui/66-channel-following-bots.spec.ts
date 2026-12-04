import path from "node:path"
import { expect, test } from "./_fixtures/case-fixture"
import { gotoAfterUserWsAuth } from "./_fixtures/actions"
import { tid } from "./_fixtures/testids"
import { WEB_URL } from "./_setup/paths"
import { connectMachine } from "./_fixtures/community-machine"
import { enrollBot, prepareCase } from "./_fixtures/bot-profile-audit"

async function sendBotFollowMessage(
  runnerKey: string,
  channel: string,
  text: string,
  options: { follow?: "start" | "end"; seenUpToSeq?: number } = {},
): Promise<{ seq: number }> {
  const response = await fetch(`${WEB_URL}/api/community/channels/resolve/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${runnerKey}`,
      "Content-Type": "application/json",
      Origin: WEB_URL,
    },
    body: JSON.stringify({
      channel,
      content: { text },
      attachments: [],
      seenUpToSeq: options.seenUpToSeq ?? 0,
      ...(options.follow ? { follow: options.follow } : {}),
      nonce: `following-bots:${crypto.randomUUID()}`,
    }),
  })
  const raw = await response.text()
  expect(response.status, raw).toBe(200)
  const data = JSON.parse(raw) as { state: string; message: { seq: string } }
  expect(data.state).toBe("sent")
  return { seq: Number(data.message.seq.replace(/^#/, "")) }
}

test.describe("channel following bots live status card", () => {
  test("updates live on follow/unfollow, status transitions, and messages across channel and DM with zero extra refetches", async ({
    caseActors,
    caseResources,
  }) => {
    test.setTimeout(180_000)

    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { seedChannel, seedJoinServer, seedServer } = actors.seed
    const { headersFor, jsonRequest, pairMachine, createBot, joinBotToServer } = await prepareCase(actors, caseResources)

    const suffix = Date.now().toString(36)
    const serverId = await seedServer("alice", `follow-srv-${suffix}`)
    const channelName = `follow-ch-${suffix}`
    const channelId = await seedChannel("alice", serverId, channelName)
    await seedJoinServer("alice", "bob", serverId)

    const { credential, machineId } = await pairMachine()
    const machine = connectMachine(credential, caseResources, { machineId, headers: headersFor("alice") })
    await machine.opened

    const bot1Name = `AlphaBot-${suffix}`
    const bot2Name = `BetaBot-${suffix}`
    const bot1Id = await createBot(machineId, bot1Name)
    const bot2Id = await createBot(machineId, bot2Name)
    const runnerKey1 = await enrollBot(credential, bot1Id)
    const runnerKey2 = await enrollBot(credential, bot2Id)
    await joinBotToServer(runnerKey1, bot1Id, serverId)
    await joinBotToServer(runnerKey2, bot2Id, serverId)

    // Set Bot 1 running and Bot 2 idle via real machine WS.
    machine.socket.send(JSON.stringify({ type: "agent_activity", agentId: bot1Id, state: "running" }))
    machine.socket.send(JSON.stringify({ type: "agent_activity", agentId: bot2Id, state: "idle" }))

    const { servers } = await jsonRequest<{
      servers: Array<{ id: string; name: string; discriminator: string }>
    }>("alice", "/api/community/servers")
    const server = servers.find((candidate) => candidate.id === serverId)
    expect(server).toBeTruthy()
    const channelRef = `/${server!.name}#${server!.discriminator}/${channelName}`

    const saveDir = process.env.SAVE_FOLLOWING_BOTS_QA_DIR

    // Non-owner Bob opens the channel and waits for initial channel + server /following-bots hydration.
    const bob = await asUser("bob")
    const initialFollowingHydrated = bob.page.waitForResponse(
      (res) =>
        res.request().method() === "GET"
        && res.url().includes(`/api/community/channels/${channelId}/following-bots`)
        && res.status() === 200,
      { timeout: 20_000 },
    )
    const initialServerFollowingHydrated = bob.page.waitForResponse(
      (res) =>
        res.request().method() === "GET"
        && res.url().includes(`/api/community/servers/${serverId}/following-bots`)
        && res.status() === 200,
      { timeout: 20_000 },
    )
    await gotoAfterUserWsAuth(bob.page, `/c/channels/${serverId}/${channelId}`)
    const [initialRes, initialServerRes] = await Promise.all([
      initialFollowingHydrated,
      initialServerFollowingHydrated,
    ])
    expect(((await initialRes.json()) as { bots: unknown[] }).bots).toEqual([])
    expect(((await initialServerRes.json()) as { channels: Record<string, unknown> }).channels).toEqual({})

    // 1. 0 following bots => toggle button AND sidebar channel row indicator must NOT render.
    await expect(bob.page.getByTestId(tid.followingBotsToggle)).toHaveCount(0)
    await expect(bob.page.getByTestId(tid.channelRowFollowingBots(channelId))).toHaveCount(0)

    // Track GET /following-bots after initial load to prove zero thundering-herd refetch.
    let liveFollowingGets = 0
    bob.page.on("request", (req) => {
      if (req.method() === "GET" && req.url().includes("/following-bots")) {
        liveFollowingGets += 1
      }
    })

    // 2. Bot 1 follows the channel -> toggle button AND sidebar channel row running avatars appear live with zero extra GET.
    const msg1 = await sendBotFollowMessage(runnerKey1, channelRef, "Following now", { follow: "start" })
    const toggle = bob.page.getByTestId(tid.followingBotsToggle)
    const rowIndicator = bob.page.getByTestId(tid.channelRowFollowingBots(channelId))
    await expect(toggle).toBeVisible({ timeout: 15_000 })
    await expect(toggle).toContainText("1")
    await expect(rowIndicator).toBeVisible({ timeout: 15_000 })
    await expect(rowIndicator).toHaveAttribute("aria-label", `${bot1Name} is running`)
    expect(liveFollowingGets).toBe(0)

    // Open floating card -> Bot 1 visible as Running.
    await toggle.click()
    const tray = bob.page.getByTestId(tid.followingBotsTray)
    await expect(tray).toBeVisible()
    await expect(bob.page.getByTestId(tid.followingBotsRow(bot1Id))).toContainText(bot1Name)
    await expect(bob.page.getByTestId(tid.followingBotsRow(bot1Id))).toHaveAttribute("data-running", "true")

    // 3. Bot 2 (Idle) follows -> count flips to 2 with zero extra GET; Running tab stays clean, Idle tab holds Bot 2.
    const msg2 = await sendBotFollowMessage(runnerKey2, channelRef, "Watching quietly", {
      follow: "start",
      seenUpToSeq: msg1.seq,
    })
    await expect(toggle).toContainText("2", { timeout: 15_000 })
    expect(liveFollowingGets).toBe(0)
    await expect(bob.page.getByTestId(tid.followingBotsFilterRunning)).toHaveAttribute("aria-selected", "true")
    await expect(bob.page.getByTestId(tid.followingBotsFilterRunning)).toContainText("Running 1")
    await expect(bob.page.getByTestId(tid.followingBotsFilterIdle)).toContainText("Idle 1")
    await expect(bob.page.getByTestId(tid.followingBotsRow(bot1Id))).toBeVisible()
    await expect(bob.page.getByTestId(tid.followingBotsRow(bot2Id))).toHaveCount(0)

    if (saveDir) {
      await bob.page.waitForTimeout(250)
      await bob.page.screenshot({ path: path.join(saveDir, "live-e2e-channel-running.png") })
    }

    // Switch to Idle tab -> Bot 2 visible.
    await bob.page.getByTestId(tid.followingBotsFilterIdle).click()
    await expect(bob.page.getByTestId(tid.followingBotsRow(bot2Id))).toContainText(bot2Name)
    await expect(bob.page.getByTestId(tid.followingBotsRow(bot2Id))).toHaveAttribute("data-running", "false")

    if (saveDir) {
      await bob.page.waitForTimeout(250)
      await bob.page.screenshot({ path: path.join(saveDir, "live-e2e-channel-idle.png") })
    }

    // 4. Bot 1 transitions Running -> Idle live via WS status.update -> moves into Idle tab & sidebar row indicator hides!
    machine.socket.send(JSON.stringify({ type: "agent_activity", agentId: bot1Id, state: "idle" }))
    await expect(bob.page.getByTestId(tid.followingBotsFilterRunning)).toContainText("Running 0", { timeout: 15_000 })
    await expect(bob.page.getByTestId(tid.followingBotsFilterIdle)).toContainText("Idle 2", { timeout: 15_000 })
    await expect(bob.page.getByTestId(tid.followingBotsRow(bot1Id))).toHaveAttribute("data-running", "false")
    await expect(bob.page.getByTestId(tid.channelRowFollowingBots(channelId))).toHaveCount(0, { timeout: 15_000 })

    // Bot 1 transitions back Idle -> Running live -> sidebar row indicator reappears!
    machine.socket.send(JSON.stringify({ type: "agent_activity", agentId: bot1Id, state: "running" }))
    await expect(bob.page.getByTestId(tid.followingBotsFilterRunning)).toContainText("Running 1", { timeout: 15_000 })
    await expect(bob.page.getByTestId(tid.followingBotsFilterIdle)).toContainText("Idle 1", { timeout: 15_000 })
    await expect(bob.page.getByTestId(tid.channelRowFollowingBots(channelId))).toBeVisible({ timeout: 15_000 })

    // 5. Both bots unfollow -> count drops 2 -> 1 -> 0 with zero extra GET, toggle & tray disappear cleanly.
    const msg3 = await sendBotFollowMessage(runnerKey2, channelRef, "Done watching", {
      follow: "end",
      seenUpToSeq: msg2.seq,
    })
    await expect(toggle).toContainText("1", { timeout: 15_000 })
    await sendBotFollowMessage(runnerKey1, channelRef, "All done", {
      follow: "end",
      seenUpToSeq: msg3.seq,
    })
    await expect(bob.page.getByTestId(tid.followingBotsToggle)).toHaveCount(0, { timeout: 15_000 })
    await expect(bob.page.getByTestId(tid.followingBotsTray)).toHaveCount(0)
    expect(liveFollowingGets).toBe(0)

    // 6. Verify unified 1:1 DM surface (Alice ↔ Bot 1).
    const createdDm = await jsonRequest<{ conversation: { id: string } }>(
      "alice",
      "/api/community/channels",
      {
        method: "POST",
        body: JSON.stringify({ type: "dm", userId: bot1Id }),
      },
    )
    const dmId = createdDm.conversation.id
    const aliceProfile = await jsonRequest<{ name: string; discriminator: string }>(
      "alice",
      "/api/community/users/me/profile",
    )
    const dmRef = `/.dm/${aliceProfile.name}#${aliceProfile.discriminator}`
    const alice = await asUser("alice")
    const dmFollowingHydrated = alice.page.waitForResponse(
      (res) =>
        res.request().method() === "GET"
        && res.url().includes(`/api/community/channels/${dmId}/following-bots`)
        && res.status() === 200,
      { timeout: 20_000 },
    )
    const dmSidebarFollowingHydrated = alice.page.waitForResponse(
      (res) =>
        res.request().method() === "GET"
        && res.url().includes("/api/community/users/me/dms/following-bots")
        && res.status() === 200,
      { timeout: 20_000 },
    )
    await gotoAfterUserWsAuth(alice.page, `/c/me/${dmId}`)
    await Promise.all([dmFollowingHydrated, dmSidebarFollowingHydrated])
    await expect(alice.page.getByTestId(tid.dmHeader)).toBeVisible({ timeout: 15_000 })
    await expect(alice.page.getByTestId(tid.followingBotsToggle)).toHaveCount(0)

    await sendBotFollowMessage(runnerKey1, dmRef, "Following this DM", { follow: "start" })
    const dmToggle = alice.page.getByTestId(tid.followingBotsToggle)
    await expect(dmToggle).toBeVisible({ timeout: 15_000 })
    await expect(dmToggle).toContainText("1")
    await expect(alice.page.getByTestId(tid.channelRowFollowingBots(dmId))).toBeVisible({ timeout: 15_000 })
    await dmToggle.click()
    await expect(alice.page.getByTestId(tid.followingBotsRow(bot1Id))).toContainText(bot1Name)

    if (saveDir) {
      await alice.page.waitForTimeout(250)
      await alice.page.screenshot({ path: path.join(saveDir, "live-e2e-dm-running.png") })
    }
  })
})
