import { expect, test } from "./_fixtures/case-fixture"
import { composerEditable } from "./_fixtures/actions"
import { waitForCommittedGeometry } from "./_fixtures/message-scroll-characterization"

import { tid } from "./_fixtures/testids"
import type { CaseActors } from "./_fixtures/case-fixture"

const THREAD_PANEL_MIN_WIDTH = 360
const THREAD_PANEL_MAX_WIDTH = 800

async function resizeThreadPanel(page: import("@playwright/test").Page, targetWidth: number) {
  const divider = page.getByRole("separator", { name: "Resize thread panel" })
  const thread = page.getByTestId(tid.threadSplitPanel)
  const [dividerBox, threadBox] = await Promise.all([
    divider.boundingBox(),
    thread.boundingBox(),
  ])
  if (!dividerBox || !threadBox) throw new Error("Thread split geometry is unavailable")

  const y = dividerBox.y + dividerBox.height / 2
  await page.mouse.move(dividerBox.x + dividerBox.width / 2, y)
  await page.mouse.down()
  await page.mouse.move(threadBox.x + threadBox.width - targetWidth, y, { steps: 8 })
  await page.mouse.up()
}

test.describe("desktop thread split view", () => {
  async function prepareCase1(actors: CaseActors) {
    const { seedChannel, seedForumThread, seedMessage, seedServer, seedThread } = actors.seed
    const serverId: string = await seedServer("alice", `Split view ${Date.now()}`)
    const textChannelId: string = await seedChannel("alice", serverId, "split-parent")
    const parentBody: string = `parent opener ${Date.now()}`
    const openerId = await seedMessage("alice", textChannelId, parentBody)
    const threadId: string = await seedThread("alice", openerId, "Focused thread")
    const threadBody: string = `thread reply ${Date.now()}`
    await seedMessage("alice", threadId, threadBody)
    const forumId: string = await seedChannel("alice", serverId, "split-forum", "forum")
    const forumTitle: string = `Forum post ${Date.now()}`
    const forumPostId: string = await seedForumThread("alice", forumId, forumTitle, "Forum reply")
    return { serverId, textChannelId, threadId, forumId, forumPostId, parentBody, threadBody, forumTitle }
  }

  test("resizes the thread panel within limits and restores the user layout", async ({ caseActors }) => {
    const actors = await caseActors(["alice"])
    const { asUser } = actors
    const { serverId, textChannelId, threadId, parentBody, threadBody } = await prepareCase1(actors)

    const { page } = await asUser("alice")
    await page.setViewportSize({ width: 1600, height: 900 })
    await page.goto(`/c/channels/${serverId}/${threadId}`)

    const shell = page.getByTestId(tid.threadSplit)
    const parent = page.getByTestId(tid.threadSplitParent)
    const thread = page.getByTestId(tid.threadSplitPanel)
    await expect(shell).toHaveAttribute("data-layout", "split", { timeout: 20_000 })
    await expect(page.getByRole("separator", { name: "Resize thread panel" })).toBeVisible()
    const layoutWidth = Math.round(
      (await shell.locator('[data-slot="resizable-panel-group"]').boundingBox())?.width ?? 0,
    )

    await resizeThreadPanel(page, 200)
    await expect.poll(async () => Math.round((await thread.boundingBox())?.width ?? 0))
      .toBe(THREAD_PANEL_MIN_WIDTH)
    await expect(parent.getByText(parentBody, { exact: false })).toBeVisible()
    await expect(thread.getByText(threadBody, { exact: false })).toBeVisible()

    await resizeThreadPanel(page, 800)
    const expectedMaxWidth = Math.min(THREAD_PANEL_MAX_WIDTH, layoutWidth - 320)
    await expect.poll(async () => Math.abs(
      Math.round((await thread.boundingBox())?.width ?? 0) - expectedMaxWidth,
    )).toBeLessThanOrEqual(1)

    await resizeThreadPanel(page, 520)
    const savedWidth = Math.round((await thread.boundingBox())?.width ?? 0)
    expect(Math.abs(savedWidth - 520)).toBeLessThanOrEqual(1)

    await page.goto(`/c/channels/${serverId}/${textChannelId}`)
    await expect(page.getByTestId(tid.threadSplitPanel)).toHaveCount(0)
    await page.goto(`/c/channels/${serverId}/${threadId}`)
    await expect(shell).toHaveAttribute("data-layout", "split", { timeout: 20_000 })
    await expect.poll(async () => Math.round((await thread.boundingBox())?.width ?? 0))
      .toBe(savedWidth)
  })

  test("keeps parent and thread live, supports fullscreen/close, and falls back below the width threshold", async ({ caseActors }, testInfo) => {
    test.setTimeout(120_000)

    const actors = await caseActors(["alice"])
    const { asUser } = actors
    const { seedMessage } = actors.seed
    const { serverId, textChannelId, threadId, parentBody, threadBody } = await prepareCase1(actors)

    const { page } = await asUser("alice")
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.goto(`/c/channels/${serverId}/${threadId}`)

    const shell = page.getByTestId(tid.threadSplit)
    const parent = page.getByTestId(tid.threadSplitParent)
    const thread = page.getByTestId(tid.threadSplitPanel)
    await expect(shell).toHaveAttribute("data-layout", "split", { timeout: 20_000 })
    await expect(parent.getByText(parentBody, { exact: false })).toBeVisible()
    await expect(thread.getByText(threadBody, { exact: false })).toBeVisible()
    await expect(thread.getByTestId(tid.threadSplitFullscreen)).toBeVisible()
    await expect(thread.getByTestId(tid.threadSplitClose)).toBeVisible()
    await expect(thread.getByRole("button", { name: "Rename" })).toHaveCount(0)
    await expect(thread.getByRole("button", { name: "Member list" })).toHaveCount(0)
    await expect(thread.getByRole("button", { name: "Channel notifications" })).toHaveCount(0)
    await expect(thread.getByRole("button", { name: "More channel options" })).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth))
      .toBe(true)
    const desktopLight = testInfo.outputPath("1280-light-split.png")
    await page.screenshot({ path: desktopLight })
    await testInfo.attach("1280-light-split", { path: desktopLight, contentType: "image/png" })

    await page.emulateMedia({ colorScheme: "dark" })
    await expect(page.locator("html")).toHaveClass(/dark/)
    const desktopDark = testInfo.outputPath("1280-dark-split.png")
    await page.screenshot({ path: desktopDark })
    await testInfo.attach("1280-dark-split", { path: desktopDark, contentType: "image/png" })
    await page.emulateMedia({ colorScheme: "light" })
    await expect(page.locator("html")).not.toHaveClass(/dark/)

    const parentLive = `parent live ${Date.now()}`
    const threadLive = `thread live ${Date.now()}`
    await seedMessage("alice", textChannelId, parentLive)
    await seedMessage("alice", threadId, threadLive)
    await expect(parent.getByText(parentLive, { exact: false })).toBeVisible({ timeout: 20_000 })
    await expect(thread.getByText(threadLive, { exact: false })).toBeVisible({ timeout: 20_000 })

    await page.getByTestId(tid.threadSplitFullscreen).click()
    await page.waitForURL(`/c/channels/${serverId}/${threadId}?threadView=full`)
    await expect(shell).toHaveAttribute("data-layout", "full")
    await expect(page.getByTestId(tid.threadSplitParent)).toHaveCount(0)
    await expect(thread.getByRole("button", { name: "Rename" })).toBeVisible()
    await expect(thread.getByRole("button", { name: "Member list" })).toBeVisible()
    await expect(thread.getByRole("button", { name: "Channel notifications" })).toBeVisible()
    await expect(thread.getByRole("button", { name: "More channel options" })).toBeVisible()

    await page.goBack()
    await expect(shell).toHaveAttribute("data-layout", "split")
    await page.getByTestId(tid.threadSplitClose).click()
    await page.waitForURL(`/c/channels/${serverId}/${textChannelId}`)

    await page.goto(`/c/channels/${serverId}/${threadId}`)
    await expect(shell).toHaveAttribute("data-layout", "split")
    await expect(page.getByTestId(tid.threadSplitPanel).getByText(parentBody, { exact: false }))
      .toBeVisible({ timeout: 20_000 })
    await page.setViewportSize({ width: 1050, height: 900 })
    await expect(shell).toHaveAttribute("data-layout", "full")
    await expect(page.getByTestId(tid.threadSplitParent)).toHaveCount(0)
    await expect(page.getByRole("separator", { name: "Resize thread panel" })).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth))
      .toBe(true)
    const narrowLight = testInfo.outputPath("1050-light-fallback.png")
    await page.screenshot({ path: narrowLight })
    await testInfo.attach("1050-light-fallback", { path: narrowLight, contentType: "image/png" })

    await page.setViewportSize({ width: 390, height: 844 })
    await expect(shell).toHaveAttribute("data-layout", "full")
    await expect(page.getByTestId(tid.threadSplitFullscreen)).toHaveCount(0)
    await expect(page.getByTestId(tid.threadSplitClose)).toHaveCount(0)
    await expect(page.getByRole("separator", { name: "Resize thread panel" })).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth))
      .toBe(true)
    const mobileLight = testInfo.outputPath("390-light-full.png")
    await page.screenshot({ path: mobileLight })
    await testInfo.attach("390-light-full", { path: mobileLight, contentType: "image/png" })

    await page.emulateMedia({ colorScheme: "dark" })
    await expect(page.locator("html")).toHaveClass(/dark/)
    const mobileDark = testInfo.outputPath("390-dark-full.png")
    await page.screenshot({ path: mobileDark })
    await testInfo.attach("390-dark-full", { path: mobileDark, contentType: "image/png" })
  })

  test("opens forum posts in the same desktop split contract", async ({ caseActors, caseResources }, testInfo) => {
    const actors = await caseActors(["alice"])
    const { asUser } = actors
    const { serverId, forumId, forumPostId, forumTitle } = await prepareCase1(actors)

    const { page } = await asUser("alice")
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.goto(`/c/channels/${serverId}/${forumId}`)
    await expect(page.getByTestId(tid.forumThreadCard(forumPostId))).toBeVisible()
    let releaseEntry!: () => void
    const entryGate = new Promise<void>((resolve) => { releaseEntry = resolve })
    caseResources.own(releaseEntry, async (captured) => { captured() })
    const entryPath = `/api/community/channels/${forumPostId}/messages`
    const entryUrl = (url: URL) => url.pathname === entryPath && url.searchParams.get("entry") === "1"
    const holdEntry = async (route: import("@playwright/test").Route) => {
      await entryGate
      await route.continue()
    }
    await page.route(entryUrl, holdEntry)
    try {
      const requested = page.waitForRequest((request) => request.method() === "GET" && entryUrl(new URL(request.url())))
      await page.getByTestId(tid.forumThreadCard(forumPostId)).click()
      await requested
      const pendingShell = page.getByTestId(tid.threadSplit)
      const pendingParent = page.getByTestId(tid.threadSplitParent)
      const pendingPost = page.getByTestId(tid.threadSplitPanel)
      await expect(pendingShell).toHaveAttribute("data-layout", "split")
      await expect(pendingParent.getByTestId(tid.forumFilterBar)).toBeVisible()
      await expect(pendingParent.getByTestId(tid.forumPostList)).toBeVisible()
      await expect(pendingParent.getByTestId(tid.forumThreadCard(forumPostId))).toBeVisible()
      await expect(pendingPost.locator("[data-message-list-skeleton]")).toBeVisible()
      const group = await pendingShell.locator('[data-slot="resizable-panel-group"]').elementHandle()
      if (!group) throw new Error("Pending split group is unavailable")
      const pendingWidth = (await pendingPost.boundingBox())?.width
      if (pendingWidth === undefined) throw new Error("Pending post geometry is unavailable")
      releaseEntry()
      await expect(pendingParent.getByTestId(tid.forumPostList)).toBeVisible()
      await expect(pendingPost.getByText("Forum reply", { exact: false })).toBeVisible()
      expect(await group.evaluate((node) => node.isConnected)).toBe(true)
      expect(Math.abs(((await pendingPost.boundingBox())?.width ?? 0) - pendingWidth)).toBeLessThanOrEqual(1)
      await group.dispose()
    } finally {
      releaseEntry()
      await page.unrouteAll({ behavior: "wait" })
    }
    await page.goto(`/c/channels/${serverId}/${forumPostId}`)

    await expect(page.getByTestId(tid.threadSplit)).toHaveAttribute("data-layout", "split", {
      timeout: 20_000,
    })
    const parent = page.getByTestId(tid.threadSplitParent)
    await expect(parent.getByTestId(tid.forumPostList)).toBeVisible()
    await expect(parent.getByTestId(tid.forumThreadTitleText(forumPostId)))
      .toHaveText(forumTitle)
    const post = page.getByTestId(tid.threadSplitPanel)
    await expect(post.getByText("Forum reply", { exact: false })).toBeVisible()
    await expect(post.getByTestId(tid.threadSplitFullscreen)).toBeVisible()
    await expect(post.getByTestId(tid.threadSplitClose)).toBeVisible()
    await expect(post.getByRole("button", { name: "Rename" })).toHaveCount(0)
    await expect(post.getByRole("button", { name: "Member list" })).toHaveCount(0)
    await expect(post.getByRole("button", { name: "Channel notifications" })).toHaveCount(0)
    await expect(post.getByRole("button", { name: "More channel options" })).toHaveCount(0)

    const forumSplit = testInfo.outputPath("1280-light-forum-split.png")
    await page.screenshot({ path: forumSplit })
    await testInfo.attach("1280-light-forum-split", { path: forumSplit, contentType: "image/png" })
  })

  test("keeps a cold parent placeholder until its own entry is readable", async ({ caseActors, caseResources }) => {
    const actors = await caseActors(["alice"])
    const { asUser } = actors
    const { serverId, forumId, forumPostId, forumTitle } = await prepareCase1(actors)

    const { page } = await asUser("alice")
    await page.setViewportSize({ width: 1280, height: 900 })
    let releaseEntry!: () => void
    const entryGate = new Promise<void>((resolve) => { releaseEntry = resolve })
    caseResources.own(releaseEntry, async (captured) => { captured() })
    const entryPath = `/api/community/channels/${forumId}/messages`
    const entryUrl = (url: URL) => url.pathname === entryPath && url.searchParams.get("entry") === "1"
    await page.route(entryUrl, async (route) => {
      await entryGate
      await route.continue()
    })
    try {
      const requested = page.waitForRequest((request) => request.method() === "GET" && entryUrl(new URL(request.url())))
      await page.goto(`/c/channels/${serverId}/${forumPostId}`)
      await requested
      const parent = page.getByTestId(tid.threadSplitParent)
      await expect(page.getByTestId(tid.threadSplit)).toHaveAttribute("data-layout", "split")
      const list = parent.getByTestId(tid.forumPostList)
      await expect(list).toBeVisible()
      await expect(list.getByText(forumTitle, { exact: true })).toHaveCount(0)
      await expect(list.locator('[data-slot="skeleton"]').first()).toBeVisible()
      releaseEntry()
      await expect(list.getByText(forumTitle, { exact: true })).toBeVisible()
      await expect(page.getByTestId(tid.threadSplitPanel).getByText("Forum reply", { exact: false }))
        .toBeVisible()
    } finally {
      releaseEntry()
      await page.unrouteAll({ behavior: "wait" })
    }
  })

  test("retains the forum scroll node and resized group across a held post switch", async ({ caseActors, caseResources }) => {
    test.setTimeout(120_000)

    const actors = await caseActors(["alice"])
    const { asUser } = actors
    const { seedForumThread } = actors.seed
    const { serverId, forumId, forumPostId } = await prepareCase1(actors)

    for (let index = 0; index < 12; index++) {
      await seedForumThread("alice", forumId, `Split filler ${index}`, `Filler reply ${index}`)
    }
    const postA = await seedForumThread("alice", forumId, "Switch post A", "Switch reply A")
    const { page } = await asUser("alice")
    await page.setViewportSize({ width: 1600, height: 900 })
    await page.goto(`/c/channels/${serverId}/${postA}`)
    const shell = page.getByTestId(tid.threadSplit)
    const parent = page.getByTestId(tid.threadSplitParent)
    const thread = page.getByTestId(tid.threadSplitPanel)
    const list = parent.getByTestId(tid.forumPostList)
    await expect(shell).toHaveAttribute("data-layout", "split", { timeout: 20_000 })
    await expect(thread.getByText("Switch reply A", { exact: false })).toBeVisible()
    await resizeThreadPanel(page, 520)
    await expect(list.locator('[data-message-list-content][data-read-position-ready="true"][aria-hidden="false"]')).toBeVisible()
    await list.evaluate((node) => { node.scrollTop = node.scrollHeight })
    await expect(parent.getByTestId(tid.forumThreadCard(forumPostId))).toBeVisible()
    const scrollTop = await list.evaluate((node) => node.scrollTop)
    expect(scrollTop).toBeGreaterThan(0)
    const width = (await thread.boundingBox())?.width ?? 0
    const group = await shell.locator('[data-slot="resizable-panel-group"]').elementHandle()
    const listNode = await list.elementHandle()
    if (!group || !listNode) throw new Error("Forum split nodes are unavailable")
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
      await parent.getByTestId(tid.forumThreadCard(forumPostId)).click()
      await requested
      await expect(thread.locator("[data-message-list-skeleton]")).toBeVisible()
      await expect(thread.getByText("Switch reply A", { exact: false })).toHaveCount(0)
      for (const phase of ["pending", "ready"] as const) {
        if (phase === "ready") {
          releaseEntry()
          await expect(thread.getByText("Forum reply", { exact: false })).toBeVisible()
        }
        expect(await list.evaluate((node, original) => node === original, listNode)).toBe(true)
        expect(await shell.locator('[data-slot="resizable-panel-group"]')
          .evaluate((node, original) => node === original, group)).toBe(true)
        expect(await list.evaluate((node) => node.scrollTop)).toBe(scrollTop)
        expect(Math.abs(((await thread.boundingBox())?.width ?? 0) - width)).toBeLessThanOrEqual(1)
      }
    } finally {
      releaseEntry()
      await page.unrouteAll({ behavior: "wait" })
      await Promise.all([group.dispose(), listNode.dispose()])
    }
  })

  test("retains the text parent draft and scroll while child drafts stay separate", async ({ caseActors, caseResources }) => {
    test.setTimeout(120_000)

    const actors = await caseActors(["alice"])
    const { asUser } = actors
    const { seedMessage, seedThread } = actors.seed
    const { serverId, textChannelId } = await prepareCase1(actors)

    for (let index = 0; index < 35; index++) {
      await seedMessage("alice", textChannelId, `Parent scroll row ${index}`)
    }
    const openerA = await seedMessage("alice", textChannelId, "Draft switch opener A")
    const childA = await seedThread("alice", openerA, "Draft thread A")
    await seedMessage("alice", childA, "Draft reply A")
    const openerB = await seedMessage("alice", textChannelId, "Draft switch opener B")
    const childB = await seedThread("alice", openerB, "Draft thread B")
    await seedMessage("alice", childB, "Draft reply B")
    const { page } = await asUser("alice")
    await page.setViewportSize({ width: 1600, height: 900 })
    await page.goto(`/c/channels/${serverId}/${childA}`)
    const shell = page.getByTestId(tid.threadSplit)
    const parent = page.getByTestId(tid.threadSplitParent)
    const thread = page.getByTestId(tid.threadSplitPanel)
    const scroller = parent.getByTestId(tid.messageScroller)
    const parentInput = composerEditable(page, parent)
    await expect(shell).toHaveAttribute("data-layout", "split", { timeout: 20_000 })
    await expect(thread.getByText("Draft reply A", { exact: false })).toBeVisible()
    await expect(parent.getByTestId(tid.threadIndicator(openerB))).toBeVisible()
    await resizeThreadPanel(page, 520)
    await parentInput.fill("Parent draft survives")
    await composerEditable(page, thread).fill("Child A draft")
    await expect(parent.locator('[data-message-list-content][data-initial-position-phase="revealed"]')).toBeVisible()
    await scroller.hover()
    await page.mouse.wheel(0, -120)
    await expect(parent.locator('[data-message-list-content][data-read-position-ready="true"][data-initial-position-phase="revealed"]')).toBeVisible()
    const targetOpener = parent.getByTestId(tid.threadIndicator(openerB))
    await targetOpener.scrollIntoViewIfNeeded()
    const footer = parent.locator('[data-slot="community-conversation-footer"]')
    const [openerBox, footerBox] = await Promise.all([targetOpener.boundingBox(), footer.boundingBox()])
    if (!openerBox || !footerBox) throw new Error("Text split readable target is unavailable")
    const occludedBy = openerBox.y + openerBox.height - footerBox.y
    if (occludedBy >= 0) await page.mouse.wheel(0, occludedBy + 16)
    await expect.poll(async () => {
      const [target, footer] = await Promise.all([targetOpener.boundingBox(), parent.locator('[data-slot="community-conversation-footer"]').boundingBox()])
      return !!target && !!footer && target.y + target.height <= footer.y - 1
    }).toBe(true)
    await targetOpener.click({ trial: true })
    const pillRect = await targetOpener.boundingBox()
    if (!pillRect) throw new Error("Thread indicator bounding box unavailable")
    await page.mouse.move(Math.max(1, pillRect.x - 16), pillRect.y + pillRect.height / 2)
    await expect.poll(() => targetOpener.evaluate((el) => el.matches(":hover"))).toBe(false)
    const widthBeforeHover = (await targetOpener.boundingBox())?.width ?? 0
    await targetOpener.evaluate((el) => {
      const counts = { enters: 0, leaves: 0 }
      const onEnter = () => { counts.enters += 1 }
      const onLeave = () => { counts.leaves += 1 }
      el.addEventListener("pointerenter", onEnter)
      el.addEventListener("pointerleave", onLeave)
      ;(el as HTMLElement & { __hoverProbe?: { counts: typeof counts; cleanup: () => void } }).__hoverProbe = {
        counts,
        cleanup: () => {
          el.removeEventListener("pointerenter", onEnter)
          el.removeEventListener("pointerleave", onLeave)
        },
      }
    })
    await page.mouse.move(pillRect.x + pillRect.width - 2, pillRect.y + pillRect.height / 2)
    await expect.poll(() => targetOpener.evaluate((el) => {
      const cta = el.querySelector("[data-thread-pill-cta]")
      return el.matches(":hover") && !!cta && getComputedStyle(cta).opacity === "1"
    })).toBe(true)
    await page.waitForTimeout(250)
    const hoverEdgeReport = await targetOpener.evaluate((el) => {
      const probe = (el as HTMLElement & { __hoverProbe?: { counts: { enters: number; leaves: number }; cleanup: () => void } }).__hoverProbe
      const lastReply = el.querySelector("[data-thread-pill-last-reply]")
      const cta = el.querySelector("[data-thread-pill-cta]")
      const report = {
        width: el.getBoundingClientRect().width,
        hovered: el.matches(":hover"),
        enters: probe?.counts.enters ?? 0,
        leaves: probe?.counts.leaves ?? 0,
        lastReplyOpacity: lastReply ? getComputedStyle(lastReply).opacity : null,
        ctaOpacity: cta ? getComputedStyle(cta).opacity : null,
      }
      probe?.cleanup()
      delete (el as HTMLElement & { __hoverProbe?: unknown }).__hoverProbe
      return report
    })
    expect(Math.abs(hoverEdgeReport.width - widthBeforeHover)).toBeLessThanOrEqual(0.5)
    expect(hoverEdgeReport.hovered).toBe(true)
    expect(hoverEdgeReport.enters).toBe(1)
    expect(hoverEdgeReport.leaves).toBe(0)
    expect(hoverEdgeReport.lastReplyOpacity).toBe("0")
    expect(hoverEdgeReport.ctaOpacity).toBe("1")
    const scrollTop = (await waitForCommittedGeometry(scroller)).scrollTop
    expect(scrollTop).toBeGreaterThan(0)
    const width = (await thread.boundingBox())?.width ?? 0
    const group = await shell.locator('[data-slot="resizable-panel-group"]').elementHandle()
    const scrollNode = await scroller.elementHandle()
    const inputNode = await parentInput.elementHandle()
    if (!group || !scrollNode || !inputNode) throw new Error("Text split nodes are unavailable")
    let releaseEntry!: () => void
    const entryGate = new Promise<void>((resolve) => { releaseEntry = resolve })
    caseResources.own(releaseEntry, async (captured) => { captured() })
    const entryPath = `/api/community/channels/${childB}/messages`
    const entryUrl = (url: URL) => url.pathname === entryPath && url.searchParams.get("entry") === "1"
    await page.route(entryUrl, async (route) => {
      await entryGate
      await route.continue()
    })
    try {
      const requested = page.waitForRequest((request) => request.method() === "GET" && entryUrl(new URL(request.url())))
      await parent.getByTestId(tid.threadIndicator(openerB)).click()
      await requested
      await expect(thread.locator("[data-message-list-skeleton]")).toBeVisible()
      await expect(thread.getByText("Draft reply A", { exact: false })).toHaveCount(0)
      for (const phase of ["pending", "ready"] as const) {
        if (phase === "ready") {
          releaseEntry()
          await expect(thread.getByText("Draft reply B", { exact: false })).toBeVisible()
        }
        expect(await scroller.evaluate((node, original) => node === original, scrollNode)).toBe(true)
        expect(await parentInput.evaluate((node, original) => node === original, inputNode)).toBe(true)
        expect(await shell.locator('[data-slot="resizable-panel-group"]')
          .evaluate((node, original) => node === original, group)).toBe(true)
        expect(await scroller.evaluate((node) => node.scrollTop)).toBe(scrollTop)
        await expect(parentInput).toHaveText("Parent draft survives")
        expect(Math.abs(((await thread.boundingBox())?.width ?? 0) - width)).toBeLessThanOrEqual(1)
      }
      await expect(composerEditable(page, thread)).toBeEmpty()
      await composerEditable(page, thread).fill("Child B draft")
      await parent.getByTestId(tid.threadIndicator(openerA)).click()
      await expect(thread.getByText("Draft reply A", { exact: false })).toBeVisible()
      await expect(composerEditable(page, thread)).toHaveText("Child A draft")
      await parent.getByTestId(tid.threadIndicator(openerB)).click()
      await expect(composerEditable(page, thread)).toHaveText("Child B draft")
      await expect(parentInput).toHaveText("Parent draft survives")
      const parentLive = `switch parent live ${Date.now()}`
      const childLive = `switch child live ${Date.now()}`
      await seedMessage("alice", textChannelId, parentLive)
      await seedMessage("alice", childB, childLive)
      await expect(parent.getByText(parentLive, { exact: false })).toBeVisible({ timeout: 20_000 })
      await expect(thread.getByText(childLive, { exact: false })).toBeVisible({ timeout: 20_000 })
    } finally {
      releaseEntry()
      await page.unrouteAll({ behavior: "wait" })
      await Promise.all([group.dispose(), scrollNode.dispose(), inputNode.dispose()])
    }
  })

  test("keeps virtualized message rows non-overlapping across width resize, split-view toggle, and mobile hidden-pane restore", async ({ caseActors }) => {
    test.setTimeout(120_000)

    const actors = await caseActors(["alice"])
    const { asUser } = actors
    const { seedChannel, seedMessage, seedServer, seedThread } = actors.seed
    const serverId = await seedServer("alice", `Overlap guard ${Date.now()}`)
    const channelId = await seedChannel("alice", serverId, "overlap-guard")

    const longParagraph = (index: number) =>
      `Row ${index}: ${"The virtualized message list must re-measure connected rows cleanly when the viewport width narrows or restores from hidden. ".repeat(3)}`

    let openerId = ""
    for (let i = 0; i < 12; i += 1) {
      const id = await seedMessage("alice", channelId, longParagraph(i))
      if (i === 5) openerId = id
    }
    const threadId = await seedThread("alice", openerId, "Overlap thread")
    for (let i = 0; i < 6; i += 1) {
      await seedMessage("alice", threadId, `Thread ${longParagraph(i)}`)
    }

    async function expectNoRowOverlap(scroller: import("@playwright/test").Locator, minRows = 4) {
      await expect.poll(async () => {
        await scroller.evaluate(() => new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        }))
        return scroller.evaluate((root, expectedMin) => {
          const rowsEl = root.querySelector<HTMLElement>("[data-message-rows]")
          if (!rowsEl) return { ok: false, reason: "missing rows container" }
          const rows = Array.from(rowsEl.children)
            .filter((el): el is HTMLElement => el instanceof HTMLElement && el.hasAttribute("data-index"))
            .sort((a, b) => Number(a.dataset.index) - Number(b.dataset.index))
            .map((el) => {
              const rect = el.getBoundingClientRect()
              return { index: Number(el.dataset.index), top: rect.top, bottom: rect.bottom, height: rect.height }
            })
            .filter((row) => row.height > 0)
          if (rows.length < expectedMin) return { ok: false, reason: `only ${rows.length} positive-height rows` }
          for (let i = 1; i < rows.length; i += 1) {
            const prev = rows[i - 1]!
            const next = rows[i]!
            if (next.top < prev.bottom - 1) {
              return {
                ok: false,
                reason: `row ${next.index} top=${next.top.toFixed(1)} < row ${prev.index} bottom=${prev.bottom.toFixed(1)}`,
              }
            }
          }
          return { ok: true, count: rows.length }
        }, minRows)
      }, { timeout: 20_000 }).toMatchObject({ ok: true })
    }

    const { page } = await asUser("alice")
    await page.setViewportSize({ width: 900, height: 840 })
    await page.goto(`/c/channels/${serverId}/${channelId}`)
    const mainScroller = page.getByTestId(tid.messageScroller)
    await expect(mainScroller).toBeVisible({ timeout: 20_000 })
    await expectNoRowOverlap(mainScroller, 6)

    // 1. Width resize 900 -> 820px (crosses width bucket while rows stay mounted).
    await page.setViewportSize({ width: 820, height: 840 })
    await expectNoRowOverlap(mainScroller, 6)

    // 2. Desktop split-view toggle (open thread split, resize thread panel, fullscreen toggle, close).
    await page.setViewportSize({ width: 1440, height: 900 })
    await expectNoRowOverlap(mainScroller, 6)
    await page.goto(`/c/channels/${serverId}/${threadId}`)
    const shell = page.getByTestId(tid.threadSplit)
    const parent = page.getByTestId(tid.threadSplitParent)
    const thread = page.getByTestId(tid.threadSplitPanel)
    await expect(shell).toHaveAttribute("data-layout", "split", { timeout: 20_000 })
    await expectNoRowOverlap(parent.getByTestId(tid.messageScroller), 6)
    await expectNoRowOverlap(thread.getByTestId(tid.messageScroller), 4)

    await resizeThreadPanel(page, 560)
    await expectNoRowOverlap(parent.getByTestId(tid.messageScroller), 6)
    await expectNoRowOverlap(thread.getByTestId(tid.messageScroller), 4)

    await page.getByTestId(tid.threadSplitClose).click()
    await page.waitForURL(`/c/channels/${serverId}/${channelId}`)
    await expectNoRowOverlap(page.getByTestId(tid.messageScroller), 6)

    // 3. Mobile hidden (0px) -> visible restore via list/detail navigation.
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(`/c/channels/${serverId}`)
    const channelRow = page.getByTestId(tid.channelRow(channelId))
    await expect(channelRow).toBeVisible({ timeout: 20_000 })
    await channelRow.click()
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/c/channels/${serverId}/${channelId}`)
    const activeScroller = page.locator('[data-mobile-page-active="true"]').getByTestId(tid.messageScroller)
    await expect(activeScroller).toBeVisible({ timeout: 20_000 })
    await expectNoRowOverlap(activeScroller, 6)

    await page.locator('[data-mobile-page-active="true"]').getByRole("banner").getByRole("button", { name: "Back", exact: true }).click()
    await expect(channelRow).toBeVisible({ timeout: 20_000 })
    await channelRow.click()
    await expect(activeScroller).toBeVisible({ timeout: 20_000 })
    await expectNoRowOverlap(activeScroller, 6)
  })

  test("returns from thread split view to full-width parent at bottom without jumping or dropping the thread pill", async ({ caseActors }) => {
    test.setTimeout(120_000)

    const actors = await caseActors(["alice"])
    const { asUser } = actors
    const { seedChannel, seedMessage, seedServer, seedThread } = actors.seed
    const serverId = await seedServer("alice", `Thread return ${Date.now()}`)
    const channelId = await seedChannel("alice", serverId, "return-zero-jump")

    let openerId = ""
    for (let i = 0; i < 30; i += 1) {
      const id = await seedMessage(
        "alice",
        channelId,
        `Return message ${i}: ${"Long message content that wraps differently between split and full-width layouts. ".repeat(2)}`,
      )
      if (i === 27) openerId = id
    }
    const threadId = await seedThread("alice", openerId, "Return thread")
    await seedMessage("alice", threadId, "Return thread reply 1")
    await seedMessage("alice", threadId, "Return thread reply 2")

    const { page } = await asUser("alice")
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`/c/channels/${serverId}/${channelId}`)

    const scroller = page.getByTestId(tid.messageScroller)
    const threadPill = page.getByTestId(tid.threadIndicator(openerId))
    await expect(scroller).toBeVisible({ timeout: 20_000 })
    await expect(threadPill).toBeVisible({ timeout: 20_000 })
    await expect(threadPill).toContainText("2 replies")

    await expect.poll(async () => scroller.evaluate((el) => ({
      scrollTop: el.scrollTop,
      distanceFromBottom: Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop),
      width: el.clientWidth,
    })), { timeout: 20_000 }).toMatchObject({
      scrollTop: expect.any(Number),
    })

    const baseline = await scroller.evaluate((el) => ({
      width: el.clientWidth,
      scrollTop: el.scrollTop,
      distanceFromBottom: Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop),
    }))
    expect(baseline.scrollTop).toBeGreaterThan(200)
    expect(baseline.distanceFromBottom).toBeLessThanOrEqual(4)

    // Open thread split view and let both panes settle at split width.
    await threadPill.click()
    const shell = page.getByTestId(tid.threadSplit)
    const parent = page.getByTestId(tid.threadSplitParent)
    const thread = page.getByTestId(tid.threadSplitPanel)
    await expect(shell).toHaveAttribute("data-layout", "split", { timeout: 20_000 })
    await expect(thread.getByText("Return thread reply 2", { exact: false })).toBeVisible({ timeout: 20_000 })
    await expect.poll(async () => parent.getByTestId(tid.messageScroller).evaluate((el) => el.clientWidth), {
      timeout: 20_000,
    }).toBeLessThan(baseline.width - 200)

    // Start a per-frame post-paint probe before closing the thread split view.
    // Sampling via MessageChannel posted from rAF runs immediately after all rAF
    // callbacks, ResizeObserver, and that frame's paint, capturing the exact
    // painted scroll position and thread pill presence on every frame.
    const pillTestId = tid.threadIndicator(openerId)
    const scrollerTestId = tid.messageScroller
    const splitTestId = tid.threadSplit
    await page.evaluate(({ pillTid, scrollerTid, splitTid }) => {
      type Sample = {
        scrollTop: number
        scrollHeight: number
        clientHeight: number
        distanceFromBottom: number
        pillPresent: boolean
      }
      const samples: Sample[] = []
      let stopped = false
      let rafId = 0
      const channel = new MessageChannel()
      channel.port1.onmessage = () => {
        if (stopped) return
        if (!document.querySelector(`[data-testid="${splitTid}"][data-layout="split"]`)) {
          const el = document.querySelector<HTMLElement>(`[data-testid="${scrollerTid}"]`)
          if (el && el.clientWidth > 0 && el.scrollHeight > el.clientHeight + 50) {
            samples.push({
              scrollTop: el.scrollTop,
              scrollHeight: el.scrollHeight,
              clientHeight: el.clientHeight,
              distanceFromBottom: Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop),
              pillPresent: document.querySelector(`[data-testid="${pillTid}"]`) !== null,
            })
          }
        }
      }
      const tick = () => {
        if (stopped) return
        if (!document.querySelector(`[data-testid="${splitTid}"][data-layout="split"]`)) {
          const el = document.querySelector<HTMLElement>(`[data-testid="${scrollerTid}"]`)
          if (el && el.clientWidth > 0 && el.scrollHeight > el.clientHeight + 50) {
            channel.port2.postMessage(null)
          }
        }
        rafId = requestAnimationFrame(tick)
      }
      rafId = requestAnimationFrame(tick)
      ;(window as unknown as Record<string, unknown>).__stopThreadReturnProbe = () => {
        stopped = true
        cancelAnimationFrame(rafId)
        channel.port1.close()
        channel.port2.close()
        return samples
      }
    }, { pillTid: pillTestId, scrollerTid: scrollerTestId, splitTid: splitTestId })

    await page.getByTestId(tid.threadSplitClose).click()
    await page.waitForURL(`/c/channels/${serverId}/${channelId}`)
    await expect(scroller).toBeVisible({ timeout: 20_000 })
    await expect(threadPill).toBeVisible({ timeout: 20_000 })
    await expect(threadPill).toContainText("2 replies")

    // Let several animation frames settle after returning to full width.
    await page.evaluate(() => new Promise<void>((resolve) => {
      let remaining = 12
      const step = () => {
        remaining -= 1
        if (remaining <= 0) resolve()
        else requestAnimationFrame(step)
      }
      requestAnimationFrame(step)
    }))

    const samples = await page.evaluate(() => {
      const stop = (window as unknown as Record<string, () => Array<{
        scrollTop: number
        scrollHeight: number
        clientHeight: number
        distanceFromBottom: number
        pillPresent: boolean
      }>>).__stopThreadReturnProbe
      return stop ? stop() : []
    })

    const settled = await scroller.evaluate((el) => ({
      width: el.clientWidth,
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      distanceFromBottom: Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop),
    }))
    expect(settled.width).toBeGreaterThanOrEqual(baseline.width - 4)
    expect(settled.scrollTop).toBeGreaterThan(200)
    expect(settled.distanceFromBottom).toBeLessThanOrEqual(4)

    expect(samples.length).toBeGreaterThan(0)
    const badSamples = samples.filter((sample) => (
      sample.scrollTop <= 100
      || sample.distanceFromBottom > 24
      || Math.abs(sample.scrollHeight - settled.scrollHeight) > 8
      || !sample.pillPresent
    ))
    expect(badSamples, JSON.stringify({ baseline, settled, samples })).toEqual([])
  })

  test("keeps the last-message thread pill steady on mobile return across scrollable, underfill, and newly created threads", async ({ caseActors }) => {
    test.setTimeout(120_000)

    const actors = await caseActors(["alice"])
    const { asUser } = actors
    const { seedChannel, seedMessage, seedServer, seedThread } = actors.seed
    const serverId = await seedServer("alice", `Mobile pill steady ${Date.now()}`)

    // 1. Scrollable channel where the LAST message already has a thread pill.
    const scrollableChannelId = await seedChannel("alice", serverId, "mobile-last-pill-scroll")
    let scrollableLastId = ""
    for (let i = 0; i < 24; i += 1) {
      scrollableLastId = await seedMessage(
        "alice",
        scrollableChannelId,
        `Mobile scrollable row ${i}: ${"Long body wrapping across multiple lines on narrow mobile screens. ".repeat(2)}`,
      )
    }
    const scrollableThreadId = await seedThread("alice", scrollableLastId, "Last scrollable thread")
    await seedMessage("alice", scrollableThreadId, "Scrollable thread reply 1")

    // 2. Underfill channel (only 3 messages) where the LAST message has a thread pill.
    const underfillChannelId = await seedChannel("alice", serverId, "mobile-last-pill-underfill")
    await seedMessage("alice", underfillChannelId, "Short channel row 1")
    await seedMessage("alice", underfillChannelId, "Short channel row 2")
    const underfillLastId = await seedMessage("alice", underfillChannelId, "Short channel last row")
    const underfillThreadId = await seedThread("alice", underfillLastId, "Last underfill thread")
    await seedMessage("alice", underfillThreadId, "Underfill thread reply 1")

    // 3. Scrollable channel where the LAST message starts WITHOUT a thread,
    // gets measured into height cache, then gains a thread before returning.
    const newThreadChannelId = await seedChannel("alice", serverId, "mobile-last-pill-new-thread")
    let newThreadLastId = ""
    for (let i = 0; i < 20; i += 1) {
      newThreadLastId = await seedMessage("alice", newThreadChannelId, `New thread candidate ${i}`)
    }

    const { page } = await asUser("alice")
    await page.setViewportSize({ width: 390, height: 844 })

    type FrameSample = {
      active: string | null
      pillBottom: number
      footerTop: number
      gapToFooter: number
      scrollTop: number
      scrollHeight: number
      clientHeight: number
      rowsHeight: number
      scrollerWidth: number
    }

    async function startParentPillProbe(channelId: string, openerId: string) {
      const pillTid = tid.threadIndicator(openerId)
      const scrollerTid = tid.messageScroller
      await page.evaluate(({ cid, pTid, sTid }) => {
        const samples: FrameSample[] = []
        let stopped = false
        let rafId = 0
        const ch = new MessageChannel()
        const capture = () => {
          const surface = document.querySelector<HTMLElement>(
            `[data-slot="community-conversation-surface"][data-channel-id="${cid}"]`,
          )
          if (!surface) return
          const mobilePage = surface.closest<HTMLElement>("[data-mobile-page-active]")
          const scroller = surface.querySelector<HTMLElement>(`[data-testid="${sTid}"]`)
          const pill = surface.querySelector<HTMLElement>(`[data-testid="${pTid}"]`)
          const footer = surface.querySelector<HTMLElement>('[data-slot="community-conversation-footer"]')
          const rows = surface.querySelector<HTMLElement>("[data-message-rows]")
          if (!scroller || !pill || !footer) return
          const pillRect = pill.getBoundingClientRect()
          const footerRect = footer.getBoundingClientRect()
          if (pillRect.height <= 0 || footerRect.height <= 0) return
          samples.push({
            active: mobilePage?.getAttribute("data-mobile-page-active") ?? null,
            pillBottom: Math.round(pillRect.bottom * 10) / 10,
            footerTop: Math.round(footerRect.top * 10) / 10,
            gapToFooter: Math.round((footerRect.top - pillRect.bottom) * 10) / 10,
            scrollTop: Math.round(scroller.scrollTop * 10) / 10,
            scrollHeight: scroller.scrollHeight,
            clientHeight: scroller.clientHeight,
            rowsHeight: rows ? Math.round((parseFloat(rows.style.height) || 0) * 10) / 10 : 0,
            scrollerWidth: scroller.clientWidth,
          })
        }
        ch.port1.onmessage = () => {
          if (!stopped) capture()
        }
        const tick = () => {
          if (stopped) return
          ch.port2.postMessage(null)
          rafId = requestAnimationFrame(tick)
        }
        rafId = requestAnimationFrame(tick)
        ;(window as unknown as Record<string, unknown>).__stopMobilePillProbe = () => {
          stopped = true
          cancelAnimationFrame(rafId)
          ch.port1.close()
          ch.port2.close()
          return samples
        }
      }, { cid: channelId, pTid: pillTid, sTid: scrollerTid })
    }

    async function stopParentPillProbe(): Promise<FrameSample[]> {
      await page.evaluate(() => new Promise<void>((resolve) => {
        let remaining = 15
        const step = () => {
          remaining -= 1
          if (remaining <= 0) resolve()
          else requestAnimationFrame(step)
        }
        requestAnimationFrame(step)
      }))
      return page.evaluate(() => {
        const stop = (window as unknown as Record<string, () => FrameSample[]>).__stopMobilePillProbe
        return stop ? stop() : []
      })
    }

    async function readSettledGeometry(channelId: string, openerId: string): Promise<FrameSample> {
      const pillTid = tid.threadIndicator(openerId)
      const scrollerTid = tid.messageScroller
      return page.evaluate(({ cid, pTid, sTid }) => {
        const surface = document.querySelector<HTMLElement>(
          `[data-slot="community-conversation-surface"][data-channel-id="${cid}"]`,
        )!
        const mobilePage = surface.closest<HTMLElement>("[data-mobile-page-active]")
        const scroller = surface.querySelector<HTMLElement>(`[data-testid="${sTid}"]`)!
        const pill = surface.querySelector<HTMLElement>(`[data-testid="${pTid}"]`)!
        const footer = surface.querySelector<HTMLElement>('[data-slot="community-conversation-footer"]')!
        const rows = surface.querySelector<HTMLElement>("[data-message-rows]")
        const pillRect = pill.getBoundingClientRect()
        const footerRect = footer.getBoundingClientRect()
        return {
          active: mobilePage?.getAttribute("data-mobile-page-active") ?? null,
          pillBottom: Math.round(pillRect.bottom * 10) / 10,
          footerTop: Math.round(footerRect.top * 10) / 10,
          gapToFooter: Math.round((footerRect.top - pillRect.bottom) * 10) / 10,
          scrollTop: Math.round(scroller.scrollTop * 10) / 10,
          scrollHeight: scroller.scrollHeight,
          clientHeight: scroller.clientHeight,
          rowsHeight: rows ? Math.round((parseFloat(rows.style.height) || 0) * 10) / 10 : 0,
          scrollerWidth: scroller.clientWidth,
        }
      }, { cid: channelId, pTid: pillTid, sTid: scrollerTid })
    }

    const failures: string[] = []
    async function verifyMobileReturn(label: string, channelId: string, openerId: string, replyText: string) {
      await page.goto(`/c/channels/${serverId}/${channelId}`)
      const activePage = page.locator('[data-mobile-page-active="true"]')
      const pill = activePage.getByTestId(tid.threadIndicator(openerId))
      await expect(pill).toBeVisible({ timeout: 20_000 })
      await expect(activePage.locator('[data-message-list-content][data-initial-position-phase="revealed"]')).toBeVisible({ timeout: 20_000 })
      await page.waitForTimeout(250)
      const before = await readSettledGeometry(channelId, openerId)

      await pill.click()
      await expect(activePage.getByText(replyText, { exact: false })).toBeVisible({ timeout: 20_000 })
      await page.waitForTimeout(250)

      await startParentPillProbe(channelId, openerId)
      await activePage.getByRole("banner").getByRole("button", { name: "Back", exact: true }).click()
      await expect.poll(() => new URL(page.url()).pathname, { timeout: 20_000 }).toBe(`/c/channels/${serverId}/${channelId}`)
      await expect(activePage.getByTestId(tid.threadIndicator(openerId))).toBeVisible({ timeout: 20_000 })

      const samples = await stopParentPillProbe()
      const settled = await readSettledGeometry(channelId, openerId)
      expect(samples.length, `${label}: expected frame samples`).toBeGreaterThan(0)
      const bounced = samples.filter((s) => (
        Math.abs(s.gapToFooter - settled.gapToFooter) > 2
        || Math.abs(s.pillBottom - settled.pillBottom) > 2
      ))
      if (bounced.length > 0) {
        failures.push(`${label}: ${JSON.stringify({ before, settled, firstBounced: bounced[0], lastBounced: bounced.at(-1), bouncedCount: bounced.length, totalSamples: samples.length })}`)
      }
    }

    await verifyMobileReturn("mobile-scrollable", scrollableChannelId, scrollableLastId, "Scrollable thread reply 1")
    await verifyMobileReturn("mobile-underfill", underfillChannelId, underfillLastId, "Underfill thread reply 1")

    // Case 3: Visit channel BEFORE last message has a thread (populates in-memory height cache without pill),
    // then create a thread + reply on the last message, enter via SPA click (keeping cache warm), and return via Back.
    await page.goto(`/c/channels/${serverId}/${newThreadChannelId}`)
    const activePage = page.locator('[data-mobile-page-active="true"]')
    await expect(activePage.getByText("New thread candidate 19", { exact: false })).toBeVisible({ timeout: 20_000 })
    await expect(activePage.locator('[data-message-list-content][data-initial-position-phase="revealed"]')).toBeVisible({ timeout: 20_000 })
    await page.waitForTimeout(250)

    const createdThreadId = await seedThread("alice", newThreadLastId, "Freshly created thread")
    await seedMessage("alice", createdThreadId, "Fresh thread reply 1")
    const newThreadPill = activePage.getByTestId(tid.threadIndicator(newThreadLastId))
    await expect(newThreadPill).toBeVisible({ timeout: 20_000 })
    await newThreadPill.click()
    await expect(activePage.getByText("Fresh thread reply 1", { exact: false })).toBeVisible({ timeout: 20_000 })
    await page.waitForTimeout(250)

    await startParentPillProbe(newThreadChannelId, newThreadLastId)
    await activePage.getByRole("banner").getByRole("button", { name: "Back", exact: true }).click()
    await expect.poll(() => new URL(page.url()).pathname, { timeout: 20_000 }).toBe(`/c/channels/${serverId}/${newThreadChannelId}`)
    await expect(activePage.getByTestId(tid.threadIndicator(newThreadLastId))).toBeVisible({ timeout: 20_000 })

    const newThreadSamples = await stopParentPillProbe()
    const newThreadSettled = await readSettledGeometry(newThreadChannelId, newThreadLastId)
    expect(newThreadSamples.length, "mobile-new-thread: expected frame samples").toBeGreaterThan(0)
    const newThreadBounced = newThreadSamples.filter((s) => (
      Math.abs(s.gapToFooter - newThreadSettled.gapToFooter) > 2
      || Math.abs(s.pillBottom - newThreadSettled.pillBottom) > 2
    ))
    if (newThreadBounced.length > 0) {
      failures.push(`mobile-new-thread: ${JSON.stringify({ settled: newThreadSettled, firstBounced: newThreadBounced[0], lastBounced: newThreadBounced.at(-1), bouncedCount: newThreadBounced.length, totalSamples: newThreadSamples.length })}`)
    }
    expect(failures).toEqual([])
  })

  test("keeps the last-message thread pill steady on desktop split-close and fullscreen return across scrollable and underfill channels", async ({ caseActors }) => {
    test.setTimeout(120_000)

    const actors = await caseActors(["alice"])
    const { asUser } = actors
    const { seedChannel, seedMessage, seedServer, seedThread } = actors.seed
    const serverId = await seedServer("alice", `Desktop last pill ${Date.now()}`)

    // 1. Scrollable channel where the LAST message (i === 29) has a thread pill.
    const scrollableChannelId = await seedChannel("alice", serverId, "desktop-last-pill-scroll")
    let scrollableLastId = ""
    for (let i = 0; i < 30; i += 1) {
      scrollableLastId = await seedMessage(
        "alice",
        scrollableChannelId,
        `Desktop last-pill row ${i}: ${"Long message content wrapping differently between split and full-width layouts. ".repeat(2)}`,
      )
    }
    const scrollableThreadId = await seedThread("alice", scrollableLastId, "Desktop last thread")
    await seedMessage("alice", scrollableThreadId, "Desktop last thread reply 1")

    // 2. Underfill channel (3 messages) where the LAST message has a thread pill.
    const underfillChannelId = await seedChannel("alice", serverId, "desktop-last-pill-underfill")
    await seedMessage("alice", underfillChannelId, "Desktop short row 1")
    await seedMessage("alice", underfillChannelId, "Desktop short row 2")
    const underfillLastId = await seedMessage("alice", underfillChannelId, "Desktop short last row")
    const underfillThreadId = await seedThread("alice", underfillLastId, "Desktop short last thread")
    await seedMessage("alice", underfillThreadId, "Desktop short reply 1")

    const { page } = await asUser("alice")
    await page.setViewportSize({ width: 1440, height: 900 })

    type DesktopSample = {
      pillBottom: number
      footerTop: number
      gapToFooter: number
      scrollTop: number
      scrollHeight: number
      clientHeight: number
      scrollerWidth: number
      rowsHeight: number
    }

    async function startDesktopPillProbe(channelId: string, openerId: string) {
      const pillTid = tid.threadIndicator(openerId)
      const scrollerTid = tid.messageScroller
      const splitTid = tid.threadSplit
      await page.evaluate(({ cid, pTid, sTid, spTid }) => {
        const samples: DesktopSample[] = []
        let stopped = false
        let rafId = 0
        const ch = new MessageChannel()
        const capture = () => {
          if (document.querySelector(`[data-testid="${spTid}"][data-layout="split"]`)) return
          const surface = document.querySelector<HTMLElement>(
            `[data-slot="community-conversation-surface"][data-channel-id="${cid}"]`,
          )
          if (!surface) return
          const scroller = surface.querySelector<HTMLElement>(`[data-testid="${sTid}"]`)
          const pill = surface.querySelector<HTMLElement>(`[data-testid="${pTid}"]`)
          const footer = surface.querySelector<HTMLElement>('[data-slot="community-conversation-footer"]')
          const rows = surface.querySelector<HTMLElement>("[data-message-rows]")
          if (!scroller || !pill || !footer || scroller.clientWidth <= 0) return
          const pillRect = pill.getBoundingClientRect()
          const footerRect = footer.getBoundingClientRect()
          if (pillRect.height <= 0 || footerRect.height <= 0) return
          samples.push({
            pillBottom: Math.round(pillRect.bottom * 10) / 10,
            footerTop: Math.round(footerRect.top * 10) / 10,
            gapToFooter: Math.round((footerRect.top - pillRect.bottom) * 10) / 10,
            scrollTop: Math.round(scroller.scrollTop * 10) / 10,
            scrollHeight: scroller.scrollHeight,
            clientHeight: scroller.clientHeight,
            scrollerWidth: scroller.clientWidth,
            rowsHeight: rows ? Math.round((parseFloat(rows.style.height) || 0) * 10) / 10 : 0,
          })
        }
        ch.port1.onmessage = () => {
          if (!stopped) capture()
        }
        const tick = () => {
          if (stopped) return
          ch.port2.postMessage(null)
          rafId = requestAnimationFrame(tick)
        }
        rafId = requestAnimationFrame(tick)
        ;(window as unknown as Record<string, unknown>).__stopDesktopPillProbe = () => {
          stopped = true
          cancelAnimationFrame(rafId)
          ch.port1.close()
          ch.port2.close()
          return samples
        }
      }, { cid: channelId, pTid: pillTid, sTid: scrollerTid, spTid: splitTid })
    }

    async function stopDesktopPillProbe(): Promise<DesktopSample[]> {
      await page.evaluate(() => new Promise<void>((resolve) => {
        let remaining = 15
        const step = () => {
          remaining -= 1
          if (remaining <= 0) resolve()
          else requestAnimationFrame(step)
        }
        requestAnimationFrame(step)
      }))
      return page.evaluate(() => {
        const stop = (window as unknown as Record<string, () => DesktopSample[]>).__stopDesktopPillProbe
        return stop ? stop() : []
      })
    }

    async function readDesktopSettled(channelId: string, openerId: string): Promise<DesktopSample> {
      const pillTid = tid.threadIndicator(openerId)
      const scrollerTid = tid.messageScroller
      return page.evaluate(({ cid, pTid, sTid }) => {
        const surface = document.querySelector<HTMLElement>(
          `[data-slot="community-conversation-surface"][data-channel-id="${cid}"]`,
        )!
        const scroller = surface.querySelector<HTMLElement>(`[data-testid="${sTid}"]`)!
        const pill = surface.querySelector<HTMLElement>(`[data-testid="${pTid}"]`)!
        const footer = surface.querySelector<HTMLElement>('[data-slot="community-conversation-footer"]')!
        const rows = surface.querySelector<HTMLElement>("[data-message-rows]")
        const pillRect = pill.getBoundingClientRect()
        const footerRect = footer.getBoundingClientRect()
        return {
          pillBottom: Math.round(pillRect.bottom * 10) / 10,
          footerTop: Math.round(footerRect.top * 10) / 10,
          gapToFooter: Math.round((footerRect.top - pillRect.bottom) * 10) / 10,
          scrollTop: Math.round(scroller.scrollTop * 10) / 10,
          scrollHeight: scroller.scrollHeight,
          clientHeight: scroller.clientHeight,
          scrollerWidth: scroller.clientWidth,
          rowsHeight: rows ? Math.round((parseFloat(rows.style.height) || 0) * 10) / 10 : 0,
        }
      }, { cid: channelId, pTid: pillTid, sTid: scrollerTid })
    }

    const desktopFailures: string[] = []
    async function verifyDesktopFlows(label: string, channelId: string, openerId: string, replyText: string) {
      await page.goto(`/c/channels/${serverId}/${channelId}`)
      const pill = page.getByTestId(tid.threadIndicator(openerId))
      await expect(pill).toBeVisible({ timeout: 20_000 })
      await expect(page.locator('[data-message-list-content][data-initial-position-phase="revealed"]')).toBeVisible({ timeout: 20_000 })
      await page.waitForTimeout(250)

      // A. Open split -> close split
      await pill.click()
      const shell = page.getByTestId(tid.threadSplit)
      const thread = page.getByTestId(tid.threadSplitPanel)
      await expect(shell).toHaveAttribute("data-layout", "split", { timeout: 20_000 })
      await expect(thread.getByText(replyText, { exact: false })).toBeVisible({ timeout: 20_000 })
      await page.waitForTimeout(250)

      await startDesktopPillProbe(channelId, openerId)
      await page.getByTestId(tid.threadSplitClose).click()
      await page.waitForURL(`/c/channels/${serverId}/${channelId}`)
      await expect(pill).toBeVisible({ timeout: 20_000 })
      const splitSamples = await stopDesktopPillProbe()
      const splitSettled = await readDesktopSettled(channelId, openerId)
      expect(splitSamples.length, `${label}-split-close: expected samples`).toBeGreaterThan(0)
      const splitBounced = splitSamples.filter((s) => (
        Math.abs(s.gapToFooter - splitSettled.gapToFooter) > 2
        || Math.abs(s.pillBottom - splitSettled.pillBottom) > 2
      ))
      if (splitBounced.length > 0) {
        desktopFailures.push(`${label}-split-close: ${JSON.stringify({ settled: splitSettled, firstBounced: splitBounced[0], lastBounced: splitBounced.at(-1), bouncedCount: splitBounced.length, totalSamples: splitSamples.length })}`)
      }

      // B. Open split -> fullscreen (?threadView=full) -> Back to channel
      await pill.click()
      await expect(shell).toHaveAttribute("data-layout", "split", { timeout: 20_000 })
      await page.getByTestId(tid.threadSplitFullscreen).click()
      await expect(shell).toHaveAttribute("data-layout", "full", { timeout: 20_000 })
      await expect(page.getByTestId(tid.threadSplitParent)).toHaveCount(0)
      await page.waitForTimeout(250)

      await startDesktopPillProbe(channelId, openerId)
      await page.getByRole("banner").getByRole("button", { name: "Back", exact: true }).click()
      await page.waitForURL(`/c/channels/${serverId}/${channelId}`)
      await expect(pill).toBeVisible({ timeout: 20_000 })
      const fullSamples = await stopDesktopPillProbe()
      const fullSettled = await readDesktopSettled(channelId, openerId)
      expect(fullSamples.length, `${label}-fullscreen-back: expected samples`).toBeGreaterThan(0)
      const fullBounced = fullSamples.filter((s) => (
        Math.abs(s.gapToFooter - fullSettled.gapToFooter) > 2
        || Math.abs(s.pillBottom - fullSettled.pillBottom) > 2
      ))
      if (fullBounced.length > 0) {
        desktopFailures.push(`${label}-fullscreen-back: ${JSON.stringify({ settled: fullSettled, firstBounced: fullBounced[0], lastBounced: fullBounced.at(-1), bouncedCount: fullBounced.length, totalSamples: fullSamples.length })}`)
      }
    }

    await verifyDesktopFlows("desktop-scrollable", scrollableChannelId, scrollableLastId, "Desktop last thread reply 1")
    await verifyDesktopFlows("desktop-underfill", underfillChannelId, underfillLastId, "Desktop short reply 1")
    expect(desktopFailures).toEqual([])
  })
})
