import type { Locator, Page, Response } from "@playwright/test"
import { expect, test } from "./_fixtures/case-fixture"
import { gotoAfterUserWsAuth } from "./_fixtures/actions"
import { tid } from "./_fixtures/testids"
import { WEB_URL } from "./_setup/paths"
import { connectMachine } from "./_fixtures/community-machine"
import { enrollBot, prepareCase } from "./_fixtures/bot-profile-audit"

type CloneSnapshot = {
  handle: string
  purpose: string
  status: "working" | "idle"
  createdAt: string
  workingSince: string | null
}

async function resolveServer(
  jsonRequest: Awaited<ReturnType<typeof prepareCase>>["jsonRequest"],
  serverId: string,
): Promise<{ id: string; name: string; discriminator: string }> {
  const { servers } = await jsonRequest<{
    servers: Array<{ id: string; name: string; discriminator: string }>
  }>("alice", "/api/community/servers")
  const server = servers.find((candidate) => candidate.id === serverId)
  expect(server).toBeTruthy()
  return server!
}

async function openWithFollowing(page: Page, url: string, pathFragment: string): Promise<Response> {
  const hydrated = page.waitForResponse(
    (res) => res.request().method() === "GET" && res.url().includes(pathFragment) && res.status() === 200,
    { timeout: 20_000 },
  )
  await gotoAfterUserWsAuth(page, url)
  return hydrated
}

async function openBotDm(
  page: Page,
  jsonRequest: Awaited<ReturnType<typeof prepareCase>>["jsonRequest"],
  botId: string,
): Promise<{ dmId: string; dmRef: string }> {
  const { conversation } = await jsonRequest<{ conversation: { id: string } }>(
    "alice",
    "/api/community/channels",
    { method: "POST", body: JSON.stringify({ type: "dm", userId: botId }) },
  )
  const { name, discriminator } = await jsonRequest<{ name: string; discriminator: string }>(
    "alice",
    "/api/community/users/me/profile",
  )
  await openWithFollowing(page, `/c/me/${conversation.id}`, "/api/community/users/me/dms/following-bots")
  await expect(page.getByTestId(tid.dmHeader)).toBeVisible({ timeout: 15_000 })
  return { dmId: conversation.id, dmRef: `/.dm/${name}#${discriminator}` }
}

async function assertCloneOnlyCycle(
  page: Page,
  socket: ReturnType<typeof connectMachine>["socket"],
  botId: string,
  botName: string,
  indicator: Locator,
  workingClone: CloneSnapshot,
  stopClones: CloneSnapshot[],
  checkAriaLabel = false,
): Promise<void> {
  const push = (clones: CloneSnapshot[]) =>
    socket.send(JSON.stringify({ type: "agent_activity", agentId: botId, state: "idle", mainState: "idle", clones }))
  const typing = page.getByTestId(tid.typingIndicator)
  await expect(indicator).toHaveCount(0)
  await expect(typing).toHaveCount(0)

  push([workingClone])
  await expect(indicator).toBeVisible({ timeout: 15_000 })
  if (checkAriaLabel) await expect(indicator).toHaveAttribute("aria-label", `${botName} is running`)
  await expect(indicator.locator('[data-slot="following-bots-working"]')).toBeVisible()
  await expect(typing).toBeVisible({ timeout: 15_000 })
  await expect(typing).toContainText(botName)
  await expect(typing).toContainText("is typing")

  // Derived sidebar following and bottom typing clear immediately on bot_runtime.update when clone stops.
  push(stopClones)
  await expect(indicator).toHaveCount(0, { timeout: 10_000 })
  await expect(typing).toHaveCount(0, { timeout: 10_000 })
}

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

    const server = await resolveServer(jsonRequest, serverId)
    const channelRef = `/${server.name}#${server.discriminator}/${channelName}`
    const forumThreadRef = `/${server.name}#${server.discriminator}/${forumName}/#1`

    // Owner Alice opens the channel and waits for initial server /following-bots hydration.
    const alice = await asUser("alice")
    const initialServerRes = await openWithFollowing(
      alice.page,
      `/c/channels/${serverId}/${channelId}`,
      `/api/community/servers/${serverId}/following-bots`,
    )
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
    const { dmId, dmRef } = await openBotDm(alice.page, jsonRequest, bot1Id)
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
      machine.socket.send(JSON.stringify({
        type: "agent_activity", agentId: botId, state: "idle", mainState: "idle", clones: [],
      }))

      const server = await resolveServer(jsonRequest, serverId)
      const alice = await actors.asUser("alice")
      await openWithFollowing(
        alice.page,
        `/c/channels/${serverId}/${channelId}`,
        `/api/community/servers/${serverId}/following-bots`,
      )
      await sendBotFollowMessage(
        runnerKey, `/${server.name}#${server.discriminator}/${channelName}`, "Standing by", { follow: "start" },
      )

      const nowIso = new Date().toISOString()
      const workingClone: CloneSnapshot = {
        handle: `@${botName}#0001#9001`,
        purpose: "Verify clone-only aggregate running state",
        status: "working",
        createdAt: nowIso,
        workingSince: nowIso,
      }

      // 1. Server channel: main stays idle while clone works, then clone transitions to idle.
      await assertCloneOnlyCycle(
        alice.page, machine.socket, botId, botName,
        alice.page.getByTestId(tid.channelRowFollowingBots(channelId)),
        workingClone, [{ ...workingClone, status: "idle", workingSince: null }], true,
      )

      // 2. 1:1 DM: main stays idle while clone works, then clears via clones: [].
      const { dmId, dmRef } = await openBotDm(alice.page, jsonRequest, botId)
      await sendBotFollowMessage(runnerKey, dmRef, "Standing by in DM", { follow: "start" })
      await assertCloneOnlyCycle(
        alice.page, machine.socket, botId, botName,
        alice.page.getByTestId(tid.channelRowFollowingBots(dmId)),
        workingClone, [],
      )
    },
  )
})
