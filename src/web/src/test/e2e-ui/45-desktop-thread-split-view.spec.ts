import { expect, test } from "./_fixtures/case-fixture"
import { connectMachine } from "./_fixtures/community-machine"
import { enrollBot, prepareCase as prepareBotCase } from "./_fixtures/bot-profile-audit"
import { tid } from "./_fixtures/testids"
import { WEB_URL } from "./_setup/paths"
import type { CaseActors } from "./_fixtures/case-fixture"
import { holdNextPage, prepareCase } from "./16-scroll-pagination.helpers"

test.describe("desktop thread navigation and side panel", () => {
  async function prepareCase1(actors: CaseActors) {
    const { seedChannel, seedForumThread, seedMessage, seedServer, seedThread } = actors.seed
    const serverId: string = await seedServer("alice", `Direct thread ${Date.now()}`)
    const textChannelId: string = await seedChannel("alice", serverId, "parent-channel")
    const secondChannelId: string = await seedChannel("alice", serverId, "other-channel")
    const parentBody: string = `parent opener ${Date.now()}`
    const openerId = await seedMessage("alice", textChannelId, parentBody)
    const threadId: string = await seedThread("alice", openerId, "Focused thread")
    const threadBody: string = `thread reply ${Date.now()}`
    await seedMessage("alice", threadId, threadBody)
    const forumId: string = await seedChannel("alice", serverId, "forum-board", "forum")
    const forumTitle: string = `Forum post ${Date.now()}`
    const forumPostId: string = await seedForumThread("alice", forumId, forumTitle, "Forum reply")
    return { serverId, textChannelId, secondChannelId, threadId, forumId, forumPostId, parentBody, threadBody, forumTitle }
  }

  test("opens text threads and forum posts directly in full-width channel with Back return and clean mobile layout", async ({ caseActors, caseResources }) => {
    test.setTimeout(120_000)

    const actors = await caseActors(["alice"])
    const { asUser } = actors
    const { seedMessage } = actors.seed
    const { serverId, textChannelId, threadId, forumId, forumPostId, threadBody } = await prepareCase1(actors)

    const { page } = await asUser("alice")
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.goto(`/c/channels/${serverId}/${threadId}`)

    const shell = page.getByTestId(tid.threadSplit)
    const thread = page.getByTestId(tid.threadSplitPanel)
    await expect(shell).toHaveAttribute("data-layout", "full", { timeout: 20_000 })
    await expect(page.getByTestId(tid.threadSplitParent)).toHaveCount(0)
    await expect(thread.getByText(threadBody, { exact: false })).toBeVisible()
    await expect(thread.getByTestId(tid.threadSplitFullscreen)).toHaveCount(0)
    await expect(thread.getByTestId(tid.threadSplitClose)).toHaveCount(0)
    await expect(thread.getByRole("button", { name: "Member list" })).toBeVisible()
    await expect(thread.getByRole("button", { name: "Channel notifications" })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth))
      .toBe(true)

    const threadLive = `thread live ${Date.now()}`
    await seedMessage("alice", threadId, threadLive)
    await expect(thread.getByText(threadLive, { exact: false })).toBeVisible({ timeout: 20_000 })

    // Back navigates cleanly to parent text channel
    await thread.getByRole("button", { name: "Back" }).click()
    await page.waitForURL(`/c/channels/${serverId}/${textChannelId}`)

    // Forum post opens directly in full-width channel without any split parent
    await page.goto(`/c/channels/${serverId}/${forumId}`)
    await expect(page.getByTestId(tid.forumThreadCard(forumPostId))).toBeVisible()
    let releaseEntry!: () => void
    const entryGate = new Promise<void>((resolve) => { releaseEntry = resolve })
    caseResources.own(releaseEntry, async (captured) => { captured() })
    const entryPath = `/api/community/channels/${forumPostId}/messages`
    const entryUrl = (url: URL) => url.pathname === entryPath && url.searchParams.get("entry") === "1"
    await page.route(entryUrl, async (route) => {
      await entryGate
      await route.continue()
    })
    try {
      const requested = page.waitForRequest((request) => request.method() === "GET" && entryUrl(new URL(request.url())))
      await page.getByTestId(tid.forumThreadCard(forumPostId)).click()
      await requested
      await expect(shell).toHaveAttribute("data-layout", "full")
      await expect(page.getByTestId(tid.threadSplitParent)).toHaveCount(0)
      await expect(thread.locator("[data-message-list-skeleton]")).toBeVisible()
      releaseEntry()
      await expect(thread.getByText("Forum reply", { exact: false })).toBeVisible()
    } finally {
      releaseEntry()
      await page.unrouteAll({ behavior: "wait" })
    }

    await thread.getByRole("button", { name: "Back" }).click()
    await page.waitForURL(`/c/channels/${serverId}/${forumId}`)
    await expect(page.getByTestId(tid.forumPostList)).toBeVisible()

    // Mobile 390px: zero desktop tab bar leak, zero horizontal overflow, clean full-width layout
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(`/c/channels/${serverId}/${threadId}`)
    await expect(shell).toHaveAttribute("data-layout", "full", { timeout: 20_000 })
    await expect(page.locator('[data-slot="desktop-tab-bar"]')).toHaveCount(0)
    await expect(page.locator("[data-desktop-side-pane]")).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth))
      .toBe(true)
  })

  test("preserves Side Panel across Home channel switches, escapes fullscreen to full viewport, and routes cross-channel MessageContext Reply", async ({ caseActors, caseResources }) => {
    test.setTimeout(120_000)

    const actors = await caseActors(["alice"])
    const { asUser } = actors
    const { seedChannel, seedMessage, seedServer } = actors.seed
    const serverId = await seedServer("alice", `Side panel E2E ${Date.now()}`)
    const alphaId = await seedChannel("alice", serverId, "alpha-pane")
    const betaId = await seedChannel("alice", serverId, "beta-pane")

    const targetMsgId = await seedMessage("alice", alphaId, "Origin target for cross-channel reply")
    for (let i = 0; i < 51; i += 1) {
      await seedMessage("alice", alphaId, `pane context filler ${i}`)
    }
    await seedMessage("alice", alphaId, "Architecture overview:\n```mermaid\ngraph TD\n  Client-->Edge\n```")
    const replyMsgId = await seedMessage("alice", alphaId, "Follow-up reply reference", { replyToId: targetMsgId })
    await seedMessage("alice", betaId, "Beta channel message")
    await (await prepareCase(actors)).setReadCheckpoint(alphaId, replyMsgId)

    const { page } = await asUser("alice")
    await page.setViewportSize({ width: 1280, height: 900 })
    const olderPage = await holdNextPage(page, alphaId, "cursor", caseResources)
    await page.goto(`/c/channels/${serverId}/${alphaId}`)

    // 1. Open Mermaid diagram in Home Side Panel and verify Fullscreen covers the full viewport (not trapped inside Side Panel!)
    const mermaidBlock = page.locator('[data-streamdown="mermaid-block"]')
    await expect(mermaidBlock).toBeVisible({ timeout: 20_000 })
    await mermaidBlock.hover()
    const openSideBtn = mermaidBlock.getByRole("button", { name: "Open in side panel" })
    await expect(openSideBtn).toBeEnabled({ timeout: 20_000 })
    await openSideBtn.click()

    const sidePane = page.locator("[data-desktop-side-pane]")
    await expect(sidePane).toBeVisible({ timeout: 10_000 })
    await expect(sidePane.locator('[data-streamdown="mermaid-side-panel"]')).toBeVisible()

    // Wait for enter animation to finish (180ms), then expand to fullscreen -> real boundingBox must span viewport width!
    await page.waitForTimeout(260)
    await sidePane.getByRole("button", { name: "Expand to full screen" }).click()
    const fullscreenModal = page.locator('[data-streamdown="mermaid-fullscreen"]')
    await expect(fullscreenModal).toBeVisible({ timeout: 10_000 })
    const fsBox = await fullscreenModal.boundingBox()
    expect(fsBox).not.toBeNull()
    expect(fsBox!.width).toBeGreaterThanOrEqual(1280 - 64)
    await page.keyboard.press("Escape")
    await expect(fullscreenModal).toHaveCount(0)

    // 2. Also open MessageContext preview from alpha into Side Panel, then switch Home to beta
    const jumpBtn = page.getByRole("button", { name: /Show original message/ }).first()
    await expect(jumpBtn).toBeVisible({ timeout: 10_000 })
    await jumpBtn.click()
    await expect(sidePane.getByText("Origin target for cross-channel reply")).toBeVisible({ timeout: 10_000 })

    // Switch Home channel to beta -> Side Panel persists with both tabs!
    await page.getByTestId(tid.channelRow(betaId)).click()
    await page.waitForURL(`/c/channels/${serverId}/${betaId}`)
    await expect(page.getByText("Beta channel message")).toBeVisible({ timeout: 15_000 })
    await expect(sidePane).toBeVisible()

    // Mermaid tab fullscreen still works after alpha unmounted!
    await sidePane.getByRole("tab", { name: "Mermaid diagram" }).click()
    await sidePane.getByRole("button", { name: "Expand to full screen" }).click()
    await expect(fullscreenModal).toBeVisible({ timeout: 10_000 })
    await page.keyboard.press("Escape")
    await expect(fullscreenModal).toHaveCount(0)

    // MessageContext tab Reply from beta navigates back to alpha and populates reply preview!
    await sidePane.getByRole("tab", { name: /alpha-pane|Message/ }).click()
    const ctxRow = sidePane.getByText("Origin target for cross-channel reply")
    await expect(ctxRow).toBeVisible({ timeout: 10_000 })
    await ctxRow.hover()
    await sidePane.getByRole("button", { name: "Reply" }).first().click()
    await page.waitForURL(`/c/channels/${serverId}/${alphaId}`)
    await expect(page.getByText("Replying to", { exact: false })).toContainText("Origin target for cross-channel reply", { timeout: 10_000 })

    // 3. Narrow mobile viewport keeps existing panel as overlay until collapsed, with no desktop expand handle
    olderPage.release()
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(sidePane).toBeVisible()
    await sidePane.getByRole("button", { name: "Collapse panel" }).click()
    await expect(sidePane).toBeHidden()
    await expect(page.locator('[data-slot="desktop-pane-expand"]')).toHaveCount(0)
  })

  test("elevates non-Portal desktop-pane-sheet fullscreen above bottom-left UserBar in Home", async ({ caseActors, caseResources }) => {
    test.setTimeout(150_000)

    const actors = await caseActors(["alice"])
    const { seedChannel, seedServer } = actors.seed
    const { headersFor, jsonRequest, pairMachine, createBot, joinBotToServer } = await prepareBotCase(actors, caseResources)
    const suffix = Date.now().toString(36)
    const serverName = `HomeFsSrv ${suffix}`
    const serverId = await seedServer("alice", serverName)
    const channelId = await seedChannel("alice", serverId, "doc-fullscreen")
    const { servers } = await jsonRequest<{ servers: Array<{ id: string; name: string; discriminator: string }> }>(
      "alice",
      "/api/community/servers",
    )
    const server = servers.find((candidate) => candidate.id === serverId)
    expect(server).toBeTruthy()
    const channelRef = `/${server!.name}#${server!.discriminator}/doc-fullscreen`

    const { credential, machineId } = await pairMachine()
    const onlineMachine = connectMachine(credential, caseResources, {
      machineId,
      headers: headersFor("alice"),
    })
    await onlineMachine.opened
    const botId = await createBot(machineId, `DocFsBot ${suffix}`)
    const runnerKey = await enrollBot(credential, botId)
    await joinBotToServer(runnerKey, botId, serverId)

    const form = new FormData()
    form.append("file", new Blob(["# Home Fullscreen Spec\n\nVerifies non-Portal fullscreen stacks above UserBar.\n"], { type: "text/markdown" }), "spec.md")
    const uploadRes = await fetch(`${WEB_URL}/api/community/channels/resolve/attachments`, {
      method: "POST",
      headers: { Authorization: `Bearer ${runnerKey}`, Origin: WEB_URL },
      body: form,
    })
    expect(uploadRes.status).toBeLessThan(300)
    const uploaded = (await uploadRes.json()) as { id: string }

    const createRes = await fetch(`${WEB_URL}/api/community/pages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${runnerKey}`, "Content-Type": "application/json", Origin: WEB_URL },
      body: JSON.stringify({ archiveAttachmentId: uploaded.id, type: "docs", title: "Home Fullscreen Spec" }),
    })
    expect(createRes.status).toBe(201)
    const createdDoc = (await createRes.json()) as { id: string }

    const sendRes = await fetch(`${WEB_URL}/api/community/channels/resolve/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${runnerKey}`, "Content-Type": "application/json", Origin: WEB_URL },
      body: JSON.stringify({
        channel: channelRef,
        content: { text: "Open this doc in Home Side Panel and test fullscreen stacking." },
        attachments: [],
        page: { id: createdDoc.id },
        seenUpToSeq: 0,
        nonce: `doc-fs-e2e:${crypto.randomUUID()}`,
      }),
    })
    expect(sendRes.status).toBe(200)

    const { page } = await actors.asUser("alice")
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.goto(`/c/channels/${serverId}/${channelId}`)

    const userBar = page.getByTestId(tid.userBar)
    await expect(userBar).toBeVisible({ timeout: 20_000 })
    const userBarBox = await userBar.boundingBox()
    expect(userBarBox).not.toBeNull()

    const docCard = page.getByTestId(tid.openArtifactCard(createdDoc.id))
    await expect(docCard).toBeVisible({ timeout: 20_000 })
    await docCard.click()

    const sidePane = page.locator("[data-desktop-side-pane]")
    await expect(sidePane).toBeVisible({ timeout: 10_000 })
    const sheet = sidePane.getByTestId(tid.openArtifactSheet)
    await expect(sheet).toBeVisible({ timeout: 15_000 })
    await page.waitForTimeout(260)

    await sidePane.getByTestId(tid.openArtifactFullscreen).click()
    await expect(sheet).toHaveAttribute("data-fullscreen", "true")

    // Wait for useFlipMorph to settle, then verify full viewport coverage
    await expect.poll(async () => Math.round((await sheet.boundingBox())?.width ?? 0)).toBeGreaterThanOrEqual(1280 - 32)
    await expect.poll(async () => Math.round((await sheet.boundingBox())?.height ?? 0)).toBeGreaterThanOrEqual(900 - 64)

    // Non-Portal desktop-pane-sheet fullscreen must stack ABOVE bottom-left UserBar (z-30 > z-10)
    const probeX = Math.round(userBarBox!.x + userBarBox!.width / 2)
    const probeY = Math.round(userBarBox!.y + userBarBox!.height / 2)
    const hitFullscreenSheet = await page.evaluate(({ x, y, sheetTestId }) => {
      const hit = document.elementFromPoint(x, y)
      const inSheet = Boolean(hit?.closest(`[data-testid="${sheetTestId}"][data-fullscreen="true"]`))
      const inUserBar = Boolean(hit?.closest('[data-slot="community-user-bar-overlay"]'))
      return { inSheet, inUserBar, tag: hit?.tagName ?? null }
    }, { x: probeX, y: probeY, sheetTestId: tid.openArtifactSheet })
    expect(hitFullscreenSheet.inSheet).toBe(true)
    expect(hitFullscreenSheet.inUserBar).toBe(false)

    await sidePane.getByTestId(tid.openArtifactFullscreen).click()
    await expect(sheet).toHaveAttribute("data-fullscreen", "false")
  })
})
