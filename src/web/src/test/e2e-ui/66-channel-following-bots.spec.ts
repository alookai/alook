import path from "node:path"
import { expect, test } from "./_fixtures/case-fixture"
import { gotoAfterUserWsAuth } from "./_fixtures/actions"
import { tid } from "./_fixtures/testids"
import { WEB_URL } from "./_setup/paths"
import { connectMachine } from "./_fixtures/community-machine"
import { enrollBot, prepareCase } from "./_fixtures/bot-profile-audit"

async function mutateBotMark(
  runnerKey: string,
  method: "PUT" | "DELETE",
  channel: string,
  seq: number,
  property: { type: "mark"; value: true; follow?: boolean },
): Promise<void> {
  const response = await fetch(`${WEB_URL}/api/community/messages/resolve/properties`, {
    method,
    headers: {
      Authorization: `Bearer ${runnerKey}`,
      "Content-Type": "application/json",
      Origin: WEB_URL,
    },
    body: JSON.stringify({ channel, seq, property }),
  })
  const raw = await response.text()
  expect(response.status, raw).toBe(200)
}

async function sendBotFollowMessage(
  runnerKey: string,
  channel: string,
  text: string,
  options: { follow?: "start" | "end" | "pause"; unfollowSeq?: number; seenUpToSeq?: number } = {},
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
      nonce: `following-bots:${crypto.randomUUID()}`,
    }),
  })
  const raw = await response.text()
  expect(response.status, raw).toBe(200)
  const data = JSON.parse(raw) as { state: string; message: { seq: string } }
  expect(data.state).toBe("sent")
  const seq = Number(data.message.seq.replace(/^#/, ""))
  if (options.follow === "start") {
    await mutateBotMark(runnerKey, "PUT", channel, seq, { type: "mark", value: true })
  } else if (options.follow === "pause") {
    await mutateBotMark(runnerKey, "PUT", channel, options.unfollowSeq ?? seq, { type: "mark", value: true, follow: false })
  } else if (options.follow === "end") {
    await mutateBotMark(runnerKey, "DELETE", channel, options.unfollowSeq ?? seq, { type: "mark", value: true })
  }
  return { seq }
}

test.describe("channel following bots live status card", () => {
  test("updates live on follow/unfollow, status transitions, overflow, narrow sidebar, forum threads, and DM with zero extra refetches", async ({
    caseActors,
    caseResources,
  }) => {
    test.setTimeout(180_000)

    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { seedChannel, seedForumThread, seedJoinServer, seedServer } = actors.seed
    const { headersFor, jsonRequest, pairMachine, createBot, joinBotToServer } = await prepareCase(actors, caseResources)

    const suffix = Date.now().toString(36)
    const serverId = await seedServer("alice", `follow-srv-${suffix}`)
    const channelName = `follow-ch-${suffix}`
    const channelId = await seedChannel("alice", serverId, channelName)
    const forumName = `follow-forum-${suffix}`
    const forumId = await seedChannel("alice", serverId, forumName, "forum")
    await seedJoinServer("alice", "bob", serverId)
    const forumThreadId = await seedForumThread("bob", forumId, "Release rollout thread", "Tracking rollout bots")

    // Alice owns 3 bots (Alpha, Beta, Gamma); Bob owns a 4th bot (Delta) so we can verify 4 running bots -> 3 avatars + "+1".
    const { credential, machineId } = await pairMachine()
    const machine = connectMachine(credential, caseResources, { machineId, headers: headersFor("alice") })
    await machine.opened

    const bobPair = await jsonRequest<{ tokenId: string }>("bob", "/api/community/machines/pair", { method: "POST" })
    const bobActRes = await fetch(`${WEB_URL}/api/community/daemon/activate`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bobPair.tokenId}`,
        "Content-Type": "application/json",
        Origin: WEB_URL,
      },
      body: JSON.stringify({
        hostname: `follow-bob-e2e-${Date.now()}`,
        platform: "darwin",
        arch: "arm64",
        runtimeReport: [{ id: "codex-cli", status: "healthy" }],
      }),
    })
    expect(bobActRes.status).toBe(200)
    const bobMachineInfo = (await bobActRes.json()) as { credential: string; machineId: string }
    caseResources.own(bobMachineInfo.machineId, async (id) => {
      await fetch(`${WEB_URL}/api/community/machines/${id}`, { method: "DELETE", headers: headersFor("bob") })
    })
    const bobMachine = connectMachine(bobMachineInfo.credential, caseResources, {
      machineId: bobMachineInfo.machineId,
      headers: headersFor("bob"),
    })
    await bobMachine.opened

    const bot1Name = `AlphaBot-${suffix}`
    const bot2Name = `BetaBot-${suffix}`
    const bot3Name = `GammaBot-${suffix}`
    const bot4Name = `DeltaBot-${suffix}`
    const bot1Id = await createBot(machineId, bot1Name)
    const bot2Id = await createBot(machineId, bot2Name)
    const bot3Id = await createBot(machineId, bot3Name)
    const bot4Data = await jsonRequest<{ bot: { id: string } }>("bob", "/api/community/bots", {
      method: "POST",
      body: JSON.stringify({ name: bot4Name, machineId: bobMachineInfo.machineId, runtime: "codex-cli" }),
    })
    const bot4Id = bot4Data.bot.id
    caseResources.own(bot4Id, async (id) => {
      await fetch(`${WEB_URL}/api/community/bots/${id}`, { method: "DELETE", headers: headersFor("bob") })
    })

    const runnerKey1 = await enrollBot(credential, bot1Id)
    const runnerKey2 = await enrollBot(credential, bot2Id)
    const runnerKey3 = await enrollBot(credential, bot3Id)
    const runnerKey4 = await enrollBot(bobMachineInfo.credential, bot4Id)
    await joinBotToServer(runnerKey1, bot1Id, serverId)
    await joinBotToServer(runnerKey2, bot2Id, serverId)
    await joinBotToServer(runnerKey3, bot3Id, serverId)
    const bot4InviteToken = await actors.seed.createInvite("bob", serverId)
    const bot4JoinRes = await fetch(`${WEB_URL}/api/community/invites/${bot4InviteToken}/join`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${runnerKey4}`,
        "Content-Type": "application/json",
        Origin: WEB_URL,
      },
      body: "{}",
    })
    expect(bot4JoinRes.status).toBeLessThan(300)

    // Set Bot 1, Bot 3 & Bot 4 running and Bot 2 idle via real machine WS.
    machine.socket.send(JSON.stringify({ type: "agent_activity", agentId: bot1Id, state: "running" }))
    machine.socket.send(JSON.stringify({ type: "agent_activity", agentId: bot2Id, state: "idle" }))
    machine.socket.send(JSON.stringify({ type: "agent_activity", agentId: bot3Id, state: "running" }))
    bobMachine.socket.send(JSON.stringify({ type: "agent_activity", agentId: bot4Id, state: "running" }))

    const { servers } = await jsonRequest<{
      servers: Array<{ id: string; name: string; discriminator: string }>
    }>("alice", "/api/community/servers")
    const server = servers.find((candidate) => candidate.id === serverId)
    expect(server).toBeTruthy()
    const channelRef = `/${server!.name}#${server!.discriminator}/${channelName}`
    const forumThreadRef = `/${server!.name}#${server!.discriminator}/${forumName}/#1`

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
    await expect(rowIndicator).not.toHaveAttribute("data-channel-tree-row")
    await expect(rowIndicator).toHaveCSS("border-radius", "0px")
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

    // Switch to Idle tab -> Bot 2 visible.
    await bob.page.getByTestId(tid.followingBotsFilterIdle).click()
    await expect(bob.page.getByTestId(tid.followingBotsRow(bot2Id))).toContainText(bot2Name)
    await expect(bob.page.getByTestId(tid.followingBotsRow(bot2Id))).toHaveAttribute("data-running", "false")

    // 4. Bot 1 transitions Running -> Idle live via WS status.update -> all bots idle!
    // Header working indicator switches to static idle, Idle tab holds 2 bots with Idle badges, sidebar row hides.
    machine.socket.send(JSON.stringify({ type: "agent_activity", agentId: bot1Id, state: "idle" }))
    await expect(bob.page.getByTestId(tid.followingBotsFilterRunning)).toContainText("Running 0", { timeout: 15_000 })
    await expect(bob.page.getByTestId(tid.followingBotsFilterIdle)).toContainText("Idle 2", { timeout: 15_000 })
    await expect(toggle.locator('[data-slot="following-bots-working"]')).toHaveAttribute("data-active", "false")
    await expect(bob.page.getByTestId(tid.followingBotsRow(bot1Id))).toHaveAttribute("data-running", "false")
    await expect(bob.page.getByTestId(tid.channelRowFollowingBots(channelId))).toHaveCount(0, { timeout: 15_000 })

    if (saveDir) {
      await bob.page.waitForTimeout(250)
      await bob.page.screenshot({ path: path.join(saveDir, "4-channel-idle-state.png") })
    }

    // 4b. Multi-avatar + overflow showcase: Bot 1 & Bot 2 switch to Running and Bot 3 & Bot 4 follow (Running) -> 3 overlapping avatars + "+1" + working bars!
    machine.socket.send(JSON.stringify({ type: "agent_activity", agentId: bot1Id, state: "running" }))
    machine.socket.send(JSON.stringify({ type: "agent_activity", agentId: bot2Id, state: "running" }))
    const msg3Multi = await sendBotFollowMessage(runnerKey3, channelRef, "Third bot active", {
      follow: "start",
      seenUpToSeq: msg2.seq,
    })
    const msg4Multi = await sendBotFollowMessage(runnerKey4, channelRef, "Fourth bot active", {
      follow: "start",
      seenUpToSeq: msg3Multi.seq,
    })
    await expect(toggle).toContainText("4", { timeout: 15_000 })
    await expect(toggle.locator('[data-slot="following-bots-working"]')).toHaveAttribute("data-active", "true")
    await expect(rowIndicator.locator('[data-slot="following-bots-avatars"] > *')).toHaveCount(3, { timeout: 15_000 })
    await expect(rowIndicator.locator('[data-slot="following-bots-overflow"]')).toHaveText("+1")
    await expect(rowIndicator.locator('[data-slot="following-bots-working"]')).toBeVisible()
    await expect(tray.locator('[data-slot="badge"]').first()).toContainText("Running")
    expect(liveFollowingGets).toBe(0)

    // 4c. Forum sidebar thread row: Bot 1 & Bot 3 follow the forum thread -> appears live on the sidebar forum thread row!
    await sendBotFollowMessage(runnerKey1, forumThreadRef, "Monitoring rollout thread", {
      follow: "start",
      seenUpToSeq: 1,
    })
    await sendBotFollowMessage(runnerKey3, forumThreadRef, "Reviewing rollout thread", {
      follow: "start",
      seenUpToSeq: 2,
    })
    const forumThreadRowIndicator = bob.page.getByTestId(tid.channelRowFollowingBots(forumThreadId))
    await expect(forumThreadRowIndicator).toBeVisible({ timeout: 15_000 })
    await expect(forumThreadRowIndicator.locator('[data-slot="following-bots-avatars"] > *')).toHaveCount(2)

    if (saveDir) {
      await bob.page.waitForTimeout(250)
      await bob.page.screenshot({ path: path.join(saveDir, "1-channel-4bots-and-forum-thread.png") })
    }

    // 4d. Narrow sidebar container query: drag sidebar handle narrow (<= 210px) -> avatars & "+1" hide, only working bar remains!
    const handle = bob.page.locator('[data-slot="resizable-handle"]').first()
    const handleBox = await handle.boundingBox()
    expect(handleBox).toBeTruthy()
    const y = handleBox!.y + handleBox!.height / 2
    await bob.page.mouse.move(handleBox!.x + handleBox!.width / 2, y)
    await bob.page.mouse.down()
    await bob.page.mouse.move(handleBox!.x - 120, y, { steps: 10 })
    await bob.page.mouse.up()
    await expect(rowIndicator.locator('[data-slot="following-bots-avatars-group"]')).toBeHidden({ timeout: 5_000 })
    await expect(rowIndicator.locator('[data-slot="following-bots-working"]')).toBeVisible()
    await expect(forumThreadRowIndicator.locator('[data-slot="following-bots-avatars-group"]')).toBeHidden({ timeout: 5_000 })
    await expect(forumThreadRowIndicator.locator('[data-slot="following-bots-working"]')).toBeVisible()

    if (saveDir) {
      await bob.page.waitForTimeout(250)
      await bob.page.screenshot({ path: path.join(saveDir, "2-narrow-sidebar.png") })
    }

    // 5. All bots unfollow channel (Bot 4 via mark follow:false, Bots 3/2/1 via mark remove) -> count drops 4 -> 3 -> 2 -> 1 -> 0 with zero extra GET, toggle & tray disappear cleanly.
    const msg4Unfollow = await sendBotFollowMessage(runnerKey4, channelRef, "Bot 4 paused", {
      follow: "pause",
      unfollowSeq: msg4Multi.seq,
      seenUpToSeq: msg4Multi.seq,
    })
    await expect(toggle).toContainText("3", { timeout: 15_000 })
    const msg5Unfollow = await sendBotFollowMessage(runnerKey3, channelRef, "Bot 3 done", {
      follow: "end",
      unfollowSeq: msg3Multi.seq,
      seenUpToSeq: msg4Unfollow.seq,
    })
    await expect(toggle).toContainText("2", { timeout: 15_000 })
    const msg6Unfollow = await sendBotFollowMessage(runnerKey2, channelRef, "Done watching", {
      follow: "end",
      unfollowSeq: msg2.seq,
      seenUpToSeq: msg5Unfollow.seq,
    })
    await expect(toggle).toContainText("1", { timeout: 15_000 })
    await sendBotFollowMessage(runnerKey1, channelRef, "All done", {
      follow: "end",
      unfollowSeq: msg1.seq,
      seenUpToSeq: msg6Unfollow.seq,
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
    await expect(dmToggle).not.toContainText("1")
    const dmRowIndicator = alice.page.getByTestId(tid.channelRowFollowingBots(dmId))
    await expect(dmRowIndicator).toBeVisible({ timeout: 15_000 })
    await expect(dmRowIndicator.locator('[data-slot="following-bots-avatars"]')).toHaveCount(0)
    await expect(dmRowIndicator.locator('[data-slot="following-bots-working"]')).toBeVisible()
    await dmToggle.click()
    const dmTray = alice.page.getByTestId(tid.followingBotsTray)
    await expect(dmTray.locator('[data-slot="badge"]')).toContainText("Running")
    await expect(alice.page.getByTestId(tid.followingBotsRow(bot1Id))).toContainText(bot1Name)

    if (saveDir) {
      await alice.page.waitForTimeout(250)
      await alice.page.screenshot({ path: path.join(saveDir, "5-dm-1on1-running.png") })
    }

    // 7. Real machine disconnect (bot goes offline) clears running state across both DM and server sidebar rows live.
    await machine.close()
    await expect(alice.page.getByTestId(tid.channelRowFollowingBots(dmId))).toHaveCount(0, { timeout: 15_000 })
    await expect(dmToggle.locator('[data-slot="following-bots-working"]')).toHaveAttribute("data-active", "false", { timeout: 15_000 })
    await expect(bob.page.getByTestId(tid.channelRowFollowingBots(forumThreadId))).toHaveCount(0, { timeout: 15_000 })
  })
})
