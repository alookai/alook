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

test.describe("channel following bots sidebar indicator", () => {
  test("shows only the owner's own running bots in server, forum thread, narrow sidebar, and DM with zero extra refetches", async ({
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
    const forumThreadId = await seedForumThread("alice", forumId, "Release rollout thread", "Tracking rollout bots")

    // Alice owns 3 bots (within free-tier quota) to verify multi-avatar sidebar rendering,
    // while non-owner Bob sees zero other users' following bots.
    const { credential, machineId } = await pairMachine()
    const machine = connectMachine(credential, caseResources, { machineId, headers: headersFor("alice") })
    await machine.opened

    const bot1Name = `AlphaBot-${suffix}`
    const bot2Name = `BetaBot-${suffix}`
    const bot3Name = `GammaBot-${suffix}`
    const bot1Id = await createBot(machineId, bot1Name)
    const bot2Id = await createBot(machineId, bot2Name)
    const bot3Id = await createBot(machineId, bot3Name)

    const runnerKey1 = await enrollBot(credential, bot1Id)
    const runnerKey2 = await enrollBot(credential, bot2Id)
    const runnerKey3 = await enrollBot(credential, bot3Id)
    await joinBotToServer(runnerKey1, bot1Id, serverId)
    await joinBotToServer(runnerKey2, bot2Id, serverId)
    await joinBotToServer(runnerKey3, bot3Id, serverId)

    // Set Bot 1 & Bot 3 running and Bot 2 idle via real machine WS.
    machine.socket.send(JSON.stringify({ type: "agent_activity", agentId: bot1Id, state: "running" }))
    machine.socket.send(JSON.stringify({ type: "agent_activity", agentId: bot2Id, state: "idle" }))
    machine.socket.send(JSON.stringify({ type: "agent_activity", agentId: bot3Id, state: "running" }))

    const { servers } = await jsonRequest<{
      servers: Array<{ id: string; name: string; discriminator: string }>
    }>("alice", "/api/community/servers")
    const server = servers.find((candidate) => candidate.id === serverId)
    expect(server).toBeTruthy()
    const channelRef = `/${server!.name}#${server!.discriminator}/${channelName}`
    const forumThreadRef = `/${server!.name}#${server!.discriminator}/${forumName}/#1`

    // Owner Alice opens the channel and waits for initial server /following-bots hydration.
    const alice = await asUser("alice")
    const initialServerFollowingHydrated = alice.page.waitForResponse(
      (res) =>
        res.request().method() === "GET"
        && res.url().includes(`/api/community/servers/${serverId}/following-bots`)
        && res.status() === 200,
      { timeout: 20_000 },
    )
    await gotoAfterUserWsAuth(alice.page, `/c/channels/${serverId}/${channelId}`)
    const initialServerRes = await initialServerFollowingHydrated
    expect(((await initialServerRes.json()) as { channels: Record<string, unknown> }).channels).toEqual({})

    // 1. 0 following bots => sidebar channel row indicator must NOT render.
    await expect(alice.page.getByTestId(tid.channelRowFollowingBots(channelId))).toHaveCount(0)

    // Track GET /following-bots after initial load to prove zero thundering-herd refetch.
    let liveFollowingGets = 0
    alice.page.on("request", (req) => {
      if (req.method() === "GET" && req.url().includes("/following-bots")) {
        liveFollowingGets += 1
      }
    })

    // 2. Bot 1 follows the channel -> sidebar channel row running indicator appears live for owner with zero extra GET.
    const msg1 = await sendBotFollowMessage(runnerKey1, channelRef, "Following now", { follow: "start" })
    const rowIndicator = alice.page.getByTestId(tid.channelRowFollowingBots(channelId))
    await expect(rowIndicator).toBeVisible({ timeout: 15_000 })
    await expect(rowIndicator).toHaveAttribute("aria-label", `${bot1Name} is running`)
    await expect(rowIndicator).not.toHaveAttribute("data-channel-tree-row")
    await expect(rowIndicator).toHaveCSS("border-radius", "0px")
    expect(liveFollowingGets).toBe(0)

    // Non-owner Bob sees ZERO other users' following bots on the sidebar.
    const bob = await asUser("bob")
    await gotoAfterUserWsAuth(bob.page, `/c/channels/${serverId}/${channelId}`)
    await expect(bob.page.getByTestId(tid.channelRowFollowingBots(channelId))).toHaveCount(0)

    // 3. Bot 2 (Idle) follows -> Bot 1 transitions Running -> Idle -> sidebar row hides.
    const msg2 = await sendBotFollowMessage(runnerKey2, channelRef, "Watching quietly", {
      follow: "start",
      seenUpToSeq: msg1.seq,
    })
    machine.socket.send(JSON.stringify({ type: "agent_activity", agentId: bot1Id, state: "idle" }))
    await expect(alice.page.getByTestId(tid.channelRowFollowingBots(channelId))).toHaveCount(0, { timeout: 15_000 })

    // 4. Multi-avatar showcase: Bot 1..3 all running -> 3 overlapping avatars + working bars.
    machine.socket.send(JSON.stringify({ type: "agent_activity", agentId: bot1Id, state: "running" }))
    machine.socket.send(JSON.stringify({ type: "agent_activity", agentId: bot2Id, state: "running" }))
    const msg3Multi = await sendBotFollowMessage(runnerKey3, channelRef, "Third bot active", {
      follow: "start",
      seenUpToSeq: msg2.seq,
    })
    await expect(rowIndicator.locator('[data-slot="following-bots-avatars"] > *')).toHaveCount(3, { timeout: 15_000 })
    await expect(rowIndicator.locator('[data-slot="following-bots-working"]')).toBeVisible()
    expect(liveFollowingGets).toBe(0)

    // 4b. Forum sidebar thread row: Bot 1 & Bot 3 follow the forum thread -> appears live on the sidebar forum thread row!
    await sendBotFollowMessage(runnerKey1, forumThreadRef, "Monitoring rollout thread", {
      follow: "start",
      seenUpToSeq: 1,
    })
    await sendBotFollowMessage(runnerKey3, forumThreadRef, "Reviewing rollout thread", {
      follow: "start",
      seenUpToSeq: 2,
    })
    const forumThreadRowIndicator = alice.page.getByTestId(tid.channelRowFollowingBots(forumThreadId))
    await expect(forumThreadRowIndicator).toBeVisible({ timeout: 15_000 })
    await expect(forumThreadRowIndicator.locator('[data-slot="following-bots-avatars"] > *')).toHaveCount(2)

    // 4c. Narrow sidebar container query: drag sidebar handle narrow (<= 210px) -> avatars & "+1" hide, only working bar remains!
    const handle = alice.page.locator('[data-slot="resizable-handle"]').first()
    const handleBox = await handle.boundingBox()
    expect(handleBox).toBeTruthy()
    const y = handleBox!.y + handleBox!.height / 2
    await alice.page.mouse.move(handleBox!.x + handleBox!.width / 2, y)
    await alice.page.mouse.down()
    await alice.page.mouse.move(handleBox!.x - 120, y, { steps: 10 })
    await alice.page.mouse.up()
    await expect(rowIndicator.locator('[data-slot="following-bots-avatars-group"]')).toBeHidden({ timeout: 5_000 })
    await expect(rowIndicator.locator('[data-slot="following-bots-working"]')).toBeVisible()
    await expect(forumThreadRowIndicator.locator('[data-slot="following-bots-avatars-group"]')).toBeHidden({ timeout: 5_000 })
    await expect(forumThreadRowIndicator.locator('[data-slot="following-bots-working"]')).toBeVisible()

    // 5. All bots unfollow channel -> indicator disappears with zero extra GET.
    const msg5Unfollow = await sendBotFollowMessage(runnerKey3, channelRef, "Bot 3 done", {
      follow: "end",
      unfollowSeq: msg3Multi.seq,
      seenUpToSeq: msg3Multi.seq,
    })
    const msg6Unfollow = await sendBotFollowMessage(runnerKey2, channelRef, "Done watching", {
      follow: "end",
      unfollowSeq: msg2.seq,
      seenUpToSeq: msg5Unfollow.seq,
    })
    await sendBotFollowMessage(runnerKey1, channelRef, "All done", {
      follow: "end",
      unfollowSeq: msg1.seq,
      seenUpToSeq: msg6Unfollow.seq,
    })
    await expect(alice.page.getByTestId(tid.channelRowFollowingBots(channelId))).toHaveCount(0, { timeout: 15_000 })
    expect(liveFollowingGets).toBe(0)

    // 6. Verify unified 1:1 DM sidebar indicator (Alice ↔ Bot 1).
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
    const dmSidebarFollowingHydrated = alice.page.waitForResponse(
      (res) =>
        res.request().method() === "GET"
        && res.url().includes("/api/community/users/me/dms/following-bots")
        && res.status() === 200,
      { timeout: 20_000 },
    )
    await gotoAfterUserWsAuth(alice.page, `/c/me/${dmId}`)
    await dmSidebarFollowingHydrated
    await expect(alice.page.getByTestId(tid.dmHeader)).toBeVisible({ timeout: 15_000 })

    await sendBotFollowMessage(runnerKey1, dmRef, "Following this DM", { follow: "start" })
    const dmRowIndicator = alice.page.getByTestId(tid.channelRowFollowingBots(dmId))
    await expect(dmRowIndicator).toBeVisible({ timeout: 15_000 })
    await expect(dmRowIndicator.locator('[data-slot="following-bots-avatars"]')).toHaveCount(0)
    await expect(dmRowIndicator.locator('[data-slot="following-bots-working"]')).toBeVisible()

    // 7. Real machine disconnect (bot goes offline) clears running state across DM sidebar row live.
    await machine.close()
    await expect(alice.page.getByTestId(tid.channelRowFollowingBots(dmId))).toHaveCount(0, { timeout: 15_000 })
  })

  test(
    "lights up channel and DM sidebar following and bottom typing for clone-only work and clears on stop",
    async ({ caseActors, caseResources }) => {
      test.setTimeout(120_000)

      const actors = await caseActors(["alice"])
      const { asUser } = actors
      const { seedChannel, seedServer } = actors.seed
      const { headersFor, jsonRequest, pairMachine, createBot, joinBotToServer } = await prepareCase(
        actors,
        caseResources,
      )

      const suffix = Date.now().toString(36)
      const serverId = await seedServer("alice", `clone-ssot-srv-${suffix}`)
      const channelName = `clone-ssot-ch-${suffix}`
      const channelId = await seedChannel("alice", serverId, channelName)

      const { credential, machineId } = await pairMachine()
      const machine = connectMachine(credential, caseResources, { machineId, headers: headersFor("alice") })
      await machine.opened

      const botName = `CloneBot-${suffix}`
      const botId = await createBot(machineId, botName)
      const runnerKey = await enrollBot(credential, botId)
      await joinBotToServer(runnerKey, botId, serverId)

      // Keep main session explicitly idle from the start.
      machine.socket.send(JSON.stringify({
        type: "agent_activity",
        agentId: botId,
        state: "idle",
        mainState: "idle",
        clones: [],
      }))

      const { servers } = await jsonRequest<{
        servers: Array<{ id: string; name: string; discriminator: string }>
      }>("alice", "/api/community/servers")
      const server = servers.find((candidate) => candidate.id === serverId)
      expect(server).toBeTruthy()
      const channelRef = `/${server!.name}#${server!.discriminator}/${channelName}`

      const alice = await asUser("alice")
      const initialServerFollowingHydrated = alice.page.waitForResponse(
        (res) =>
          res.request().method() === "GET"
          && res.url().includes(`/api/community/servers/${serverId}/following-bots`)
          && res.status() === 200,
        { timeout: 20_000 },
      )
      await gotoAfterUserWsAuth(alice.page, `/c/channels/${serverId}/${channelId}`)
      await initialServerFollowingHydrated

      await sendBotFollowMessage(runnerKey, channelRef, "Standing by", { follow: "start" })
      const channelIndicator = alice.page.getByTestId(tid.channelRowFollowingBots(channelId))
      const typingIndicator = alice.page.getByTestId(tid.typingIndicator)
      await expect(channelIndicator).toHaveCount(0)
      await expect(typingIndicator).toHaveCount(0)

      // 1. Main stays idle while a parallel clone starts working -> sidebar and bottom typing light up.
      const nowIso = new Date().toISOString()
      const workingClone = {
        handle: `@${botName}#0001#9001`,
        purpose: "Verify clone-only aggregate running state",
        status: "working" as const,
        createdAt: nowIso,
        workingSince: nowIso,
      }
      machine.socket.send(JSON.stringify({
        type: "agent_activity",
        agentId: botId,
        state: "idle",
        mainState: "idle",
        clones: [workingClone],
      }))

      await expect(channelIndicator).toBeVisible({ timeout: 15_000 })
      await expect(channelIndicator).toHaveAttribute("aria-label", `${botName} is running`)
      await expect(channelIndicator.locator('[data-slot="following-bots-working"]')).toBeVisible()
      await expect(typingIndicator).toBeVisible({ timeout: 15_000 })
      await expect(typingIndicator).toContainText(botName)
      await expect(typingIndicator).toContainText("is typing")

      // 2. Clone transitions to idle -> both indicators clear immediately (no 30s TTL wait).
      const channelStopStartedAt = Date.now()
      machine.socket.send(JSON.stringify({
        type: "agent_activity",
        agentId: botId,
        state: "idle",
        mainState: "idle",
        clones: [{ ...workingClone, status: "idle", workingSince: null }],
      }))
      await expect(channelIndicator).toHaveCount(0, { timeout: 10_000 })
      await expect(typingIndicator).toHaveCount(0, { timeout: 10_000 })
      expect(Date.now() - channelStopStartedAt).toBeLessThan(15_000)

      // 3. Same clone-only aggregate behavior in 1:1 DM, clearing immediately when clones: [] arrives.
      const createdDm = await jsonRequest<{ conversation: { id: string } }>(
        "alice",
        "/api/community/channels",
        {
          method: "POST",
          body: JSON.stringify({ type: "dm", userId: botId }),
        },
      )
      const dmId = createdDm.conversation.id
      const aliceProfile = await jsonRequest<{ name: string; discriminator: string }>(
        "alice",
        "/api/community/users/me/profile",
      )
      const dmRef = `/.dm/${aliceProfile.name}#${aliceProfile.discriminator}`
      const dmSidebarFollowingHydrated = alice.page.waitForResponse(
        (res) =>
          res.request().method() === "GET"
          && res.url().includes("/api/community/users/me/dms/following-bots")
          && res.status() === 200,
        { timeout: 20_000 },
      )
      await gotoAfterUserWsAuth(alice.page, `/c/me/${dmId}`)
      await dmSidebarFollowingHydrated
      await expect(alice.page.getByTestId(tid.dmHeader)).toBeVisible({ timeout: 15_000 })

      await sendBotFollowMessage(runnerKey, dmRef, "Standing by in DM", { follow: "start" })
      const dmIndicator = alice.page.getByTestId(tid.channelRowFollowingBots(dmId))
      await expect(dmIndicator).toHaveCount(0)
      await expect(typingIndicator).toHaveCount(0)

      machine.socket.send(JSON.stringify({
        type: "agent_activity",
        agentId: botId,
        state: "idle",
        mainState: "idle",
        clones: [workingClone],
      }))
      await expect(dmIndicator).toBeVisible({ timeout: 15_000 })
      await expect(dmIndicator.locator('[data-slot="following-bots-working"]')).toBeVisible()
      await expect(typingIndicator).toBeVisible({ timeout: 15_000 })
      await expect(typingIndicator).toContainText(botName)
      await expect(typingIndicator).toContainText("is typing")

      const dmStopStartedAt = Date.now()
      machine.socket.send(JSON.stringify({
        type: "agent_activity",
        agentId: botId,
        state: "idle",
        mainState: "idle",
        clones: [],
      }))
      await expect(dmIndicator).toHaveCount(0, { timeout: 10_000 })
      await expect(typingIndicator).toHaveCount(0, { timeout: 10_000 })
      expect(Date.now() - dmStopStartedAt).toBeLessThan(15_000)
    },
  )
})
