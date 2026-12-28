import { communityFixtureFetch } from "./_fixtures/business-contract"
import { expect, test } from "./_fixtures/case-fixture"
import { expectMinTouchTarget, gotoAfterUserWsAuth, waitForElementMotion } from "./_fixtures/actions"
import { tid } from "./_fixtures/testids"
import { WEB_URL } from "./_setup/paths"
import { connectMachine } from "./_fixtures/community-machine"
import { type ActivityAnchorPage, activityAnchorSnapshot, attachPageScreenshot, enrollBot, expectActivityHeader, expectActivityPosition, gateOlderActivityPages, openBotProfile, prepareCase, seedActivityHistory, sendBotMessage, setBotMark, settleActivityPosition, settleSheet } from "./_fixtures/bot-profile-audit"

test("owner-only bot mark sticker, Stop lifecycle, owner swap, and URL-owned audit modal", async ({ caseActors, caseResources }, testInfo) => {
  test.setTimeout(180_000)

  const actors = await caseActors(["alice", "bob"])
  const { asUser } = actors
  const { seedChannel, seedJoinServer, seedServer } = actors.seed
  const { headersFor, jsonRequest, pairMachine, createBot, joinBotToServer } = await prepareCase(actors, caseResources)

  const suffix = Date.now().toString(36)
  const serverId = await seedServer("alice", `profile-preview-server-with-a-long-name-${suffix}`)
  const channelName = `bots-with-a-long-channel-name-${suffix}`
  const channelId = await seedChannel("alice", serverId, channelName)
  const staleServerId = await seedServer("alice", `stale-mark-server-${suffix}`)
  const staleChannelName = `former-private-work-${suffix}`
  const staleChannelId = await seedChannel("alice", staleServerId, staleChannelName)
  await seedJoinServer("alice", "bob", serverId)

  const { credential, machineId } = await pairMachine()
  const machine = connectMachine(credential, caseResources, { machineId, headers: headersFor("alice") })
  await machine.opened
  const botName = `Preview bot ${suffix} long-name`
  const botId = await createBot(machineId, botName)
  const runnerKey = await enrollBot(credential, botId)
  await joinBotToServer(runnerKey, botId, serverId)
  await joinBotToServer(runnerKey, botId, staleServerId)

  const { servers } = await jsonRequest<{
    servers: Array<{ id: string; name: string; discriminator: string }>
  }>("alice", "/api/community/servers")
  const server = servers.find((candidate) => candidate.id === serverId)
  const staleServer = servers.find((candidate) => candidate.id === staleServerId)
  expect(server).toBeTruthy()
  expect(staleServer).toBeTruthy()
  const channelRef = `/${server!.name}#${server!.discriminator}/${channelName}`
  let latestSeq = 0
  for (const index of [1, 2, 3]) {
    const created = await jsonRequest<{ message: { seq: number } }>(
      "alice",
      `/api/community/channels/${channelId}/messages`,
      {
        method: "POST",
        body: JSON.stringify({ content: `Marked task ${index} ${suffix}` }),
      },
    )
    latestSeq = created.message.seq
    await setBotMark(runnerKey, channelRef, latestSeq)
  }
  const longBotMessage = await sendBotMessage(
    runnerKey,
    channelRef,
    `**Long marked task ${suffix}** ${"with enough detail to require a second line ".repeat(5)}`,
    latestSeq,
  )
  await setBotMark(runnerKey, channelRef, longBotMessage.seq, `Progress note ${suffix}`)

  const staleMessage = await jsonRequest<{ message: { seq: number } }>(
    "alice",
    `/api/community/channels/${staleChannelId}/messages`,
    {
      method: "POST",
      body: JSON.stringify({ content: `Persisted stale mark ${suffix}` }),
    },
  )
  const staleChannelRef = `/${staleServer!.name}#${staleServer!.discriminator}/${staleChannelName}`
  await setBotMark(runnerKey, staleChannelRef, staleMessage.message.seq)
  const staleMembers = await jsonRequest<{
    members: Array<{ id: string; userId: string }>
  }>("alice", `/api/community/servers/${staleServerId}/members`)
  const staleBotMember = staleMembers.members.find((member) => member.userId === botId)
  expect(staleBotMember).toBeTruthy()
  const removeStaleBot = await communityFixtureFetch(
    `${WEB_URL}/api/community/servers/${staleServerId}/members/${staleBotMember!.id}`,
    { method: "DELETE", headers: headersFor("alice") },
  )
  expect(removeStaleBot.status).toBe(204)

  let caseJourneyFailure2: unknown
let caseJourneyFailure2Present = false
  try {
    machine.socket.send(JSON.stringify({ type: "agent_activity", agentId: botId, state: "idle" }))
    for (let index = 0; index < 11; index += 1) {
      machine.socket.send(JSON.stringify({
        type: "bot_audit_event",
        eventId: `bae_${suffix}_${String(index).padStart(2, "0")}`,
        agentId: botId,
        sessionId: `session-${suffix}`,
        launchId: `launch-${suffix}`,
        event: { kind: "text", payload: { text: `Open activity log ${index}`, truncated: false, chars: `Open activity log ${index}`.length } },
      }))
    }

    await expect.poll(async () => {
      const response = await communityFixtureFetch(
        `${WEB_URL}/api/community/bots/${botId}/audit-log?limit=10`,
        { headers: headersFor("alice") },
      )
      if (!response.ok) return 0
      return ((await response.json()) as { events: unknown[] }).events.length
    }).toBe(10)

    const authoritativeMarks = await jsonRequest<{
      marked: Array<{
        id: string
        server: string
        channel: string
        note: string | null
        m: { authorName: string; content: string; createdAt: string }
      }>
    }>("alice", `/api/community/bots/${botId}/marks`)
    expect(authoritativeMarks.marked).toHaveLength(4)
    expect(authoritativeMarks.marked.some((mark) => mark.m.authorName === botName)).toBe(true)
    expect(authoritativeMarks.marked).toContainEqual(expect.objectContaining({
      note: `Progress note ${suffix}`,
    }))
    expect(authoritativeMarks.marked).not.toContainEqual(expect.objectContaining({
      server: staleServer!.name,
    }))
    expect(authoritativeMarks.marked).not.toContainEqual(expect.objectContaining({
      channel: staleChannelName,
    }))
    expect(authoritativeMarks.marked).not.toContainEqual(expect.objectContaining({
      m: expect.objectContaining({ content: `Persisted stale mark ${suffix}` }),
    }))

    const route = `/c/channels/${serverId}/${channelId}`
    const alice = await asUser("alice")
    const ownerMarkRequests: string[] = []
    alice.page.on("request", (request) => {
      if (new URL(request.url()).pathname === `/api/community/bots/${botId}/marks`) {
        ownerMarkRequests.push(request.url())
      }
    })
    await gotoAfterUserWsAuth(alice.page, route)
    await openBotProfile(alice.page, botName)

    const sticker = alice.page.getByTestId(tid.botMarkSticker)
    await expect(sticker).toBeVisible()
    await expect(sticker).toHaveAttribute("aria-label", "Bot activity")
    await expect(sticker.getByRole("tab")).toHaveCount(2)
    await expect(sticker.getByTestId(tid.botMarkStickerTabTasks)).toHaveAttribute("aria-selected", "true")
    const expectEmptyTasksToFit = async (description: string) => {
      await expect(alice.page.getByTestId(tid.botAuditPreviewDock)).toHaveAttribute("data-measurement-ready", "true")
      const viewport = sticker.locator('[data-slot="scroll-area-viewport"][aria-label="Parallel tasks"]:visible')
      await expect(viewport.getByText("No parallel tasks", { exact: true })).toBeVisible()
      await expect(viewport.getByText(description, { exact: true })).toBeVisible()
      await viewport.evaluate(async () => { await document.fonts.ready })
      await waitForElementMotion(viewport)
      const { clientHeight, scrollHeight } = await viewport.evaluate((el) => ({
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
      }))
      expect(clientHeight).toBeGreaterThan(0)
      expect(scrollHeight).toBeLessThanOrEqual(clientHeight + 1)
    }
    await expectEmptyTasksToFit("Appears here when this bot splits work into extra chats at the same time.")
    await sticker.getByTestId(tid.botMarkStickerTabMarks).click()
    await expect(alice.page.locator(`[data-testid^="${tid.botMarkStickerRow("")}"]`))
      .toHaveCount(4)
    await expect(async () => {
      const [profileBox, stickerBox] = await Promise.all([
        alice.page.getByTestId(tid.profileCard).boundingBox(),
        sticker.boundingBox(),
      ])
      expect(profileBox).not.toBeNull()
      expect(stickerBox).not.toBeNull()
      expect(Math.abs(stickerBox!.width - profileBox!.width)).toBeLessThanOrEqual(1)
      expect(Math.abs(stickerBox!.height - profileBox!.height)).toBeLessThanOrEqual(1)
    }).toPass()
    // Small (14px) generated beam avatars in Bot log rows must align 1:1 with their frame (0px inline-strut offset).
    const smallBeamAvatars = sticker.locator('[data-avatar-kind="beam"]')
    await expect(smallBeamAvatars.first()).toBeVisible()
    await expect(async () => {
      const boxes = await smallBeamAvatars.evaluateAll((nodes) => nodes.map((frame) => {
        const svg = frame.querySelector("svg")
        const frameRect = frame.getBoundingClientRect()
        const svgRect = svg?.getBoundingClientRect()
        return {
          frame: { top: frameRect.top, left: frameRect.left, width: frameRect.width, height: frameRect.height },
          svg: svgRect ? { top: svgRect.top, left: svgRect.left, width: svgRect.width, height: svgRect.height } : null,
        }
      }))
      expect(boxes.length).toBeGreaterThan(0)
      for (const { frame, svg } of boxes) {
        expect(frame.width).toBe(14)
        expect(frame.height).toBe(14)
        expect(svg).not.toBeNull()
        expect(Math.abs(svg!.top - frame.top)).toBeLessThanOrEqual(0.5)
        expect(Math.abs(svg!.left - frame.left)).toBeLessThanOrEqual(0.5)
        expect(Math.abs(svg!.width - frame.width)).toBeLessThanOrEqual(0.5)
        expect(Math.abs(svg!.height - frame.height)).toBeLessThanOrEqual(0.5)
      }
    }).toPass()
    await expect(sticker.getByTitle(`${server!.name} · #${channelName}`).first()).toBeVisible()
    await expect(sticker).toContainText(botName)
    await expect(sticker).toContainText(`Long marked task ${suffix}`)
    await expect(sticker).toContainText(`Progress note ${suffix}`)
    await expect(sticker).not.toContainText("**Long marked task")
    await expect(sticker).not.toContainText(`Persisted stale mark ${suffix}`)
    await expect(sticker).not.toContainText(staleChannelName)
    const markedBody = sticker.locator("[data-community-message-body]").filter({ hasText: `Long marked task ${suffix}` })
    await expect(markedBody).toHaveCount(1)
    await expect(markedBody.locator('[data-streamdown="strong"]')).toHaveText(`Long marked task ${suffix}`)
    await expect(markedBody).toHaveText(`Long marked task ${suffix} ${"with enough detail to require a second line ".repeat(5)}`.trim())
    await expect(markedBody.locator("p")).toHaveCSS("-webkit-line-clamp", "none")
    expect(ownerMarkRequests.length).toBeGreaterThan(0)
    machine.socket.send(JSON.stringify({ type: "agent_activity", agentId: botId, state: "running" }))
    const stop = alice.page.getByTestId(tid.botMarkStickerStop)
    await expect(stop).toBeVisible()
    await expect(sticker.getByTestId(tid.botAuditPreviewActive)).toBeVisible()
    await attachPageScreenshot(testInfo, "bot-work-sticker-marked-running-desktop", alice.page)
    await sticker.getByTestId(tid.botMarkStickerTabTasks).click()
    await expectEmptyTasksToFit(
      "Working on its current task. Extra chats appear here when this bot splits work.",
    )
    await sticker.getByTestId(tid.botMarkStickerTabMarks).click()
    await expect(markedBody).toBeVisible()
    const interruptFrame = new Promise<unknown>((resolveFrame) => {
      const onMessage = (data: unknown) => {
        const frame = JSON.parse(String(data)) as { type: string }
        if (frame.type === "machine:heartbeat") return
        machine.socket.off("message", onMessage)
        resolveFrame(frame)
      }
      caseResources.own(onMessage, async captured => { machine.socket.off("message", captured) })
      machine.socket.on("message", onMessage)
    })
    await stop.click()
    await expect(stop).toContainText("Stopping…")
    await expect(stop).toBeDisabled()
    await expect(interruptFrame).resolves.toEqual({ type: "agent:interrupt", agentId: botId })
    machine.socket.send(JSON.stringify({ type: "agent_activity", agentId: botId, state: "idle" }))
    await expect.poll(async () => {
      const profile = await jsonRequest<{ statusText: string | null }>(
        "alice",
        `/api/community/users/${botId}/profile`,
      )
      return profile.statusText
    }).toBe("Idle")
    await gotoAfterUserWsAuth(alice.page, route)
    await openBotProfile(alice.page, botName)
    await expect(alice.page.getByTestId(tid.botMarkStickerStop))
      .toHaveCount(0)
    await expect(sticker).toBeVisible()

    await alice.page.setViewportSize({ width: 375, height: 812 })
    await alice.page.emulateMedia({ colorScheme: "dark" })
    await expect(alice.page.locator("html")).toHaveClass(/dark/)
    await expect(sticker).toBeVisible()
    const mobileStickerGeometry = await sticker.evaluate((element) => ({
      clientWidth: element.clientWidth,
      scrollWidth: element.scrollWidth,
      right: element.getBoundingClientRect().right,
    }))
    expect(mobileStickerGeometry.scrollWidth).toBeLessThanOrEqual(mobileStickerGeometry.clientWidth)
    expect(mobileStickerGeometry.right).toBeLessThanOrEqual(375)
    await sticker.getByTestId(tid.botMarkStickerTabMarks).click()
    await expect(alice.page.locator(`[data-testid^="${tid.botMarkStickerRow("")}"]`))
      .toHaveCount(4)
    await expect(sticker).not.toContainText(`Persisted stale mark ${suffix}`)
    await attachPageScreenshot(testInfo, "bot-mark-sticker-marks-mobile-dark", alice.page)
    const header = sticker.locator("header")
    await expect(header.locator("time")).toHaveCount(0)
    await expect(sticker.locator("footer")).toHaveCount(0)
    const ownerLink = alice.page.getByTestId(tid.profileOwnerLink)
    await expect(alice.page.getByTestId(tid.profileBotBadge)).toContainText("Codex CLI")
    await expect(alice.page.getByTestId(tid.profileBotBadge).locator('[data-provider-logo="codex"]')).toBeVisible()
    await expect(ownerLink).toBeVisible()
    const ownerLinkBox = await ownerLink.boundingBox()
    expectMinTouchTarget(ownerLinkBox?.height)
    const ownerHandle = await ownerLink.textContent()
    await ownerLink.click()
    await expect(alice.page.getByTestId(tid.profileCard)).toHaveCount(1)
    await expect(alice.page.getByTestId(tid.profileOwnerLink)).toHaveCount(0)
    await expect(alice.page.getByTestId(tid.profileCard))
      .toContainText(ownerHandle!.trim().replace(/^@/, ""))

    await alice.page.mouse.click(4, 4)
    await expect(alice.page.getByTestId(tid.profileCard)).toHaveCount(0)
    await alice.page.setViewportSize({ width: 1280, height: 900 })
    await alice.page.emulateMedia({ colorScheme: "light" })
    await openBotProfile(alice.page, botName)
    await expect(alice.page.getByTestId(tid.botAuditPreviewDock)).toHaveAttribute(
      "data-placement",
      /^(right|left|top|bottom)$/,
    )
    await alice.page.goto(`/c/me/bots?audit=${botId}`)
    await expect(alice.page).toHaveURL(new RegExp(`/c/me/bots\\?audit=${botId}$`))
    await expect(alice.page.getByTestId(tid.botActivityModal)).toBeVisible()
    await expectActivityHeader(alice.page, testInfo, 1280)
    await expectActivityHeader(alice.page, testInfo, 390)
    await alice.page.setViewportSize({ width: 1280, height: 900 })
    await alice.page.reload()
    await expect(alice.page.getByTestId(tid.botActivityModal)).toBeVisible()
    await alice.page.goBack({ waitUntil: "commit" })
    await expect(alice.page).toHaveURL(new RegExp(`${route}$`))
    await alice.page.goForward({ waitUntil: "commit" })
    await expect(alice.page.getByTestId(tid.botActivityModal)).toBeVisible()

    await alice.page.goto(`/c/me/bots?machineId=${machineId}&audit=${botId}`)
    await expect(alice.page.getByTestId(tid.botActivityModal)).toBeVisible()
    await alice.page.getByRole("button", { name: "Close", exact: true }).click()
    await expect(alice.page).toHaveURL(`/c/me/bots?machineId=${machineId}`)

    const bob = await asUser("bob")
    const bobDirectMarks = await communityFixtureFetch(`${WEB_URL}/api/community/bots/${botId}/marks`, {
      headers: headersFor("bob"),
    })
    expect(bobDirectMarks.status).toBe(404)
    const bobMarkRequests: string[] = []
    bob.page.on("request", (request) => {
      if (new URL(request.url()).pathname === `/api/community/bots/${botId}/marks`) {
        bobMarkRequests.push(request.url())
      }
    })
    // By default hide_my_bots is ON: non-owner Bob sees a masked human profile (zero owner link / mark sticker).
    await gotoAfterUserWsAuth(bob.page, route)
    await openBotProfile(bob.page, botName)
    await expect(bob.page.getByTestId(tid.profileOwnerLink)).toHaveCount(0)
    await expect(bob.page.getByTestId(tid.botMarkSticker)).toHaveCount(0)
    expect(bobMarkRequests).toEqual([])

    // Once Alice disables Hide my bots in this server, Bob sees the owner link (still zero owner-only mark sticker).
    await jsonRequest("alice", `/api/community/servers/${serverId}/my-preferences`, {
      method: "PATCH",
      body: JSON.stringify({ hideMyBots: false }),
    })
    await bob.page.reload({ waitUntil: "domcontentloaded" })
    await openBotProfile(bob.page, botName)
    await expect(bob.page.getByTestId(tid.profileOwnerLink)).toBeVisible()
    await expect(bob.page.getByTestId(tid.botMarkSticker)).toHaveCount(0)
    expect(bobMarkRequests).toEqual([])
    await bob.page.getByTestId(tid.profileOwnerLink).click()
    await expect(bob.page.getByTestId(tid.profileCard)).toHaveCount(1)
    await expect(bob.page.getByTestId(tid.profileOwnerLink)).toHaveCount(0)

    await bob.page.goto(`/c/me/bots?audit=${botId}`)
    await expect(bob.page.getByTestId(tid.botActivityModal)).toHaveCount(0)
    await expect.poll(() => new URL(bob.page.url()).searchParams.has("audit")).toBe(false)
    expect(bobMarkRequests).toEqual([])
  } catch (error) { caseJourneyFailure2 = error; caseJourneyFailure2Present = true; throw error } finally {
    try {

      await machine.close()

    } catch (cleanupError) { if (caseJourneyFailure2Present) throw new AggregateError([caseJourneyFailure2, cleanupError], "Journey and resource exit both failed"); throw cleanupError }
  }
})

