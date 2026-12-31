import type { Locator, Page } from "@playwright/test"
import { expect, test } from "./_fixtures/case-fixture"
import {
  composerEditable,
  gotoAfterUserWsAuth,
  ignoreNextDevToolsPointerCapture,
  installInputCapability,
  sendMessage,
} from "./_fixtures/actions"
import { tid } from "./_fixtures/testids"
import { CURRENT_COMMUNITY_FIXTURE_HEADERS } from "./_fixtures/business-contract"

const DESKTOP_VIEWPORT = { width: 1440, height: 900 }
const ANDROID_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36"

async function pickEmojiFromPicker(page: Page, query = "thumbsup"): Promise<string> {
  const picker = page.locator("em-emoji-picker").first()
  await expect(picker).toBeVisible({ timeout: 15_000 })
  const search = picker.locator('input[type="search"]').first()
  await expect(search).toBeVisible({ timeout: 10_000 })
  await search.fill(query)
  const emojiBtn = picker.locator('button[aria-label*="👍"], button:has-text("👍")').first()
  await expect(emojiBtn).toBeVisible({ timeout: 10_000 })
  await emojiBtn.click()
  return "👍"
}

async function readBackgroundAlpha(locator: Locator): Promise<{ bg: string; alpha: number }> {
  return locator.evaluate((el) => {
    const bg = getComputedStyle(el).backgroundColor.trim()
    if (!bg || bg === "transparent") return { bg, alpha: 0 }
    // Handle rgba(r, g, b, a)
    const rgba = bg.match(/^rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*\)$/i)
    if (rgba) return { bg, alpha: Number(rgba[1]) }
    // Handle modern CSS color spaces with optional `/ alpha`: rgb(... / a), oklch(... / a), lab(... / a), color(... / a)
    const slash = bg.match(/\/\s*([\d.]+%?)\s*\)$/)
    if (slash) {
      const raw = slash[1]!
      return { bg, alpha: raw.endsWith("%") ? Number(raw.slice(0, -1)) / 100 : Number(raw) }
    }
    return { bg, alpha: 1 }
  })
}

