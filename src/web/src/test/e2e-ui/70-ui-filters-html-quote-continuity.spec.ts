import { CURRENT_COMMUNITY_FIXTURE_HEADERS, communityFixtureFetch, confirmCommunityFixtureApiResponse } from "./_fixtures/business-contract"
import { expect, test } from "./_fixtures/case-fixture"
import { composerEditable, expectMinTouchTarget, gotoAfterUserWsAuth, ignoreNextDevToolsPointerCapture } from "./_fixtures/actions"
import { connectMachine } from "./_fixtures/community-machine"
import { enrollBot, prepareCase } from "./_fixtures/bot-profile-audit"
import { tid } from "./_fixtures/testids"
import { WEB_URL } from "./_setup/paths"

const DESKTOP_VIEWPORT = { width: 1280, height: 860 }
const MOBILE_VIEWPORT = { width: 390, height: 844 }

test.describe("Remaining UI real-browser E2E sweep (#1786, #1790, #1794, #1795, #1810)", () => {
  test("My Bots status filter and Bot Activity event filter work on real presence and audit logs (#1795)", async ({ caseActors, caseResources }) => {
    test.setTimeout(150_000)
    const actors = await caseActors(["alice"])
    const { headersFor, jsonRequest, pairMachine, createBot } = await prepareCase(actors, caseResources)

    const suffix = Date.now().toString(36)
    const { credential, machineId } = await pairMachine()

    const onlineMachine = connectMachine(credential, caseResources, {
      machineId,
      headers: headersFor("alice"),
    })
    await onlineMachine.opened

    const onlineBotName = `OnlineBot ${suffix}`
    const offlineBotName = `OfflineBot ${suffix}`
    // Create offline bot first and deactivate it so active bot count stays <= 1 (plan limit)
    const offlineBotId = await createBot(machineId, offlineBotName)
    await jsonRequest("alice", `/api/community/bots/${offlineBotId}/active`, {
      method: "PATCH",
      body: JSON.stringify({ active: false }),
    })
    const onlineBotId = await createBot(machineId, onlineBotName)
    await enrollBot(credential, onlineBotId)

    // Mark OnlineBot active/online and stream mixed audit event kinds over real machine WS
    onlineMachine.socket.send(JSON.stringify({ type: "agent_activity", agentId: onlineBotId, state: "idle" }))
    const auditEvents = [
      {
        eventId: `bae_err_${suffix}`,
        event: {
          kind: "error",
          payload: {
            scope: "runtime",
            code: "runtime_error",
            message: `Critical tool timeout ${suffix}`,
            model: null,
          },
        },
      },
      {
        eventId: `bae_tool_${suffix}`,
        event: {
          kind: "tool_call",
          payload: { name: "inspect_layout", target: `layout-${suffix}.tsx` },
        },
      },
      {
        eventId: `bae_life_${suffix}`,
        event: {
          kind: "session_reset",
          payload: { trigger: "single" },
        },
      },
    ]
    for (const item of auditEvents) {
      onlineMachine.socket.send(JSON.stringify({
        type: "bot_audit_event",
        eventId: item.eventId,
        agentId: onlineBotId,
        sessionId: `session-${suffix}`,
        launchId: `launch-${suffix}`,
        event: item.event,
      }))
    }

    // Wait until backend persists all 3 real audit events
    await expect.poll(async () => {
      const res = await communityFixtureFetch(`${WEB_URL}/api/community/bots/${onlineBotId}/audit-log?limit=10`, {
        headers: headersFor("alice"),
      })
      if (!res.ok) return 0
      const data = (await res.json()) as { events: unknown[] }
      return data.events.length
    }, { timeout: 15_000 }).toBe(3)

    const { page } = await actors.asUser("alice")
    await page.setViewportSize(DESKTOP_VIEWPORT)
    await gotoAfterUserWsAuth(page, "/c/me/bots")
    await ignoreNextDevToolsPointerCapture(page)

    const onlineBtn = page.getByRole("button", { name: `Chat with ${onlineBotName}`, exact: true })
    const offlineBtn = page.getByRole("button", { name: `Chat with ${offlineBotName}`, exact: true })
    await expect(onlineBtn).toBeVisible({ timeout: 20_000 })
    await expect(offlineBtn).toBeVisible({ timeout: 20_000 })

    // 1. My Bots status filter tabs (All / Online / Offline)
    const statusFilter = page.getByRole("tablist", { name: "Filter bots by status" })
    await expect(statusFilter).toBeVisible({ timeout: 10_000 })
    await expect(statusFilter.getByRole("tab", { name: /^Online\s*1$/ })).toBeVisible({ timeout: 15_000 })
    await expect(statusFilter.getByRole("tab", { name: /^Offline\s*1$/ })).toBeVisible()

    await statusFilter.getByRole("tab", { name: /^Online\s*1$/ }).click()
    await expect(statusFilter.getByRole("tab", { name: /^Online\s*1$/ })).toHaveAttribute("aria-selected", "true")
    await expect(onlineBtn).toBeVisible()
    await expect(offlineBtn).toBeHidden()

    await statusFilter.getByRole("tab", { name: /^Offline\s*1$/ }).click()
    await expect(statusFilter.getByRole("tab", { name: /^Offline\s*1$/ })).toHaveAttribute("aria-selected", "true")
    await expect(offlineBtn).toBeVisible()
    await expect(onlineBtn).toBeHidden()

    await statusFilter.getByRole("tab", { name: /^All\s*2$/ }).click()
    await expect(onlineBtn).toBeVisible()
    await expect(offlineBtn).toBeVisible()

    // 2. Open Bot Activity modal and test All / Errors / Tools / Lifecycle filters
    const onlineCard = onlineBtn.locator('xpath=ancestor::*[@data-shell="cassette"][1]')
    await onlineCard.getByRole("button", { name: "Bot actions" }).click()
    await page.getByRole("menuitem", { name: "View activity" }).click()

    const modal = page.getByTestId(tid.botActivityModal)
    await expect(modal).toBeVisible({ timeout: 15_000 })
    const activityFilter = modal.getByRole("group", { name: "Filter activity events" })
    await expect(activityFilter).toBeVisible({ timeout: 15_000 })

    // All shows all 3 events
    await expect(modal.locator('[data-activity-event-id]')).toHaveCount(3, { timeout: 15_000 })

    // Errors 1 shows only the error event
    const errorsBtn = activityFilter.getByRole("button", { name: /^Errors 1$/ })
    await expect(errorsBtn).toBeVisible()
    await errorsBtn.click()
    await expect(errorsBtn).toHaveAttribute("aria-pressed", "true")
    await expect(modal.locator('[data-activity-event-id]')).toHaveCount(1)
    await expect(modal).toContainText(`Critical tool timeout ${suffix}`)

    // Tools shows only the tool_call event
    const toolsBtn = activityFilter.getByRole("button", { name: "Tools", exact: true })
    await toolsBtn.click()
    await expect(toolsBtn).toHaveAttribute("aria-pressed", "true")
    await expect(modal.locator('[data-activity-event-id]')).toHaveCount(1)
    await expect(modal).toContainText(`Used a tool · layout-${suffix}.tsx`)

    // Lifecycle shows only the wake_trigger event
    const lifecycleBtn = activityFilter.getByRole("button", { name: "Starts & changes", exact: true })
    await lifecycleBtn.click()
    await expect(lifecycleBtn).toHaveAttribute("aria-pressed", "true")
    await expect(modal.locator('[data-activity-event-id]')).toHaveCount(1)

    // Back to All restores all 3 rows, then Escape closes modal
    await activityFilter.getByRole("button", { name: "All", exact: true }).click()
    await expect(modal.locator('[data-activity-event-id]')).toHaveCount(3)
    await page.keyboard.press("Escape")
    await expect(modal).toBeHidden({ timeout: 10_000 })
  })

  test("Forum supports Ctrl+Enter posting, search, keyboard navigation and tag filters (#1786, #1795)", async ({ caseActors }) => {
    test.setTimeout(120_000)
    const actors = await caseActors(["alice"])
    const { seedServer, seedChannel, seedForumThread } = actors.seed

    const serverId = await seedServer("alice", `ForumFilter ${Date.now().toString(36)}`)
    const forumId = await seedChannel("alice", serverId, "critique", "forum")
    const betaId = await seedForumThread("alice", forumId, "Beta Telemetry Regression", "Investigating iframe quote latency")
    const gammaId = await seedForumThread("alice", forumId, "Gamma Typography Notes", "Checking DM Mono 500 metrics")

    const { page } = await actors.asUser("alice")
    await page.setViewportSize(DESKTOP_VIEWPORT)
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${forumId}`)
    await ignoreNextDevToolsPointerCapture(page)

    const betaCard = page.getByTestId(tid.forumThreadCard(betaId))
    const gammaCard = page.getByTestId(tid.forumThreadCard(gammaId))
    await expect(betaCard).toBeVisible({ timeout: 20_000 })
    await expect(gammaCard).toBeVisible({ timeout: 20_000 })

    // Tag Beta post with "urgent" so tag filter bar gets a real tag chip
    await betaCard.hover()
    await page.getByTestId(tid.forumThreadTagBtn(betaId)).click()
    await expect(page.getByTestId(tid.forumTagDialog)).toBeVisible({ timeout: 10_000 })
    await page.getByPlaceholder("Add a tag").fill("urgent")
    await page.getByPlaceholder("Add a tag").press("Enter")
    await page.keyboard.press("Escape")
    await expect(page.getByTestId(tid.forumTagDialog)).toHaveCount(0)
    await expect(page.getByTestId(tid.forumTagChip("urgent"))).toBeVisible({ timeout: 15_000 })

    // 1. Create a new forum post via Enter (title -> body) + Control+Enter submit (#1786)
    await page.getByTestId(tid.forumNewPost).click()
    const titleInput = page.getByPlaceholder("New post")
    await expect(titleInput).toBeVisible({ timeout: 10_000 })
    await titleInput.fill("Alpha Shortcut Post")
    await titleInput.press("Enter")

    const bodyEditor = composerEditable(page)
    await expect(bodyEditor).toBeFocused({ timeout: 5_000 })
    await bodyEditor.pressSequentially("Submitted directly with keyboard shortcut")
    await bodyEditor.press("Control+Enter")

    // Creating a forum post enters the new thread and closes the parent composer
    await page.waitForURL((url) => !url.pathname.endsWith(`/${forumId}`), { timeout: 20_000, waitUntil: "commit" })
    await expect(page.getByTestId(tid.threadSplitPanel).getByText("Submitted directly with keyboard shortcut")).toBeVisible({ timeout: 15_000 })
    await expect(page.getByRole("region", { name: "Create post" })).toHaveCount(0)

    // Return to forum list
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${forumId}`)
    await ignoreNextDevToolsPointerCapture(page)
    const postList = page.getByTestId(tid.forumPostList)
    await expect(postList.getByText("Alpha Shortcut Post")).toBeVisible({ timeout: 15_000 })
    await expect(betaCard).toBeVisible()
    await expect(gammaCard).toBeVisible()

    // 2. Live search filter + clear button (#1795)
    const searchInput = page.getByRole("textbox", { name: "Filter forum posts" })
    await expect(searchInput).toBeVisible()
    await searchInput.fill("Telemetry")
    await expect(betaCard).toBeVisible()
    await expect(gammaCard).toBeHidden()
    await expect(postList.getByText("Alpha Shortcut Post")).toBeHidden()

    await page.getByRole("button", { name: "Clear post filter" }).click()
    await expect(searchInput).toHaveValue("")
    await expect(gammaCard).toBeVisible()
    await expect(postList.getByText("Alpha Shortcut Post")).toBeVisible()

    await searchInput.press("Tab")
    await expect(page.getByTestId(tid.forumNewPost)).toBeFocused()

    // 3. Tag chip filter narrows to tagged post and All restores all posts
    await page.getByTestId(tid.forumTagChip("urgent")).click()
    await expect(betaCard).toBeVisible()
    await expect(gammaCard).toBeHidden()
    await page.getByTestId(tid.forumTagAll).click()
    await expect(gammaCard).toBeVisible()
  })

  test("inline HTML preview sandboxed iframe supports partial text selection-quote and ignores form inputs (#1810)", async ({ caseActors }) => {
    test.setTimeout(120_000)
    const actors = await caseActors(["alice"])
    const { seedServer, seedChannel } = actors.seed

    const serverId = await seedServer("alice", `HtmlQuote ${Date.now().toString(36)}`)
    const channelId = await seedChannel("alice", serverId, "html-quote-lab")

    const { page } = await actors.asUser("alice")
    await page.setViewportSize(DESKTOP_VIEWPORT)
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)
    await ignoreNextDevToolsPointerCapture(page)

    const snippetHtml = [
      "<!doctype html>",
      "<html><body style='margin:0;padding:16px;font-family:sans-serif;line-height:1.6'>",
      "<article>",
      "<p>Alpha preamble <strong id='frag'>critical telemetry delta</strong> omega suffix.</p>",
      "<input id='form-box' type='text' value='Ignore form input selection' style='margin-top:12px;width:240px' />",
      "</article>",
      "</body></html>",
    ].join("")

    const uploadRes = await confirmCommunityFixtureApiResponse(page.request.post(`/api/community/channels/${channelId}/attachments`, {
      headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
      multipart: {
        file: {
          name: "telemetry-card.html",
          mimeType: "text/html",
          buffer: Buffer.from(snippetHtml),
        },
      },
    }))
    expect(uploadRes.status()).toBe(200)
    const { id: attachmentId } = (await uploadRes.json()) as { id: string }

    const postRes = await confirmCommunityFixtureApiResponse(page.request.post(`/api/community/channels/${channelId}/messages`, {
      headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
      data: {
        content: `[alook-html-preview](${attachmentId})`,
        attachments: [attachmentId],
      },
    }))
    expect(postRes.status()).toBe(201)

    const previewRoot = page.getByTestId(tid.htmlPreview(attachmentId))
    await expect(previewRoot).toBeVisible({ timeout: 20_000 })
    await expect(previewRoot).toHaveAttribute("data-html-preview-status", "ready", { timeout: 20_000 })

    const iframeEl = page.getByTestId(tid.htmlPreviewFrame(attachmentId))
    await expect(iframeEl).toBeVisible()
    const frame = iframeEl.contentFrame()
    const frag = frame.locator("#frag")
    await expect(frag).toBeVisible({ timeout: 10_000 })

    // 1. Selecting text inside a form input inside the iframe must NOT trigger the selection quote pill
    const formBox = frame.locator("#form-box")
    await formBox.click()
    await formBox.evaluate((el) => {
      const input = el as HTMLInputElement
      input.focus()
      input.setSelectionRange(0, input.value.length)
      document.dispatchEvent(new Event("selectionchange"))
    })
    await expect(page.getByTestId(tid.messageSelectionQuotePill)).toHaveCount(0)

    // 2. Real mouse-drag partial text selection across #frag inside the sandboxed iframe
    const fragBox = await frag.boundingBox()
    expect(fragBox).not.toBeNull()
    const startX = fragBox!.x + 2
    const endX = fragBox!.x + fragBox!.width - 2
    const midY = fragBox!.y + fragBox!.height / 2
    await page.mouse.move(startX, midY)
    await page.mouse.down()
    await page.mouse.move(endX, midY, { steps: 10 })
    await page.mouse.up()

    const quotePill = page.getByTestId(tid.messageSelectionQuotePill)
    await expect(quotePill).toBeVisible({ timeout: 10_000 })
    await quotePill.getByRole("button", { name: "Quote", exact: true }).click()

    // 3. Composer sends the partial quoted snippet (and NOT full surrounding preamble/suffix)
    const outgoingPromise = page.waitForRequest((req) => (
      req.method() === "POST"
      && new URL(req.url()).pathname === `/api/community/channels/${channelId}/messages`
    ))
    const editor = composerEditable(page)
    await expect(editor).toBeFocused({ timeout: 5_000 })
    await editor.pressSequentially("follow-up on partial iframe quote")
    await editor.press("Enter")

    const outgoingReq = await outgoingPromise
    const payload = outgoingReq.postDataJSON() as { content: string }
    expect(payload.content).toMatch(/^\[\[> \/[^\s"]+#\d+ "critical telemetry delta"\]\] follow-up on partial iframe quote$/)
    expect(payload.content).not.toContain("Alpha preamble")
    expect(payload.content).not.toContain("omega suffix")

    // 4. Rendered message shows an inline quote pill with ellipsis/tooltip hover preview and click-to-jump
    const scroller = page.getByTestId(tid.messageScroller)
    await expect(scroller).toContainText("follow-up on partial iframe quote", { timeout: 15_000 })
    const inlineQuotePill = scroller.locator('[data-slot="inline-quote-pill"]').filter({ hasText: "critical telemetry delta" }).last()
    await expect(inlineQuotePill).toBeVisible({ timeout: 10_000 })
    await expect(inlineQuotePill).toHaveAttribute("data-jumpable", "true")
    await expect(inlineQuotePill).toHaveAttribute("data-canonical-text", /\[\[> \/[^\s"]+#\d+ "critical telemetry delta"\]\]/)

    await inlineQuotePill.hover()
    await expect(page.locator('[data-slot="inline-quote-preview"]')).toContainText("critical telemetry delta", { timeout: 10_000 })
    await inlineQuotePill.click()

    // 5. Multiple inline quote chips inside one sentence stay in a single paragraph and render two inline pills;
    //    a standalone single-line quote without prose renders as a Markdown blockquote card.
    const seedTwo = await confirmCommunityFixtureApiResponse(page.request.post(`/api/community/channels/${channelId}/messages`, {
      headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
      data: { content: "First anchor phrase and second anchor phrase for inline multi-quote." },
    }))
    expect(seedTwo.status()).toBe(201)
    await expect(scroller).toContainText("First anchor phrase and second anchor phrase", { timeout: 15_000 })

    const selectPhraseInScroller = async (phrase: string) => {
      await page.evaluate((target) => {
        const bodies = Array.from(document.querySelectorAll("[data-community-message-body]"))
        for (const body of bodies) {
          const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
          let node = walker.nextNode()
          while (node) {
            const text = node.textContent ?? ""
            const idx = text.indexOf(target)
            if (idx >= 0) {
              const range = document.createRange()
              range.setStart(node, idx)
              range.setEnd(node, idx + target.length)
              const sel = window.getSelection()
              sel?.removeAllRanges()
              sel?.addRange(range)
              document.dispatchEvent(new Event("selectionchange"))
              return
            }
            node = walker.nextNode()
          }
        }
        throw new Error(`Phrase not found: ${target}`)
      }, phrase)
      const floatingPill = page.getByTestId(tid.messageSelectionQuotePill)
      await expect(floatingPill).toBeVisible({ timeout: 10_000 })
      await floatingPill.getByRole("button", { name: "Quote", exact: true }).click()
    }

    await editor.click()
    await editor.pressSequentially("Compare ")
    await selectPhraseInScroller("First anchor phrase")
    await editor.pressSequentially("and ")
    await selectPhraseInScroller("second anchor phrase")
    await editor.pressSequentially("together.")

    // Both chips remain inside the same composer paragraph
    expect(await editor.locator("p").count()).toBe(1)
    expect(await editor.locator('[data-slot="composer-quote-chip"]').count()).toBe(2)

    const multiInlinePromise = page.waitForRequest((req) => (
      req.method() === "POST"
      && new URL(req.url()).pathname === `/api/community/channels/${channelId}/messages`
    ))
    await editor.press("Enter")
    const multiInlinePayload = (await multiInlinePromise).postDataJSON() as { content: string }
    expect(multiInlinePayload.content).toMatch(
      /^Compare \[\[> \/[^\s"]+#\d+ "First anchor phrase"\]\] and \[\[> \/[^\s"]+#\d+ "second anchor phrase"\]\] together\.$/,
    )
    await expect(scroller.locator('[data-slot="inline-quote-pill"]').filter({ hasText: "First anchor phrase" })).toBeVisible({ timeout: 15_000 })
    await expect(scroller.locator('[data-slot="inline-quote-pill"]').filter({ hasText: "second anchor phrase" })).toBeVisible({ timeout: 15_000 })

    // Standalone single-line quote (no prose) sends as Markdown `>` blockquote card
    await selectPhraseInScroller("First anchor phrase")
    const standalonePromise = page.waitForRequest((req) => (
      req.method() === "POST"
      && new URL(req.url()).pathname === `/api/community/channels/${channelId}/messages`
    ))
    await editor.press("Enter")
    const standalonePayload = (await standalonePromise).postDataJSON() as { content: string }
    expect(standalonePayload.content).toMatch(/^> \/[^\s"]+#\d+\n> First anchor phrase$/)
    await expect(scroller.locator('blockquote[data-slot="message-blockquote"]').filter({ hasText: "First anchor phrase" })).toBeVisible({ timeout: 15_000 })
  })

  test("inline HTML wide unwrapped table stays contained and scrollable inside dark-mode mobile inline and fullscreen frames", async ({ caseActors }) => {
    test.setTimeout(120_000)
    const actors = await caseActors(["alice"])
    const { seedServer, seedChannel } = actors.seed

    const serverId = await seedServer("alice", `HtmlOverflow ${Date.now().toString(36)}`)
    const channelId = await seedChannel("alice", serverId, "html-overflow-lab")

    const { page } = await actors.asUser("alice")
    await page.addInitScript(() => {
      window.localStorage.setItem("theme", "dark")
    })
    await page.setViewportSize(MOBILE_VIEWPORT)
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)
    await ignoreNextDevToolsPointerCapture(page)

    const tallSections = Array.from({ length: 18 }, (_, idx) => (
      `<section class='sec'><h3>Section ${idx + 1}</h3><p>Vertical scroll verification row ${idx + 1} extending past the 2000px inline cap inside fullscreen host scroll.</p></section>`
    )).join("")
    const wideTableHtml = [
      "<!doctype html><html><head><style>",
      "body{background:#f1f5f9;color:#0f172a;font-family:sans-serif;margin:0;padding:8px}",
      ".card{background:#ffffff;color:#1e293b;border-radius:16px;padding:16px}",
      ".sec{background:#ffffff;color:#1e293b;border-radius:12px;padding:14px;margin-top:12px;min-height:110px}",
      "table{border-collapse:collapse;width:100%;font-size:13px}",
      "th{background:#f8fafc;white-space:nowrap;padding:8px 14px;text-align:left}",
      "td{white-space:nowrap;padding:8px 14px;color:#1e293b;border-bottom:1px solid #e2e8f0}",
      "</style></head><body>",
      "<div class='card' id='report-card'>",
      "<h2 id='report-title' style='margin:0 0 12px'>Benchmark Summary</h2>",
      "<table id='wide-table'><thead><tr>",
      "<th>Codex Overall Score</th><th>Codex Segment A/B</th><th>Codex Gold Cohort</th><th>Gemini Overall Score</th><th>Gemini Tail Cohort</th>",
      "</tr></thead><tbody><tr>",
      "<td>37.5% / 3.170</td><td>38.0% / 37.1%</td><td>43.2%</td><td>29.2% / 2.801 (-2.4)</td><td id='rightmost-cell'>31.4% / 27.1%</td>",
      "</tr></tbody></table>",
      "</div>",
      tallSections,
      "<footer id='doc-footer' class='sec'>End of tall HTML report</footer>",
      "</body></html>",
    ].join("")

    const uploadRes = await confirmCommunityFixtureApiResponse(page.request.post(`/api/community/channels/${channelId}/attachments`, {
      headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
      multipart: {
        file: {
          name: "wide-report.html",
          mimeType: "text/html",
          buffer: Buffer.from(wideTableHtml),
        },
      },
    }))
    expect(uploadRes.status()).toBe(200)
    const { id: attachmentId } = (await uploadRes.json()) as { id: string }

    const postRes = await confirmCommunityFixtureApiResponse(page.request.post(`/api/community/channels/${channelId}/messages`, {
      headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
      data: {
        content: `[alook-html-preview](${attachmentId})`,
        attachments: [attachmentId],
      },
    }))
    expect(postRes.status()).toBe(201)

    const previewRoot = page.getByTestId(tid.htmlPreview(attachmentId))
    await expect(previewRoot).toBeVisible({ timeout: 20_000 })
    await expect(previewRoot).toHaveAttribute("data-html-preview-status", "ready", { timeout: 20_000 })

    const assertContainedWideTable = async (frameLocator: ReturnType<typeof page.frameLocator>) => {
      const table = frameLocator.locator("#wide-table")
      await expect(table).toBeVisible({ timeout: 15_000 })
      await expect(table).toHaveAttribute("data-alook-overflow-x", "table", { timeout: 10_000 })
      const metrics = await table.evaluate((tableEl) => {
        const root = document.documentElement
        const card = document.getElementById("report-card")!
        const title = document.getElementById("report-title")!
        const cell = document.getElementById("rightmost-cell")!
        const titleLeftBefore = title.getBoundingClientRect().left
        tableEl.scrollLeft = tableEl.scrollWidth
        const cardRect = card.getBoundingClientRect()
        const titleLeftAfter = title.getBoundingClientRect().left
        const cellRect = cell.getBoundingClientRect()
        return {
          rootScrollW: root.scrollWidth,
          rootClientW: root.clientWidth,
          tableScrollW: tableEl.scrollWidth,
          tableClientW: tableEl.clientWidth,
          scrollLeft: tableEl.scrollLeft,
          titleDelta: Math.abs(titleLeftAfter - titleLeftBefore),
          cellInsideCard: cellRect.left >= cardRect.left - 1 && cellRect.right <= cardRect.right + 1,
          cardBg: getComputedStyle(card).backgroundColor,
        }
      })
      expect(metrics.rootScrollW).toBeLessThanOrEqual(metrics.rootClientW + 2)
      expect(metrics.tableScrollW).toBeGreaterThan(metrics.tableClientW + 20)
      expect(metrics.scrollLeft).toBeGreaterThan(0)
      expect(metrics.titleDelta).toBeLessThanOrEqual(1)
      expect(metrics.cellInsideCard).toBe(true)
      expect(metrics.cardBg).toBe("rgb(255, 255, 255)")
    }

    // 1. Mobile dark-mode inline preview keeps wide table contained inside white card and stays capped <= 2000px
    const inlineFrameLocator = page.getByTestId(tid.htmlPreviewFrame(attachmentId))
    const inlineHeight = await inlineFrameLocator.evaluate((el) => parseFloat((el as HTMLIFrameElement).style.height || "0"))
    expect(inlineHeight).toBeLessThanOrEqual(2000)
    const inlineFrame = inlineFrameLocator.contentFrame()
    await assertContainedWideTable(inlineFrame)

    // 2. Mobile dark-mode fullscreen modal suppresses warm spinner, lifts 2000px cap inside host ScrollArea, scrolls vertically to bottom, and keeps wide table contained
    await page.evaluate(() => {
      ;(window as unknown as { __alookFsSpinnerCount?: number; __alookFsObs?: MutationObserver }).__alookFsSpinnerCount = 0
      const obs = new MutationObserver(() => {
        const modal = document.querySelector('[data-message-block-fullscreen="html"]')
        if (modal?.querySelector('[role="status"][aria-label="Loading preview…"]')) {
          ;(window as unknown as { __alookFsSpinnerCount: number }).__alookFsSpinnerCount += 1
        }
      })
      obs.observe(document.body, { childList: true, subtree: true })
      ;(window as unknown as { __alookFsObs?: MutationObserver }).__alookFsObs = obs
    })
    await previewRoot.getByRole("button", { name: "View fullscreen" }).click({ force: true })
    const fullscreenModal = page.locator('[data-message-block-fullscreen="html"]')
    await expect(fullscreenModal).toBeVisible({ timeout: 10_000 })
    const fullscreenFrame = fullscreenModal.locator("iframe").contentFrame()
    await assertContainedWideTable(fullscreenFrame)

    const scrollStats = await fullscreenModal.evaluate(async (modal) => {
      const obs = (window as unknown as { __alookFsObs?: MutationObserver }).__alookFsObs
      obs?.disconnect()
      const viewport = modal.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!
      const iframe = modal.querySelector<HTMLIFrameElement>("iframe")!
      const toolbar = modal.querySelector<HTMLElement>('[role="toolbar"]')!
      await Promise.allSettled(toolbar.getAnimations({ subtree: true }).map((anim) => anim.finished))
      const toolbarTopBefore = Math.round(toolbar.getBoundingClientRect().top)
      const maxScroll = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
      viewport.scrollTop = maxScroll
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      const toolbarTopAfter = Math.round(toolbar.getBoundingClientRect().top)
      return {
        spinnerCount: (window as unknown as { __alookFsSpinnerCount?: number }).__alookFsSpinnerCount ?? 0,
        iframeHeight: parseFloat(iframe.style.height || "0"),
        scrollHeight: viewport.scrollHeight,
        clientHeight: viewport.clientHeight,
        scrollTop: viewport.scrollTop,
        toolbarTopBefore,
        toolbarTopAfter,
      }
    })
    expect(scrollStats.spinnerCount).toBe(0)
    expect(scrollStats.iframeHeight).toBeGreaterThan(2000)
    expect(scrollStats.scrollHeight).toBeGreaterThan(2000)
    expect(scrollStats.scrollTop).toBeGreaterThan(1000)
    expect(scrollStats.toolbarTopAfter).toBe(scrollStats.toolbarTopBefore)
    await expect(fullscreenFrame.locator("#doc-footer")).toBeVisible({ timeout: 5_000 })

    // 3. Widening to desktop restores native display: table without horizontal overflow clamp
    await page.setViewportSize(DESKTOP_VIEWPORT)
    await expect(fullscreenFrame.locator("#wide-table")).not.toHaveAttribute("data-alook-overflow-x", "table", { timeout: 10_000 })
    await expect.poll(async () => fullscreenFrame.locator("#wide-table").evaluate((el) => getComputedStyle(el).display)).toBe("table")
  })

  test("desktop secondary Home routes lazy-load cleanly and directional channel switches settle without stuck motion (#1794)", async ({ caseActors }) => {
    test.setTimeout(90_000)
    const actors = await caseActors(["alice"])
    const { seedServer, seedChannel, seedMessage } = actors.seed

    const serverId = await seedServer("alice", `RouteFlow ${Date.now().toString(36)}`)
    const chAlpha = await seedChannel("alice", serverId, "alpha-flow")
    const chBeta = await seedChannel("alice", serverId, "beta-flow")
    await seedMessage("alice", chAlpha, "Alpha continuity anchor message")
    await seedMessage("alice", chBeta, "Beta continuity anchor message")

    const { page } = await actors.asUser("alice")
    const pageErrors: string[] = []
    page.on("pageerror", (err) => pageErrors.push(err.message))
    await page.setViewportSize(DESKTOP_VIEWPORT)

    // 1. Walk all lazy-split Home secondary routes via sidebar links
    await gotoAfterUserWsAuth(page, "/c/me")
    await ignoreNextDevToolsPointerCapture(page)
    await expect(page).toHaveURL(/\/c\/me\/bots$/, { timeout: 15_000 })
    await expect(page.getByRole("heading", { name: /Connect a machine first|No bots yet|My Bots/ }).first()).toBeVisible({ timeout: 15_000 })

    await page.getByRole("link", { name: "Friends", exact: true }).first().click()
    await expect(page).toHaveURL(/\/c\/me\/friends$/, { timeout: 15_000 })
    await expect(page.getByRole("textbox", { name: "Search friends" })).toBeVisible({ timeout: 15_000 })

    await page.getByRole("link", { name: "Machines", exact: true }).first().click()
    await expect(page).toHaveURL(/\/c\/me\/machines$/, { timeout: 15_000 })
    await expect(page.getByRole("heading", { name: /No machines yet|Machines/ }).first()).toBeVisible({ timeout: 15_000 })

    await page.getByRole("link", { name: "Schedule", exact: true }).first().click()
    await expect(page).toHaveURL(/\/c\/me\/schedule$/, { timeout: 15_000 })
    await expect(page.getByRole("tablist", { name: "Schedule view" })).toBeVisible({ timeout: 15_000 })

    await page.getByRole("link", { name: "Privacy", exact: true }).first().click()
    await expect(page).toHaveURL(/\/c\/me\/privacy$/, { timeout: 15_000 })
    await expect(page.getByRole("heading", { name: /^Privacy$/ }).first()).toBeVisible({ timeout: 15_000 })

    // 2. Switch channels forward and backward and verify content swaps cleanly and motion settles
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${chAlpha}`)
    await ignoreNextDevToolsPointerCapture(page)
    await expect(page.getByTestId(tid.messageScroller)).toContainText("Alpha continuity anchor message", { timeout: 15_000 })

    await page.getByRole("link", { name: "beta-flow" }).first().click()
    await expect(page).toHaveURL(new RegExp(`/${chBeta}$`), { timeout: 15_000 })
    await expect(page.getByTestId(tid.messageScroller)).toContainText("Beta continuity anchor message", { timeout: 15_000 })

    await page.getByRole("link", { name: "alpha-flow" }).first().click()
    await expect(page).toHaveURL(new RegExp(`/${chAlpha}$`), { timeout: 15_000 })
    await expect(page.getByTestId(tid.messageScroller)).toContainText("Alpha continuity anchor message", { timeout: 15_000 })

    // Main content surface must settle at full opacity with no lingering transform
    await expect.poll(async () => page.evaluate(() => {
      const main = document.getElementById("community-main-content")
      if (!main) return null
      const style = getComputedStyle(main)
      return { opacity: Number(style.opacity), transform: style.transform }
    }), { timeout: 5_000 }).toEqual({ opacity: 1, transform: "none" })

    expect(pageErrors).toEqual([])
  })

  test("mobile 44px touch targets meet layout contract and WS offline outage shows Connection lost and recovers live delivery (#1786, #1790)", async ({ caseActors }) => {
    test.setTimeout(120_000)
    const actors = await caseActors(["alice", "bob"])
    const { seedServer, seedJoinServer, seedChannel, seedMessage } = actors.seed

    const serverId = await seedServer("alice", `TouchWs ${Date.now().toString(36)}`)
    await seedJoinServer("alice", "bob", serverId)
    const channelId = await seedChannel("alice", serverId, "touch-ws")
    await seedMessage("bob", channelId, "Baseline message before offline outage")

    const { page, context } = await actors.asUser("alice")
    actors.onCleanup(() => context.setOffline(false))

    // 1. Mobile viewport touch-target height check (#1786: >= 44px on Back & sidebar server header trigger)
    await page.setViewportSize(MOBILE_VIEWPORT)
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)
    await ignoreNextDevToolsPointerCapture(page)

    const backBtn = page.getByRole("button", { name: "Back" }).first()
    await expect(backBtn).toBeVisible({ timeout: 15_000 })
    const backBox = await backBtn.boundingBox()
    expect(backBox).not.toBeNull()
    expectMinTouchTarget(backBox!.height)
    expectMinTouchTarget(backBox!.width)

    await backBtn.click()
    const serverHeaderBtn = page.getByRole("button", { name: /TouchWs/ }).first()
    await expect(serverHeaderBtn).toBeVisible({ timeout: 10_000 })
    const serverHeaderBox = await serverHeaderBtn.boundingBox()
    expect(serverHeaderBox).not.toBeNull()
    expectMinTouchTarget(serverHeaderBox!.height)

    // 2. Real WS offline -> Connection lost banner -> reconnect -> live delivery resumes (#1790)
    await page.setViewportSize(DESKTOP_VIEWPORT)
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)
    await ignoreNextDevToolsPointerCapture(page)
    await expect(page.getByTestId(tid.messageScroller)).toContainText("Baseline message before offline outage", { timeout: 15_000 })

    // Drop network cleanly; after COMMUNITY_WS_FAILED_AFTER_MS (30s), Connection lost overlay mounts
    await context.setOffline(true)
    const reconnectOverlay = page.getByTestId(tid.wsReconnectOverlay)
    await expect(reconnectOverlay).toBeVisible({ timeout: 45_000 })
    await expect(reconnectOverlay).toHaveAttribute("data-ws-status", "failed")
    await expect(reconnectOverlay).toContainText("Connection lost")
    // Existing messages remain readable while offline
    await expect(page.getByTestId(tid.messageScroller)).toContainText("Baseline message before offline outage")

    // Restore network -> browser online event auto-reconnects WS and dismisses the banner (#1790)
    await context.setOffline(false)
    await expect(reconnectOverlay).toBeHidden({ timeout: 20_000 })

    const postRecoveryText = `Recovered live message ${Date.now().toString(36)}`
    await seedMessage("bob", channelId, postRecoveryText)
    await expect(page.getByTestId(tid.messageScroller)).toContainText(postRecoveryText, { timeout: 20_000 })
  })

  test("Alook Docs: Bot uploads Markdown Doc, human reads editorial view (0 cover fetches, 0 iframe), edits with Tiptap, resolves 409 ETag conflict, shares public SSR page, and verifies mobile layout", async ({ caseActors, caseResources, browser }) => {
    test.setTimeout(180_000)
    const actors = await caseActors(["alice"])
    const { seedServer, seedChannel } = actors.seed
    const { headersFor, jsonRequest, pairMachine, createBot, joinBotToServer } = await prepareCase(actors, caseResources)

    const suffix = Date.now().toString(36)
    const serverName = `DocsSrv ${suffix}`
    const serverId = await seedServer("alice", serverName)
    const channelId = await seedChannel("alice", serverId, "docs-review")
    const { servers } = await jsonRequest<{ servers: Array<{ id: string; name: string; discriminator: string }> }>(
      "alice",
      "/api/community/servers",
    )
    const server = servers.find((candidate) => candidate.id === serverId)
    expect(server).toBeTruthy()
    const channelRef = `/${server!.name}#${server!.discriminator}/docs-review`

    const { credential, machineId } = await pairMachine()
    const onlineMachine = connectMachine(credential, caseResources, {
      machineId,
      headers: headersFor("alice"),
    })
    await onlineMachine.opened
    const botId = await createBot(machineId, `DocsBot ${suffix}`)
    const runnerKey = await enrollBot(credential, botId)
    await joinBotToServer(runnerKey, botId, serverId)

    const initialMarkdown = [
      "# Editorial Launch Spec",
      "",
      "Plain Markdown stored directly in R2 with atomic ETag locking.",
      "",
      "> [!NOTE]",
      "> Zero Durable Objects and zero Tiptap bundle on Read mode.",
      "",
      "## Architecture",
      "",
      "```bash",
      "alook page upload --file spec.md",
      "```",
      "",
      "## Performance Budget",
      "",
      "| Mode | Target |",
      "| --- | --- |",
      "| Read | < 500ms |",
      "| Edit | Lazy Tiptap |",
      "",
      "## Rollout",
      "",
      "- [x] Direct R2 storage",
      "- [ ] V2 diff drawer",
      "",
    ].join("\n")

    const form = new FormData()
    form.append("file", new Blob([initialMarkdown], { type: "text/markdown" }), "spec.md")
    const uploadRes = await fetch(`${WEB_URL}/api/community/channels/resolve/attachments`, {
      method: "POST",
      headers: { Authorization: `Bearer ${runnerKey}`, Origin: WEB_URL },
      body: form,
    })
    expect(uploadRes.status).toBeLessThan(300)
    const uploaded = (await uploadRes.json()) as { id: string }

    const createRes = await fetch(`${WEB_URL}/api/community/pages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${runnerKey}`,
        "Content-Type": "application/json",
        Origin: WEB_URL,
      },
      body: JSON.stringify({
        archiveAttachmentId: uploaded.id,
        type: "docs",
        title: "Editorial Launch Spec",
      }),
    })
    expect(createRes.status).toBe(201)
    const createdDoc = (await createRes.json()) as { id: string; type: string; title: string; excerpt?: string }
    expect(createdDoc.type).toBe("docs")
    expect(createdDoc.excerpt).toContain("Plain Markdown stored directly in R2")

    const sendRes = await fetch(`${WEB_URL}/api/community/channels/resolve/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${runnerKey}`,
        "Content-Type": "application/json",
        Origin: WEB_URL,
      },
      body: JSON.stringify({
        channel: channelRef,
        content: { text: "Please review this editorial doc." },
        attachments: [],
        page: { id: createdDoc.id },
        seenUpToSeq: 0,
        nonce: `docs-e2e:${crypto.randomUUID()}`,
      }),
    })
    expect(sendRes.status).toBe(200)

    const { page } = await actors.asUser("alice")
    const coverRequests: string[] = []
    page.on("request", (req) => {
      if (req.url().includes(`/api/community/pages/${createdDoc.id}/cover`)) {
        coverRequests.push(req.url())
      }
    })

    await page.setViewportSize(DESKTOP_VIEWPORT)
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)
    await ignoreNextDevToolsPointerCapture(page)

    const card = page.getByTestId(tid.openArtifactCard(createdDoc.id))
    await expect(card).toBeVisible({ timeout: 20_000 })
    await expect(card.getByTestId(tid.docCardExcerpt)).toContainText("Plain Markdown stored directly in R2")
    expect(coverRequests).toEqual([])

    // Hover prefetch + open in Read mode (zero iframe, zero Tiptap editor mounted)
    await card.hover()
    await page.waitForTimeout(120)
    await card.click()

    const reader = page.getByTestId(tid.docReader)
    await expect(reader).toBeVisible({ timeout: 15_000 })
    await expect(reader).toContainText("Zero Durable Objects and zero Tiptap bundle on Read mode.")
    await expect(page.getByTestId(tid.openArtifactFrame)).toHaveCount(0)
    await expect(page.getByTestId(tid.docEditor)).toHaveCount(0)
    await expect(page.getByTestId(tid.docTocTrigger)).toBeVisible()

    // Click Edit -> lazy Tiptap mounts on the same paper geometry -> save -> verify persistence across reload
    await page.getByTestId(tid.docEditButton).click()
    const titleInput = page.getByTestId(tid.docTitleInput)
    await expect(titleInput).toBeVisible({ timeout: 15_000 })
    await titleInput.fill("Editorial Launch Spec v2")
    const proseMirror = page.getByTestId(tid.docEditor).locator(".ProseMirror")
    await proseMirror.click()
    await page.keyboard.press("Meta+End").catch(() => undefined)
    await page.keyboard.type("\nHuman edited line in Tiptap.")
    await page.getByTestId(tid.docSaveButton).click()

    await expect(page.getByTestId(tid.docReader)).toContainText("Editorial Launch Spec v2", { timeout: 15_000 })
    await expect(page.getByTestId(tid.docReader)).toContainText("Human edited line in Tiptap.")
    await expect(page.getByTestId(tid.docReader).locator("h1")).toHaveText(["Editorial Launch Spec v2"])

    // Reload and verify persisted Markdown from R2
    await page.reload()
    await expect(page.getByTestId(tid.openArtifactCard(createdDoc.id))).toBeVisible({ timeout: 20_000 })
    await page.getByTestId(tid.openArtifactCard(createdDoc.id)).click()
    await expect(page.getByTestId(tid.docReader)).toContainText("Editorial Launch Spec v2", { timeout: 15_000 })

    // ETag conflict recovery: enter Edit while Bot updates Doc concurrently
    await page.getByTestId(tid.docEditButton).click()
    await expect(page.getByTestId(tid.docTitleInput)).toBeVisible({ timeout: 15_000 })
    const botReadRes = await fetch(`${WEB_URL}/api/community/pages/${createdDoc.id}/doc`, {
      headers: { Authorization: `Bearer ${runnerKey}`, Origin: WEB_URL },
    })
    expect(botReadRes.status).toBe(200)
    const botRead = (await botReadRes.json()) as { etag: string }
    const botWriteRes = await fetch(`${WEB_URL}/api/community/pages/${createdDoc.id}/doc`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${runnerKey}`,
        "Content-Type": "application/json",
        Origin: WEB_URL,
      },
      body: JSON.stringify({
        title: "Bot Concurrent Revision",
        markdown: "# Bot Concurrent Revision\n\nUpdated by bot while human edited.\n",
        ifMatch: botRead.etag,
      }),
    })
    expect(botWriteRes.status).toBe(200)

    await page.getByTestId(tid.docTitleInput).fill("Human Wins After Conflict")
    await page.getByTestId(tid.docSaveButton).click()
    const conflictBanner = page.getByTestId(tid.docConflictBanner)
    await expect(conflictBanner).toBeVisible({ timeout: 15_000 })
    await conflictBanner.getByRole("button", { name: "Overwrite with mine" }).click()
    await expect(page.getByTestId(tid.docReader)).toContainText("Human Wins After Conflict", { timeout: 15_000 })

    // Public Share -> zero-hydration editorial SSR -> disable share -> 404 unavailable
    await page.getByTestId(tid.openArtifactShareTrigger).click()
    const shareSwitch = page.getByTestId(tid.openArtifactShareSwitch)
    await expect(shareSwitch).toBeVisible({ timeout: 10_000 })
    await shareSwitch.click()
    const shareUrlEl = page.getByTestId(tid.openArtifactShareUrl)
    await expect(shareUrlEl).toBeVisible({ timeout: 10_000 })
    const shareUrl = (await shareUrlEl.textContent())?.trim() ?? ""
    expect(shareUrl).toContain("/p/")

    const publicContext = await browser.newContext({ viewport: DESKTOP_VIEWPORT })
    try {
      const publicPage = await publicContext.newPage()
      const publicRes = await publicPage.goto(shareUrl, { waitUntil: "domcontentloaded" })
      expect(publicRes?.status()).toBe(200)
      await expect(publicPage.getByTestId(tid.publicDocArticle)).toContainText("Human Wins After Conflict")
      await expect(publicPage.getByTestId(tid.publicDocArticle).locator("h1")).toHaveText(["Human Wins After Conflict"])
      await expect(publicPage.locator("iframe")).toHaveCount(0)

      // Turn off sharing -> verify 404 unavailable
      await shareSwitch.click()
      await expect(shareUrlEl).toBeHidden({ timeout: 10_000 })
      const revokedRes = await publicPage.goto(shareUrl, { waitUntil: "domcontentloaded" })
      expect(revokedRes?.status()).toBe(404)
      await expect(publicPage.getByTestId(tid.publicPageUnavailable)).toBeVisible()
    } finally {
      await publicContext.close()
    }

    // Close share popover and verify Mobile 390x844 layout & touch target
    await page.keyboard.press("Escape")
    await expect(shareSwitch).toBeHidden({ timeout: 10_000 })
    await page.setViewportSize(MOBILE_VIEWPORT)
    await expect(page.getByTestId(tid.docReader)).toBeVisible()
    await expect.poll(
      () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
      { timeout: 10_000 },
    ).toBeLessThanOrEqual(1)
    const editMetrics = await page.getByTestId(tid.docEditButton).evaluate((element) => {
      const box = element.getBoundingClientRect()
      const after = getComputedStyle(element, "::after")
      const active = after.content !== "none" && after.content !== "normal"
      const parsePx = (value: string) => (value.endsWith("px") ? parseFloat(value) : 0)
      const top = active ? parsePx(after.top) : 0
      const bottom = active ? parsePx(after.bottom) : 0
      return {
        visualHeight: box.height,
        touchHeight: box.height - top - bottom,
      }
    })
    expect(editMetrics.visualHeight).toBeCloseTo(32, 2)
    expectMinTouchTarget(editMetrics.touchHeight)
  })

  test("inline HTML preview works across initial render, retry, and warm remount while blocking top-level navigation and unsafe chat links", async ({ caseActors }) => {
    test.setTimeout(90_000)
    const actors = await caseActors(["alice"])
    const { seedServer, seedChannel, seedMessage } = actors.seed

    const serverId = await seedServer("alice", `PreviewIso ${Date.now().toString(36)}`)
    const channelId = await seedChannel("alice", serverId, "preview-isolation")
    const secondChannelId = await seedChannel("alice", serverId, "preview-switch-target")
    await seedMessage("alice", secondChannelId, "Switch target anchor")

    const { page } = await actors.asUser("alice")
    await page.setViewportSize(DESKTOP_VIEWPORT)
    const channelUrl = `/c/channels/${serverId}/${channelId}`
    const secondChannelUrl = `/c/channels/${serverId}/${secondChannelId}`

    await gotoAfterUserWsAuth(page, channelUrl)
    await ignoreNextDevToolsPointerCapture(page)

    const previewHtml = [
      "<!doctype html>",
      "<html><body style='margin:0;padding:16px;font-family:sans-serif'>",
      "<p id='probe'>Inline Preview Probe Ready</p>",
      "</body></html>",
    ].join("")

    const uploadRes = await confirmCommunityFixtureApiResponse(page.request.post(`/api/community/channels/${channelId}/attachments`, {
      headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
      multipart: {
        file: {
          name: "isolation-probe.html",
          mimeType: "text/html",
          buffer: Buffer.from(previewHtml),
        },
      },
    }))
    expect(uploadRes.status()).toBe(200)
    const { id: attachmentId } = (await uploadRes.json()) as { id: string }

    const attachmentPath = `/api/community/channels/${channelId}/attachments/${attachmentId}`
    const previewTokenPath = `${attachmentPath}/preview-token`
    let previewTokenCalls = 0
    let attachmentDownloadCalls = 0
    const onRequest = (req: import("@playwright/test").Request) => {
      const pathname = new URL(req.url()).pathname
      if (req.method() === "POST" && pathname === previewTokenPath) previewTokenCalls += 1
      if (req.method() === "GET" && pathname === attachmentPath) attachmentDownloadCalls += 1
    }
    page.on("request", onRequest)

    const initialSandboxResPromise = page.waitForResponse(
      (res) => {
        const parsed = new URL(res.url())
        return parsed.hostname === "preview.alook.page.localhost" && parsed.pathname === "/_sandbox"
      },
      { timeout: 20_000 },
    )

    const postRes = await confirmCommunityFixtureApiResponse(page.request.post(`/api/community/channels/${channelId}/messages`, {
      headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
      data: {
        content: [
          `[alook-html-preview](${attachmentId})`,
          "",
          `[Blocked preview link](/c/preview/channels/${channelId}/attachments/${attachmentId}?preview=html)`,
          `[Blocked sign-in link](/sign-in?redirect=%2Fc%2Fpreview%2Fchannels%2F${channelId})`,
        ].join("\n"),
        attachments: [attachmentId],
      },
    }))
    expect(postRes.status()).toBe(201)

    const initialSandboxRes = await initialSandboxResPromise
    expect(initialSandboxRes.status()).toBe(200)
    expect(initialSandboxRes.headers()["cache-control"]).toBe("private, max-age=31536000, immutable")
    const initialWireHeaders = await initialSandboxRes.request().allHeaders()
    expect(initialWireHeaders["sec-fetch-dest"]).toBe("iframe")
    expect(initialWireHeaders["sec-fetch-mode"]).toBe("navigate")
    expect(["cross-site", "same-site"]).toContain(initialWireHeaders["sec-fetch-site"])
    const initialVary = initialSandboxRes.headers()["vary"] ?? ""
    expect(initialVary).toContain("Sec-Fetch-Dest")
    expect(initialVary).toContain("Sec-Fetch-Mode")
    expect(initialVary).toContain("Sec-Fetch-Site")
    expect(initialVary).toContain("Origin")

    const previewRoot = page.getByTestId(tid.htmlPreview(attachmentId))
    await expect(previewRoot).toBeVisible({ timeout: 20_000 })
    await expect(previewRoot).toHaveAttribute("data-html-preview-status", "ready", { timeout: 20_000 })
    const iframeEl = page.getByTestId(tid.htmlPreviewFrame(attachmentId))
    const previewSrc = await iframeEl.getAttribute("src")
    expect(previewSrc).toBeTruthy()
    expect(new URL(previewSrc!).hostname).toBe("preview.alook.page.localhost")
    expect(new URL(previewSrc!).pathname).toBe("/_sandbox")
    expect(new URL(previewSrc!).origin).not.toBe(new URL(page.url()).origin)
    await expect(iframeEl.contentFrame().locator("#probe")).toHaveText("Inline Preview Probe Ready", { timeout: 10_000 })
    expect(previewTokenCalls).toBe(0)
    expect(attachmentDownloadCalls).toBe(1)

    const blockedPreviewLink = page.locator('[data-message-blocked-link="true"]', { hasText: "Blocked preview link" })
    const blockedSignInLink = page.locator('[data-message-blocked-link="true"]', { hasText: "Blocked sign-in link" })
    await expect(blockedPreviewLink).toBeVisible()
    await expect(blockedSignInLink).toBeVisible()
    expect(await page.locator(`a[href*="/c/preview/"]`).count()).toBe(0)
    expect(await page.locator(`a[href*="/sign-in"]`).count()).toBe(0)
    await blockedPreviewLink.click()
    expect(new URL(page.url()).pathname).toBe(channelUrl)

    // Warm switch back hits local IDB cache with 0 attachment refetches and 0 /preview-token calls
    await gotoAfterUserWsAuth(page, secondChannelUrl)
    await expect(page.getByTestId(tid.messageScroller)).toContainText("Switch target anchor", { timeout: 15_000 })
    attachmentDownloadCalls = 0
    previewTokenCalls = 0
    await gotoAfterUserWsAuth(page, channelUrl)
    await expect(page.getByTestId(tid.htmlPreview(attachmentId)))
      .toHaveAttribute("data-html-preview-status", "ready", { timeout: 20_000 })
    await expect(page.getByTestId(tid.htmlPreviewFrame(attachmentId)).contentFrame().locator("#probe"))
      .toHaveText("Inline Preview Probe Ready", { timeout: 10_000 })
    expect(attachmentDownloadCalls).toBe(0)
    expect(previewTokenCalls).toBe(0)
    page.off("request", onRequest)

    // Retry path: upload a fresh uncached HTML attachment, fail first fetch, then click Retry and confirm recovery
    const retryUploadRes = await confirmCommunityFixtureApiResponse(
      page.request.post(`/api/community/channels/${channelId}/attachments`, {
        headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
        multipart: {
          file: {
            name: "retry-probe.html",
            mimeType: "text/html",
            buffer: Buffer.from(previewHtml),
          },
        },
      }),
    )
    expect(retryUploadRes.status()).toBe(200)
    const { id: retryAttachmentId } = (await retryUploadRes.json()) as { id: string }
    let failOnce = true
    await page.route(`**/api/community/channels/${channelId}/attachments/${retryAttachmentId}`, async (route) => {
      if (failOnce) {
        failOnce = false
        await route.fulfill({
          status: 502,
          contentType: "application/json",
          body: JSON.stringify({ error: "storage unavailable" }),
        })
        return
      }
      await route.continue()
    })
    const retryPostRes = await confirmCommunityFixtureApiResponse(
      page.request.post(`/api/community/channels/${channelId}/messages`, {
        headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
        data: {
          content: `[alook-html-preview](${retryAttachmentId})`,
          attachments: [retryAttachmentId],
        },
      }),
    )
    expect(retryPostRes.status()).toBe(201)
    const retryButton = page
      .getByTestId(tid.htmlPreview(retryAttachmentId))
      .getByRole("button", { name: "Retry", exact: true })
    await expect(retryButton).toBeVisible({ timeout: 20_000 })
    await retryButton.click()
    await expect(page.getByTestId(tid.htmlPreview(retryAttachmentId)))
      .toHaveAttribute("data-html-preview-status", "ready", { timeout: 20_000 })
    await expect(page.getByTestId(tid.htmlPreviewFrame(retryAttachmentId)).contentFrame().locator("#probe"))
      .toHaveText("Inline Preview Probe Ready", { timeout: 10_000 })
    await page.unroute(`**/api/community/channels/${channelId}/attachments/${retryAttachmentId}`)

    // Upload a GenUI interactive card in the same channel and confirm warm revisit skips network refetch & spinner
    const genUiUploadRes = await confirmCommunityFixtureApiResponse(page.request.post(`/api/community/channels/${channelId}/attachments`, {
      headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
      multipart: {
        file: {
          name: "warm-probe.jsx",
          mimeType: "text/jsx",
          buffer: Buffer.from(`<Card title="Warm GenUI Probe"><Text>Cached smoothly</Text></Card>`),
        },
      },
    }))
    expect(genUiUploadRes.status()).toBe(200)
    const { id: genUiAttachmentId } = (await genUiUploadRes.json()) as { id: string }
    const genUiPostRes = await confirmCommunityFixtureApiResponse(page.request.post(`/api/community/channels/${channelId}/messages`, {
      headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
      data: {
        content: `[alook-ui](${genUiAttachmentId})`,
        attachments: [genUiAttachmentId],
      },
    }))
    expect(genUiPostRes.status()).toBe(201)
    await expect(page.locator("[data-genui-surface]", { hasText: "Warm GenUI Probe" })).toBeVisible({ timeout: 20_000 })

    // Warm remount path: switch away and back cleanly with 0 redundant GenUI fetches and 0 warm spinners
    await gotoAfterUserWsAuth(page, secondChannelUrl)
    await expect(page.getByTestId(tid.messageScroller)).toContainText("Switch target anchor", { timeout: 15_000 })
    let warmGenUiRequests = 0
    const onWarmRequest = (req: { url(): string }) => {
      if (req.url().includes(`/attachments/${genUiAttachmentId}`)) warmGenUiRequests += 1
    }
    page.on("request", onWarmRequest)
    await gotoAfterUserWsAuth(page, channelUrl)
    await expect(page.getByTestId(tid.htmlPreview(attachmentId))).toHaveAttribute("data-html-preview-status", "ready", { timeout: 20_000 })
    await expect(page.getByTestId(tid.htmlPreviewFrame(attachmentId)).contentFrame().locator("#probe")).toHaveText("Inline Preview Probe Ready", { timeout: 10_000 })
    await expect(page.locator("[data-genui-surface]", { hasText: "Warm GenUI Probe" })).toBeVisible({ timeout: 20_000 })
    page.off("request", onWarmRequest)
    expect(warmGenUiRequests).toBe(0)

    // Immediate post-warm top-level navigation to isolated preview URL must return 403 JSON
    const topLevelRes = await page.goto(previewSrc!, { waitUntil: "domcontentloaded" })
    expect(topLevelRes).not.toBeNull()
    expect(topLevelRes!.status()).toBe(403)
    expect(topLevelRes!.headers()["cache-control"]).toBe("private, no-store")
    expect(topLevelRes!.headers()["content-type"]).toContain("application/json")
    const varyHeader = topLevelRes!.headers()["vary"] ?? ""
    expect(varyHeader).toContain("Sec-Fetch-Dest")
    expect(varyHeader).toContain("Sec-Fetch-Mode")
    expect(varyHeader).toContain("Sec-Fetch-Site")
    await expect(page.locator("#probe")).toHaveCount(0)

    // Direct top-level navigation to legacy /c/preview/* must also return 403 JSON and zero HTML
    const legacyTopLevelRes = await page.goto(
      `/c/preview/channels/${channelId}/attachments/${attachmentId}?preview=html`,
      { waitUntil: "domcontentloaded" },
    )
    expect(legacyTopLevelRes).not.toBeNull()
    expect(legacyTopLevelRes!.status()).toBe(403)
    expect(legacyTopLevelRes!.headers()["cache-control"]).toBe("private, no-store")
    expect(legacyTopLevelRes!.headers()["content-type"]).toContain("application/json")
    expect(await page.textContent("body")).toContain("HTML preview must be loaded inside an iframe")
  })
})