test.describe("bot activity older pages", () => {
  for (const scenario of ["same-day", "cross-day"] as const) {
  test(`Activity ${scenario} older pages preserve real event positions at 1280 and 390`, async ({ caseActors, caseResources }, testInfo) => {
        test.setTimeout(180_000)
        const actors = await caseActors(["alice"])
        const { pairMachine, createBot, jsonRequest, headersFor } = await prepareCase(actors, caseResources)
        const { credential, machineId } = await pairMachine()
        const machine = connectMachine(credential, caseResources, { machineId, headers: headersFor("alice") })
        await machine.opened
        const suffix = Date.now().toString(36)
        const botId = await createBot(machineId, `Anchor ${scenario} ${suffix}`)
        let gate: Awaited<ReturnType<typeof gateOlderActivityPages>> | undefined
        let journeyFailure: unknown
        let journeyFailurePresent = false
        const positioningByWidth: Record<number, Array<{ page: number; target: number; deltaY: number; olderRequests: string[] } & Awaited<ReturnType<typeof settleActivityPosition>>>> = {}
        try {
          const history = await seedActivityHistory({ machine, botId, suffix, scenario, caseResources, jsonRequest, testInfo })
          for (const width of [1280, 390] as const) {
            const positioning: Array<{ page: number; target: number; deltaY: number; olderRequests: string[] } & Awaited<ReturnType<typeof settleActivityPosition>>> = []
            positioningByWidth[width] = positioning
            const { context, page } = await actors.asUser("alice", { viewport: { width, height: 900 }, colorScheme: width === 390 ? "dark" : "light" })
            gate = await gateOlderActivityPages(page, botId, caseResources)
            try {
              await gotoAfterUserWsAuth(page, `/c/me/bots?audit=${botId}`)
              const sheet = page.getByTestId(tid.botActivityModal)
              await settleSheet(sheet)
              const scroller = sheet.getByRole("region", { name: "Activity log", exact: true })
              await expect(scroller).toHaveCount(1)
              await expect.poll(() => scroller.evaluate(element => Boolean(element.querySelector("[data-activity-event-id]"))
                && element.scrollHeight > element.clientHeight
                && element.scrollTop + element.clientHeight >= element.scrollHeight - 1)).toBe(true)
              for (const [index, target] of [0, 80].entries()) {
                await scroller.hover()
                await page.mouse.wheel(0, -1_000_000)
                const zeroPosition = await settleActivityPosition(scroller, 0)
                positioning.push({ page: index + 1, target: 0, deltaY: -1_000_000, olderRequests: gate.entries.map(entry => entry.url), ...zeroPosition })
                expect(zeroPosition.settled, "physical zero and rendered geometry settle before choosing the reading position").toBe(true)
                if (target > 0) {
                  await page.mouse.wheel(0, target)
                  const nearTopPosition = await settleActivityPosition(scroller, target)
                  positioning.push({ page: index + 1, target, deltaY: target, olderRequests: gate.entries.map(entry => entry.url), ...nearTopPosition })
                  expect(nearTopPosition.settled, "physical near-top target and rendered geometry settle without another wheel").toBe(true)
                }
                await expect.poll(async () => Math.abs(await scroller.evaluate(element => element.scrollTop) - target)).toBeLessThanOrEqual(1)
                await expect.poll(() => gate!.entries.length).toBe(index + 1)
                const pending = gate.entries[index]
                const cursor = history[150 - index * 50]
                const url = new URL(pending.url)
                expect(url.searchParams.get("limit")).toBe("50")
                expect(url.searchParams.get("beforeId")).toBe(cursor.id)
                expect(url.searchParams.get("beforeCreatedAt")).toBe(cursor.createdAt)
                const before = await activityAnchorSnapshot(scroller)
                expect(Math.abs(before.scrollTop - target), "physical target at retained snapshot").toBeLessThanOrEqual(1)
                expect(before.overflowAnchor).toBe("none")
                const anchor = before.events.find(event => event.top >= 32 && event.bottom <= before.clientHeight)
                expect(anchor).toBeDefined()
                await attachPageScreenshot(testInfo, `activity-anchor-${scenario}-${width}-before-page-${index + 1}`, page)
                const atRelease = await activityAnchorSnapshot(scroller)
                expect(Math.abs(atRelease.scrollTop - target), "physical target at response release").toBeLessThanOrEqual(1)
                const releaseAnchor = atRelease.events.find(event => event.id === anchor!.id)
                expect(releaseAnchor).toBeDefined()
                expect(Math.abs(releaseAnchor!.top - anchor!.top), "named event at response release").toBeLessThanOrEqual(1)
                const [response] = await Promise.all([
                  page.waitForResponse(value => value.url() === pending.url && value.request().method() === "GET"),
                  Promise.resolve().then(() => pending.release()),
                ])
                expect(response.status()).toBe(200)
                const body = await response.json() as ActivityAnchorPage
                expect(body.events.map(event => ({ id: event.id, createdAt: event.createdAt })))
                  .toEqual(history.slice(100 - index * 50, 150 - index * 50).reverse())
                expect(body.nextCursor).not.toBeNull()
                await expect.poll(() => scroller.evaluate(element => element.scrollHeight)).toBeGreaterThan(before.scrollHeight + 300)
                try {
                  await expect.poll(async () => {
                    const after = await activityAnchorSnapshot(scroller)
                    const kept = after.events.find(event => event.id === anchor!.id)
                    return kept ? Math.abs(kept.top - anchor!.top) : Number.POSITIVE_INFINITY
                  }).toBeLessThanOrEqual(1)
                  await scroller.evaluate(() => new Promise<void>(resolveFrame => {
                    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame())))
                  }))
                  await expectActivityPosition(scroller, anchor!)
                  expect(gate.entries).toHaveLength(index + 1)
                } finally {
                  await testInfo.attach(`activity-anchor-${scenario}-${width}-page-${index + 1}`, {
                    body: JSON.stringify({ scenario, width, target, anchor, request: pending.url, returnedIds: body.events.map(event => event.id), before, atRelease, after: await activityAnchorSnapshot(scroller), olderRequestCount: gate.entries.length }),
                    contentType: "application/json",
                  })
                  await attachPageScreenshot(testInfo, `activity-anchor-${scenario}-${width}-page-${index + 1}`, page)
                }
              }
            } finally {
              await gate.close()
              gate = undefined
              await caseResources.closeContext(context)
            }
          }
        } catch (error) { journeyFailure = error; journeyFailurePresent = true; throw error } finally {
          const exitErrors: unknown[] = []
          try { await gate?.close() } catch (error) { exitErrors.push(error) }
          try { await machine.close() } catch (error) { exitErrors.push(error) }
          for (const width of [1280, 390] as const) {
            try {
              await testInfo.attach(`activity-anchor-${scenario}-${width}-positioning`, {
                body: JSON.stringify({ responseReleaseTargets: [0, 80], requestStartPosition: "not asserted; the gate can hold a request during the zero-position step", positioning: positioningByWidth[width] ?? [] }),
                contentType: "application/json",
              })
            } catch (error) { exitErrors.push(error) }
          }
          if (exitErrors.length) throw new AggregateError(journeyFailurePresent ? [journeyFailure, ...exitErrors] : exitErrors, "Activity journey, cleanup or evidence retention failed")
        }
      })
  }
})