test.describe("Slice 1: chat, thread, composer popups, and dark floating surfaces", () => {
  test("thread split panel reply jump, pin/mark menu actions, and reactions work across channel, thread, and DM", async ({ caseActors }) => {
    test.setTimeout(120_000)
    const actors = await caseActors(["alice", "bob"])
    const { seedServer, seedJoinServer, seedChannel, seedMessage, seedThread, seedDm } = actors.seed

    const serverId = await seedServer("alice", `Chat Sweep ${Date.now()}`)
    await seedJoinServer("alice", "bob", serverId)
    const channelId = await seedChannel("alice", serverId, "chat-sweep")
    const openerId = await seedMessage("alice", channelId, "Thread opener anchor for sweep")
    const threadId = await seedThread("alice", openerId, "Reply jump thread")

    const earlyThreadMsgId = await seedMessage("bob", threadId, "Early thread target message")
    for (let i = 0; i < 22; i += 1) {
      await seedMessage("bob", threadId, `Thread filler line #${i} to force scrolling`)
    }
    const threadReplyId = await seedMessage("bob", threadId, "Jumping back to early thread target", {
      replyToId: earlyThreadMsgId,
    })

    const dmId = await seedDm("alice", actors.userId("bob"))
    const dmMsgId = await seedMessage("bob", dmId, "DM reaction target message")

    const { page } = await actors.asUser("alice")
    await page.setViewportSize(DESKTOP_VIEWPORT)
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${threadId}`)
    await ignoreNextDevToolsPointerCapture(page)

    const shell = page.getByTestId(tid.threadSplit)
    const threadPane = page.getByTestId(tid.threadSplitPanel)
    await expect(shell).toHaveAttribute("data-layout", "full", { timeout: 20_000 })

    // 1. Thread reply-to jump scrolls target into view inside thread view
    const threadScroller = threadPane.getByTestId(tid.messageScroller)
    const replyRow = threadScroller.getByTestId(tid.message(threadReplyId))
    await expect(replyRow).toBeVisible({ timeout: 15_000 })
    const jumpBtn = replyRow.getByRole("button", { name: /Show original message/ })
    await expect(jumpBtn).toBeVisible()
    await jumpBtn.click()
    await expect(threadScroller.getByTestId(tid.message(earlyThreadMsgId))).toBeInViewport({ timeout: 10_000 })

    // 2. Add & toggle reaction inside Thread
    const targetThreadRow = threadScroller.getByTestId(tid.message(earlyThreadMsgId))
    await targetThreadRow.scrollIntoViewIfNeeded()
    await targetThreadRow.locator("p").first().hover()
    const threadReactBtn = targetThreadRow.getByTestId(tid.reactionAdd(earlyThreadMsgId))
    await expect(threadReactBtn).toBeVisible({ timeout: 10_000 })
    await threadReactBtn.click()
    const picked = await pickEmojiFromPicker(page, "thumbsup")
    const threadReactionChip = targetThreadRow.locator(`[data-message-reaction="${picked}"]`)
    await expect(threadReactionChip).toBeVisible({ timeout: 10_000 })
    await expect(threadReactionChip).toHaveAttribute("aria-pressed", "true")
    await expect(threadReactionChip).toContainText("1")
    await threadReactionChip.click()
    await expect(threadReactionChip).toHaveCount(0)

    // 3. Return to main channel: add reaction, persist across reload, and verify Pin/Unpin + Mark/Unmark
    await threadPane.getByRole("button", { name: "Back", exact: true }).click()
    await page.waitForURL(`/c/channels/${serverId}/${channelId}`)
    const parentScroller = page.getByTestId(tid.messageScroller)
    const openerRow = parentScroller.getByTestId(tid.message(openerId))
    await openerRow.locator("p").first().hover()
    await openerRow.getByTestId(tid.reactionAdd(openerId)).click()
    await pickEmojiFromPicker(page, "thumbsup")
    const mainReactionChip = openerRow.locator(`[data-message-reaction="${picked}"]`)
    await expect(mainReactionChip).toBeVisible({ timeout: 10_000 })
    await expect(mainReactionChip).toHaveAttribute("aria-pressed", "true")

    await openerRow.locator("p").first().hover()
    await openerRow.getByRole("button", { name: "More actions" }).click()
    await page.getByRole("menuitem", { name: "Pin Message", exact: true }).click()
    const pinnedSheet = page.getByRole("dialog", { name: "Pinned messages" })
    await expect(pinnedSheet).toBeVisible({ timeout: 10_000 })
    await expect(pinnedSheet).toContainText("Thread opener anchor for sweep")
    await pinnedSheet.getByRole("button", { name: "Close", exact: true }).click()
    await expect(pinnedSheet).toBeHidden({ timeout: 10_000 })

    await openerRow.locator("p").first().hover()
    await openerRow.getByRole("button", { name: "More actions" }).click()
    await expect(page.getByRole("menuitem", { name: "Unpin Message", exact: true })).toBeVisible({ timeout: 10_000 })
    await page.getByRole("menuitem", { name: "Unpin Message", exact: true }).click()

    await openerRow.locator("p").first().hover()
    await openerRow.getByRole("button", { name: "More actions" }).click()
    await page.getByRole("menuitem", { name: "Mark", exact: true }).click()
    await openerRow.locator("p").first().hover()
    await openerRow.getByRole("button", { name: "More actions" }).click()
    await expect(page.getByRole("menuitem", { name: "Unmark", exact: true })).toBeVisible({ timeout: 10_000 })
    await page.getByRole("menuitem", { name: "Unmark", exact: true }).click()

    // Reload and verify the main-channel reaction persisted
    await page.reload({ waitUntil: "commit" })
    const reloadedOpener = page.getByTestId(tid.messageScroller).getByTestId(tid.message(openerId))
    await expect(reloadedOpener.locator(`[data-message-reaction="${picked}"]`)).toBeVisible({ timeout: 20_000 })

    // 4. DM reaction add + toggle off
    await gotoAfterUserWsAuth(page, `/c/me/${dmId}`)
    await ignoreNextDevToolsPointerCapture(page)
    const dmRow = page.getByTestId(tid.messageScroller).getByTestId(tid.message(dmMsgId))
    await expect(dmRow).toBeVisible({ timeout: 15_000 })
    await dmRow.locator("p").first().hover()
    await dmRow.getByTestId(tid.reactionAdd(dmMsgId)).click()
    await pickEmojiFromPicker(page, "thumbsup")
    const dmReactionChip = dmRow.locator(`[data-message-reaction="${picked}"]`)
    await expect(dmReactionChip).toBeVisible({ timeout: 10_000 })
    await expect(dmReactionChip).toHaveAttribute("aria-pressed", "true")
    await dmReactionChip.click()
    await expect(dmReactionChip).toHaveCount(0)
  })

  test("selection quote serializes channel, server, and mention pills into canonical inline text (#1796)", async ({ caseActors }) => {
    test.setTimeout(90_000)
    const actors = await caseActors(["alice", "bob"])
    const { seedServer, seedJoinServer, seedChannel, seedMessage } = actors.seed

    const serverName = `QuoteRef${Date.now().toString(36)}`
    const serverId = await seedServer("alice", serverName)
    await seedJoinServer("alice", "bob", serverId)
    const channelId = await seedChannel("alice", serverId, "quote-lab")

    const { page } = await actors.asUser("alice")
    await page.setViewportSize(DESKTOP_VIEWPORT)
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)
    await ignoreNextDevToolsPointerCapture(page)

    // Discover real server discriminator and Bob's handle via authenticated API
    const serversRes = await page.request.get("/api/community/servers", {
      headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
    })
    expect(serversRes.ok()).toBe(true)
    const serversData = (await serversRes.json()) as {
      servers: Array<{ id: string; name: string; discriminator?: string }>
    }
    const serverRecord = serversData.servers.find((s) => s.id === serverId)
    expect(serverRecord?.discriminator).toBeTruthy()
    const serverRef = `/${serverRecord!.name}#${serverRecord!.discriminator}`
    const channelRef = `${serverRef}/quote-lab`

    const membersRes = await page.request.get(`/api/community/servers/${serverId}/members`, {
      headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
    })
    expect(membersRes.ok()).toBe(true)
    const membersData = (await membersRes.json()) as {
      members: Array<{ userId?: string; id?: string; name?: string; discriminator?: string; user?: { id: string; name: string; discriminator?: string } }>
    }
    const bobId = actors.userId("bob")
    const bobMember = membersData.members.find((m) => (m.userId ?? m.user?.id ?? m.id) === bobId)
    const bobName = bobMember?.name ?? bobMember?.user?.name ?? actors.userName("bob")
    const bobDisc = bobMember?.discriminator ?? bobMember?.user?.discriminator
    expect(bobDisc).toBeTruthy()
    const bobMention = `@${bobName}#${bobDisc}`

    const sourceContent = `Check ${channelRef} in ${serverRef} with ${bobMention} today`
    const sourceMsgId = await seedMessage("bob", channelId, sourceContent)

    const scroller = page.getByTestId(tid.messageScroller)
    const sourceRow = scroller.getByTestId(tid.message(sourceMsgId))
    await expect(sourceRow).toBeVisible({ timeout: 15_000 })
    // Verify the message actually rendered the canonical channel ref pill before selecting
    await expect(sourceRow.getByTestId(tid.channelRefPill(channelId))).toBeVisible({ timeout: 10_000 })

    // Select the rendered message paragraph spanning across all three pills
    await sourceRow.evaluate((row) => {
      const paragraph = row.querySelector("p") ?? row
      const range = document.createRange()
      range.selectNodeContents(paragraph)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      document.dispatchEvent(new Event("selectionchange"))
    })

    const quotePill = page.getByTestId(tid.messageSelectionQuotePill)
    await expect(quotePill).toBeVisible({ timeout: 10_000 })
    await quotePill.getByRole("button", { name: "Quote", exact: true }).click()

    // Composer inserts the quote chip and sends canonical serialized refs in the outgoing message payload
    const postPromise = page.waitForRequest((req) => (
      req.method() === "POST"
      && new URL(req.url()).pathname === `/api/community/channels/${channelId}/messages`
    ))
    await sendMessage(page, "Quoted canonical refs check")
    const postReq = await postPromise
    const payload = postReq.postDataJSON() as { content?: string }
    expect(payload.content).toContain(channelRef)
    expect(payload.content).toContain(serverRef)
    expect(payload.content).toContain(bobMention)
    expect(payload.content).toContain("Quoted canonical refs check")
  })

  test("composer mention, channel-ref, and Android attachment popups preserve editor focus (#1787)", async ({ caseActors }) => {
    test.setTimeout(90_000)
    const actors = await caseActors(["alice", "bob"])
    const { seedServer, seedJoinServer, seedChannel } = actors.seed

    const serverId = await seedServer("alice", `Composer Focus ${Date.now()}`)
    await seedJoinServer("alice", "bob", serverId)
    const channelId = await seedChannel("alice", serverId, "focus-lab")

    // 1. Desktop: mention popup + emoji picker preserve editor focus for continuous typing
    const { page } = await actors.asUser("alice")
    await page.setViewportSize(DESKTOP_VIEWPORT)
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)
    await ignoreNextDevToolsPointerCapture(page)

    const editable = composerEditable(page)
    await expect(editable).toBeVisible({ timeout: 15_000 })
    await editable.click()
    await editable.pressSequentially("Ping @")
    const bobLabel = actors.userName("bob")
    const mentionOption = page.getByRole("option", { name: new RegExp(bobLabel, "i") }).first()
    await expect(mentionOption).toBeVisible({ timeout: 10_000 })
    await page.keyboard.press("Enter")
    await expect(editable).toBeFocused()
    await page.keyboard.type("and ")
    await expect(editable).toContainText("and")

    // Trigger / channel-ref suggestion popup, select via Enter, and verify continuous typing stays focused
    await page.keyboard.type("in /focus")
    const channelOption = page.getByRole("option", { name: /focus-lab/i }).first()
    await expect(channelOption).toBeVisible({ timeout: 10_000 })
    await page.keyboard.press("Enter")
    await expect(editable).toBeFocused({ timeout: 5_000 })
    await page.keyboard.type("ready")
    await expect(editable).toContainText("ready")

    // 2. Android mobile UA: tapping attachment menu keeps composer editable focused (#1787)
    const { page: androidPage } = await actors.asUser("alice", {
      userAgent: ANDROID_UA,
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    })
    await installInputCapability(androidPage, false)
    await gotoAfterUserWsAuth(androidPage, `/c/channels/${serverId}/${channelId}`)
    await ignoreNextDevToolsPointerCapture(androidPage)

    const androidEditable = composerEditable(androidPage)
    await expect(androidEditable).toBeVisible({ timeout: 15_000 })
    await androidEditable.click()
    await androidEditable.pressSequentially("draft ")
    await expect(androidEditable).toBeFocused()

    await androidPage.getByTestId(tid.composerAttach).click()
    const attachMenu = androidPage.locator('[data-slot="composer-attach-menu"]')
    await expect(attachMenu).toBeVisible({ timeout: 10_000 })
    await expect(attachMenu.getByRole("menuitem", { name: "Take photo" })).toBeVisible()
    await expect(attachMenu.getByRole("menuitem", { name: "Photo library" })).toBeVisible()
    await expect(attachMenu.getByRole("menuitem", { name: "Choose files" })).toBeVisible()
    await expect(androidEditable).toBeFocused()

    await androidPage.keyboard.press("Escape")
    await expect(attachMenu).toBeHidden()
    await expect(androidEditable).toBeFocused()
    await androidPage.keyboard.type("continues")
    await expect(androidEditable).toContainText("draft continues")
  })

  test("sticky bottom scroll, ScrollControl, and dark-mode floating outline surfaces stay opaque (#1767, #1799)", async ({ caseActors }) => {
    test.setTimeout(120_000)
    const actors = await caseActors(["alice", "bob"])
    const { seedServer, seedJoinServer, seedChannel, seedMessage } = actors.seed

    const serverId = await seedServer("alice", `Dark Floating ${Date.now()}`)
    await seedJoinServer("alice", "bob", serverId)
    const channelId = await seedChannel("alice", serverId, "dark-scroll")
    for (let i = 1; i <= 55; i += 1) {
      await seedMessage("bob", channelId, `Dark mode scroll fixture message #${i} — checking sticky bottom and opaque pill surface`)
    }

    const { page } = await actors.asUser("alice")
    await page.setViewportSize(DESKTOP_VIEWPORT)
    await page.emulateMedia({ colorScheme: "dark" })
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)
    await ignoreNextDevToolsPointerCapture(page)
    await expect(page.locator("html")).toHaveClass(/dark/, { timeout: 10_000 })

    const scroller = page.getByTestId(tid.messageScroller)
    await expect(scroller.getByText("Dark mode scroll fixture message #55", { exact: false })).toBeVisible({ timeout: 15_000 })

    // Scroll away from bottom to reveal ScrollControl floating pill
    const scrollInfo = await scroller.evaluate((el) => {
      const target = Math.max(0, el.scrollHeight - el.clientHeight - 1400)
      el.scrollTop = target
      el.dispatchEvent(new Event("scroll"))
      return { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }
    })
    expect(scrollInfo.scrollHeight - scrollInfo.clientHeight).toBeGreaterThan(500)

    const scrollBtn = page.getByTestId(tid.scrollToPresent)
    await expect(scrollBtn).toBeVisible({ timeout: 10_000 })

    // #1799 guard: floating ScrollControl outline button in dark mode must have an opaque background (alpha === 1)
    const scrollPillSurface = await readBackgroundAlpha(scrollBtn)
    expect(scrollPillSurface.alpha, `Expected opaque dark ScrollControl background, got ${scrollPillSurface.bg}`).toBeGreaterThanOrEqual(0.99)

    // Receiving a new message while scrolled up must NOT yank the viewport down.
    // Measure visible anchor offset + distanceToBottom rather than raw scrollTop so
    // an older-page prepend above the viewport (which preserves the visible anchor)
    // is never misclassified as a jump-to-bottom regression.
    const readAnchorSnapshot = () => scroller.evaluate((el) => {
      const scrollerRect = el.getBoundingClientRect()
      const rows = Array.from(el.querySelectorAll<HTMLElement>("[data-msg-id]"))
      const visible = rows.find((row) => {
        const rect = row.getBoundingClientRect()
        return rect.height > 0 && rect.bottom > scrollerRect.top + 1 && rect.top < scrollerRect.bottom - 1
      })
      const visibleRect = visible?.getBoundingClientRect()
      return {
        anchorId: visible?.dataset.msgId ?? null,
        anchorOffset: visibleRect ? visibleRect.top - scrollerRect.top : null,
        scrollHeight: el.scrollHeight,
        distanceToBottom: Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight),
      }
    })
    const beforeLive = await readAnchorSnapshot()
    expect(beforeLive.anchorId).not.toBeNull()
    expect(beforeLive.distanceToBottom).toBeGreaterThan(500)
    const liveAwayText = `Live message while scrolled up ${Date.now()}`
    await seedMessage("bob", channelId, liveAwayText)
    await expect.poll(async () => scroller.evaluate((el) => el.scrollHeight), { timeout: 10_000 })
      .toBeGreaterThan(beforeLive.scrollHeight)
    await expect(scrollBtn).toBeVisible()
    const afterLive = await scroller.evaluate((el, anchorId) => {
      const scrollerRect = el.getBoundingClientRect()
      const row = el.querySelector<HTMLElement>(`[data-msg-id="${anchorId}"]`)
      const rect = row?.getBoundingClientRect()
      return {
        anchorOffset: rect ? rect.top - scrollerRect.top : null,
        distanceToBottom: Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight),
      }
    }, beforeLive.anchorId!)
    expect(afterLive.anchorOffset).not.toBeNull()
    expect(Math.abs(afterLive.anchorOffset! - beforeLive.anchorOffset!)).toBeLessThanOrEqual(2)
    expect(afterLive.distanceToBottom).toBeGreaterThan(500)

    // Clicking ScrollControl jumps cleanly to the live bottom
    await scrollBtn.click()
    await expect(scroller.getByText(liveAwayText, { exact: false })).toBeVisible({ timeout: 15_000 })
    await expect.poll(async () => scroller.evaluate((el) => Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight)))
      .toBeLessThanOrEqual(4)

    // When attached at bottom, a newly arriving message keeps the user pinned at bottom
    const liveStickyText = `Live sticky follow message ${Date.now()}`
    await seedMessage("bob", channelId, liveStickyText)
    await expect(scroller.getByText(liveStickyText, { exact: false })).toBeInViewport({ timeout: 15_000 })
    await expect.poll(async () => scroller.evaluate((el) => Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight)))
      .toBeLessThanOrEqual(4)

    // Verify outline buttons in Settings (e.g. Appearance / Storage) stay opaque in Dark Mode (#1799)
    await page.getByTestId(tid.userSettingsOpen).click()
    const settingsShell = page.getByTestId(tid.settingsShell)
    await expect(settingsShell).toBeVisible({ timeout: 10_000 })
    await page.getByTestId(tid.settingsTab("advanced")).click()
    const outlineButtons = settingsShell.locator('button[data-variant="outline"]:visible')
    await expect(outlineButtons.first()).toBeVisible({ timeout: 10_000 })
    const outlineCount = await outlineButtons.count()
    for (let i = 0; i < Math.min(outlineCount, 5); i += 1) {
      const surface = await readBackgroundAlpha(outlineButtons.nth(i))
      expect(surface.alpha, `Expected opaque dark outline button #${i}, got ${surface.bg}`).toBeGreaterThanOrEqual(0.99)
    }
    await page.getByTestId(tid.settingsClose).click()
    await expect(settingsShell).toBeHidden()
  })
})
