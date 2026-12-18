import type { Locator, Page } from "@playwright/test"
import { test, expect } from "./_fixtures/case-fixture"
import { CURRENT_COMMUNITY_FIXTURE_HEADERS } from "./_fixtures/business-contract"
import { tid } from "./_fixtures/testids"

// Journey 71 — Home Work Threads (/c/me/threads & /c/me/threads/:id).
// Black-box end-to-end verification (no live daemon required):
// 1. Multi-thread creation, switching, Add Project dialog (Browse hidden on Web), project creation + persistent collapse across reload, Runtime/Effort Base UI dropdowns + inline rename + reload persistence.
// 2. Sidebar Phase 2 management: pin/unpin, HTML5 DnD onto Pinned & Archived drop zones + reload persistence, archive active thread + Meta+z/Control+z Undo restoring thread & route, Archived toggle, HTML5 drag-and-drop reorder + reload persistence.
// 3. Owner-only isolation (stranger 404 opacity across /api/work/* and /api/community/*, cmk_ 403 fail-closed, direct channel send 400).
// 4. UI thread deletion via menu (DELETE /api/community/channels/:id) + cold-entry recovery on deleted URL.
// 5. Mobile 375x812 viewport check with long hostname + long cwd (zero horizontal overflow, >= 30px touch row targets, back navigation).

const LONG_HOSTNAME = "Gustavos-Long-Host-Workstation-MacBook-Pro.local"
const LONG_CWD = "/Users/developer/workspace/organization/very-long-repository-name"

async function waitForThreadPatch(page: Page, channelId: string) {
  return page.waitForResponse(
    (res) => res.request().method() === "PATCH" && res.url().includes(`/api/work/threads/${channelId}`),
    { timeout: 15_000 },
  )
}

function draggableRow(row: Locator): Locator {
  return row.locator("xpath=ancestor-or-self::*[@draggable='true'][1]")
}

async function dragWithLiveTarget(
  page: Page,
  source: Locator,
  target: Locator,
  getOffset: (box: { x: number; y: number; width: number; height: number }) => { x: number; y: number },
): Promise<void> {
  const sourceBox = await source.boundingBox()
  expect(sourceBox, "drag source bounding box").not.toBeNull()
  const sx = sourceBox!.x + sourceBox!.width / 2
  const sy = sourceBox!.y + sourceBox!.height / 2
  await page.mouse.move(sx, sy)
  await page.mouse.down()
  await page.mouse.move(sx, sy + 10, { steps: 3 })
  await page.waitForTimeout(80)
  const targetBox = await target.boundingBox()
  expect(targetBox, "drag target bounding box").not.toBeNull()
  const offset = getOffset(targetBox!)
  await page.mouse.move(targetBox!.x + offset.x, targetBox!.y + offset.y, { steps: 8 })
  await page.waitForTimeout(80)
  await page.mouse.up()
}

async function dragThreadBefore(page: Page, source: Locator, target: Locator): Promise<void> {
  const sourceDraggable = draggableRow(source)
  const targetDraggable = draggableRow(target)
  await expect(sourceDraggable).toHaveCount(1)
  await expect(targetDraggable).toHaveCount(1)
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await dragWithLiveTarget(page, sourceDraggable, targetDraggable, (box) => ({
      x: Math.max(16, Math.round(box.width / 2)),
      y: 4,
    }))
    const reordered = await expect
      .poll(async () => {
        const nextSourceBox = await source.boundingBox()
        const nextTargetBox = await target.boundingBox()
        return Boolean(nextSourceBox && nextTargetBox && nextSourceBox.y < nextTargetBox.y)
      }, { timeout: 2_000 })
      .toBe(true)
      .then(() => true)
      .catch(() => false)
    if (reordered) return
  }
}

async function dragThreadToDropZone(
  page: Page,
  source: Locator,
  dropZone: Locator,
  channelId: string,
): Promise<void> {
  const sourceDraggable = draggableRow(source)
  await expect(sourceDraggable).toHaveCount(1)
  await expect(dropZone).toBeVisible({ timeout: 10_000 })
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const patchPromise = page.waitForResponse(
      (res) => res.request().method() === "PATCH" && res.url().includes(`/api/work/threads/${channelId}`),
      { timeout: 5_000 },
    )
    await dragWithLiveTarget(page, sourceDraggable, dropZone, (box) => ({
      x: Math.round(box.width / 2),
      y: Math.round(box.height / 2),
    }))
    const patched = await patchPromise
      .then((res) => {
        expect(res.status()).toBe(200)
        return true
      })
      .catch(() => false)
    if (patched) return
  }
  throw new Error(`Failed to commit HTML5 drop for thread ${channelId}`)
}

test.describe("home work threads", () => {
  test("covers Phase 1-3 desktop flows, project collapse, zone DnD, owner isolation, UI delete recovery, and 375px mobile viewport", async ({ caseActors }) => {
    test.setTimeout(120_000)

    const actors = await caseActors(["alice", "bob"])
    const { asUser, onCleanup } = actors
    const alice = await asUser("alice")
    const bob = await asUser("bob")

    // Pair + activate a machine via pure HTTP (no live daemon) with a long hostname so Runtime dropdown exposes multiple healthy runtimes and mobile overflow is stress-tested.
    const pairRes = await alice.page.request.post("/api/community/machines/pair", {
      headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
    })
    expect(pairRes.status()).toBe(200)
    const { tokenId } = (await pairRes.json()) as { tokenId: string }
    const activateRes = await alice.page.request.post("/api/community/daemon/activate", {
      headers: { Authorization: `Bearer ${tokenId}` },
      data: {
        hostname: LONG_HOSTNAME,
        platform: "darwin",
        arch: "arm64",
        runtimeReport: [
          { id: "claude", status: "healthy" },
          { id: "codex-cli", status: "healthy" },
        ],
      },
    })
    expect(activateRes.status()).toBe(200)
    const { machineId } = (await activateRes.json()) as { machineId: string }
    onCleanup(async () => {
      await alice.page.request.delete(`/api/community/machines/${machineId}`, {
        headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
      }).catch(() => {})
    })

    const createThread = async (title: string, runtime: string, cwd?: string) => {
      const res = await alice.page.request.post("/api/work/threads", {
        data: { title, runtime, machineId, ...(cwd ? { cwd } : {}) },
      })
      expect(res.status()).toBe(201)
      const body = (await res.json()) as { thread: { channelId: string; title: string; runtime: string } }
      onCleanup(async () => {
        await alice.page.request.delete(`/api/work/threads/${body.thread.channelId}`).catch(() => {})
      })
      return body.thread
    }

    const t1 = await createThread("Alpha Thread", "claude")
    const t2 = await createThread("Beta Thread", "codex-cli", LONG_CWD)

    // 1. Navigate to /c/me/threads/:id, verify both threads appear, Browse… is hidden on Web, create a project via UI, and verify persistent collapse across reload.
    await alice.page.goto(`/c/me/threads/${t1.channelId}`)
    const sidebar = alice.page.getByTestId(tid.workThreadsSidebar)
    await expect(sidebar).toBeVisible({ timeout: 20_000 })
    const row1 = alice.page.getByTestId(tid.workThreadRow(t1.channelId))
    const row2 = alice.page.getByTestId(tid.workThreadRow(t2.channelId))
    await expect(row1).toBeVisible({ timeout: 15_000 })
    await expect(row2).toBeVisible({ timeout: 15_000 })
    const row1Box = await row1.boundingBox()
    expect(row1Box?.width ?? 0).toBeGreaterThan(80)

    await alice.page.getByTestId(tid.workAddProjectButton).click()
    const addProjectDialog = alice.page.getByRole("dialog")
    await expect(addProjectDialog).toBeVisible({ timeout: 10_000 })
    await expect(addProjectDialog.getByRole("button", { name: /Browse/i })).toHaveCount(0)

    let eagerThreadCreates = 0
    const countEagerThreadCreate = (req: { method: () => string; url: () => string }) => {
      if (req.method() === "POST" && req.url().endsWith("/api/work/threads")) {
        eagerThreadCreates += 1
      }
    }
    alice.page.on("request", countEagerThreadCreate)

    const createProjectRes = alice.page.waitForResponse(
      (res) => res.request().method() === "POST" && res.url().endsWith("/api/work/projects"),
      { timeout: 15_000 },
    )
    await addProjectDialog.getByLabel("Directory path").fill(LONG_CWD)
    await addProjectDialog.getByLabel("Display name (optional)").fill("Long Repo Project")
    await addProjectDialog.getByRole("button", { name: "Add folder" }).click()
    await expect(addProjectDialog).toHaveCount(0, { timeout: 15_000 })

    const projectCreated = await createProjectRes
    expect(projectCreated.status()).toBe(201)
    const { project } = (await projectCreated.json()) as { project: { id: string; name: string } }
    onCleanup(async () => {
      await alice.page.request.delete(`/api/work/projects/${project.id}`).catch(() => {})
    })

    // Draft-first UX: adding a folder opens WorkDraftThreadView without eagerly creating a thread.
    await expect(alice.page.locator('[data-slot="work-draft-canvas"]')).toBeVisible({ timeout: 15_000 })
    await expect(alice.page.getByRole("banner").first()).toContainText(LONG_CWD)
    expect(eagerThreadCreates).toBe(0)
    alice.page.off("request", countEagerThreadCreate)

    // New folder drafts inherit the most recent active thread's runtime (t2: Codex CLI)
    // instead of resetting to Claude, while still letting the user override Agent before Turn 1.
    const runtimeBar = alice.page.locator('[data-slot="work-thread-runtime-bar"]')
    const runtimeTrigger = runtimeBar.getByRole("button", { name: /Claude|Codex/i })
    await expect(runtimeTrigger).toContainText(/Codex/i, { timeout: 10_000 })
    await runtimeTrigger.click()
    const runtimeSubTrigger = alice.page.getByRole("menuitem", { name: /^Agent/i })
    await expect(runtimeSubTrigger).toBeVisible({ timeout: 10_000 })
    await runtimeSubTrigger.click()
    const claudeOption = alice.page.getByRole("menuitemradio", { name: /Claude/i })
    await expect(claudeOption).toBeVisible({ timeout: 10_000 })
    await claudeOption.click()
    await expect(runtimeTrigger).toContainText(/Claude/i, { timeout: 10_000 })

    // First send in the draft composer lazily creates the project thread via POST /api/work/threads.
    const createProjectThreadRes = alice.page.waitForResponse(
      (res) => res.request().method() === "POST" && res.url().endsWith("/api/work/threads"),
      { timeout: 15_000 },
    )
    const draftComposer = alice.page.getByTestId(tid.composerInput)
    await expect(draftComposer).toBeVisible({ timeout: 15_000 })
    await draftComposer.click()
    await alice.page.keyboard.type("First folder thread")
    await alice.page.keyboard.press("Enter")

    const projectThreadCreated = await createProjectThreadRes
    expect(projectThreadCreated.status()).toBe(201)
    const { thread: projThread } = (await projectThreadCreated.json()) as {
      thread: { channelId: string; projectId: string | null; runtime: string }
    }
    expect(projThread.projectId).toBe(project.id)
    expect(projThread.runtime).toBe("claude")
    onCleanup(async () => {
      await alice.page.request.delete(`/api/work/threads/${projThread.channelId}`).catch(() => {})
    })

    const projectGroup = sidebar.locator('[data-slot="work-project-group"]').filter({ hasText: "Long Repo Project" }).first()
    const projectToggle = projectGroup.getByRole("button").first()
    const projRow = alice.page.getByTestId(tid.workThreadRow(projThread.channelId))
    await expect(projectToggle).toBeVisible({ timeout: 15_000 })
    await expect(projectToggle).toHaveAttribute("aria-expanded", "true")
    await expect(projRow).toBeVisible({ timeout: 15_000 })

    // Switch back to t1, collapse project, reload, and verify collapsed state persists.
    await row1.click()
    await alice.page.waitForURL(new RegExp(`/c/me/threads/${t1.channelId}$`), { timeout: 15_000 })
    await projectToggle.click()
    await expect(projectToggle).toHaveAttribute("aria-expanded", "false")
    await expect(projRow).toHaveCount(0)

    await alice.page.reload()
    await expect(sidebar).toBeVisible({ timeout: 20_000 })
    await expect(projectToggle).toHaveAttribute("aria-expanded", "false", { timeout: 15_000 })
    await expect(projRow).toHaveCount(0)

    // Re-expand project for later Archived zone DnD verification.
    await projectToggle.click()
    await expect(projectToggle).toHaveAttribute("aria-expanded", "true")
    await expect(projRow).toBeVisible({ timeout: 15_000 })

    // Switch to t2 and back to t1.
    await row2.click()
    await alice.page.waitForURL(new RegExp(`/c/me/threads/${t2.channelId}$`), { timeout: 15_000 })
    await row1.click()
    await alice.page.waitForURL(new RegExp(`/c/me/threads/${t1.channelId}$`), { timeout: 15_000 })

    // 2. Verify persisted-thread Agent lock, change Effort via unified Base UI DropdownMenu, inline rename via header menu, and verify persistence on warm reload.
    await expect(runtimeTrigger).toContainText(/Claude/i, { timeout: 10_000 })

    const effortPatch = waitForThreadPatch(alice.page, t1.channelId)
    await runtimeTrigger.click()
    const effortSubTrigger = alice.page.getByRole("menuitem", { name: /^Effort/i })
    await expect(effortSubTrigger).toBeVisible({ timeout: 10_000 })
    await expect(alice.page.getByRole("menuitem", { name: /^Agent/i })).toHaveCount(0)
    await effortSubTrigger.click()
    const highEffortOption = alice.page.getByRole("menuitemradio", { name: /^high$/i })
    await expect(highEffortOption).toBeVisible({ timeout: 10_000 })
    await highEffortOption.click()
    expect((await effortPatch).status()).toBe(200)
    await expect(runtimeTrigger).toContainText(/high/i, { timeout: 10_000 })

    const renamePatch = waitForThreadPatch(alice.page, t1.channelId)
    const threadHeader = alice.page.getByRole("banner").first()
    await threadHeader.getByRole("button", { name: "Thread actions" }).click()
    await alice.page.getByRole("menuitem", { name: "Rename" }).click()
    const renameInput = threadHeader.getByRole("textbox")
    await expect(renameInput).toBeVisible({ timeout: 10_000 })
    await renameInput.fill("Alpha Renamed")
    await renameInput.press("Enter")
    expect((await renamePatch).status()).toBe(200)
    await expect(threadHeader).toContainText("Alpha Renamed", { timeout: 10_000 })
    await expect(row1).toContainText("Alpha Renamed", { timeout: 10_000 })

    // Warm reload preserves active ServerRail Threads button (no DMs/Threads tabs), header, composer, runtime, effort, and renamed title.
    await alice.page.reload()
    await expect(sidebar).toBeVisible({ timeout: 20_000 })
    const threadsRailBtn = alice.page.getByTestId(tid.serverRailThreads)
    const homeRailBtn = alice.page.getByTestId(tid.homeButton)
    await expect(threadsRailBtn).toBeVisible({ timeout: 15_000 })
    await expect(threadsRailBtn).toHaveAttribute("data-active", "true")
    await expect(threadsRailBtn).toHaveAttribute("aria-current", "page")
    await expect(homeRailBtn).not.toHaveAttribute("aria-current", "page")
    await expect(alice.page.getByRole("tab", { name: "Threads" })).toHaveCount(0)
    await expect(alice.page.getByRole("tab", { name: "DMs" })).toHaveCount(0)
    await expect(row1).toHaveAttribute("data-active", "true", { timeout: 15_000 })
    await expect(row1).toContainText("Alpha Renamed")
    await expect(threadHeader).toContainText("Alpha Renamed")
    await expect(alice.page.getByTestId(tid.composerInput)).toBeVisible({ timeout: 15_000 })
    await expect(runtimeTrigger).toContainText(/Claude/i, { timeout: 10_000 })
    await expect(runtimeTrigger).toContainText(/high/i, { timeout: 10_000 })

    // Switching Home <-> Threads via ServerRail toggles full-height sidebars cleanly and restores the last active thread on desktop.
    await homeRailBtn.click()
    await expect(homeRailBtn).toHaveAttribute("aria-current", "page", { timeout: 15_000 })
    await expect(threadsRailBtn).not.toHaveAttribute("data-active", "true")
    await expect(sidebar).toHaveCount(0, { timeout: 15_000 })
    await threadsRailBtn.click()
    await alice.page.waitForURL(new RegExp(`/c/me/threads/${t1.channelId}$`), { timeout: 15_000 })
    await expect(threadsRailBtn).toHaveAttribute("data-active", "true", { timeout: 15_000 })
    await expect(threadsRailBtn).toHaveAttribute("aria-current", "page")
    await expect(sidebar).toBeVisible({ timeout: 15_000 })

    // 3. Sidebar Phase 2 management: pin/unpin, HTML5 DnD onto Pinned drop zone + reload persistence, archive active thread + Undo shortcut, Archived section toggle & Archived drop zone + reload persistence.
    const pinPatch = waitForThreadPatch(alice.page, t1.channelId)
    await threadHeader.getByRole("button", { name: "Thread actions" }).click()
    await alice.page.getByRole("menuitem", { name: "Pin thread" }).click()
    expect((await pinPatch).status()).toBe(200)
    await expect(row1).toHaveAttribute("data-pinned", "true", { timeout: 10_000 })
    const pinnedDropZone = sidebar.locator('[data-drop-zone="pinned"]').first()
    await expect(pinnedDropZone).toBeVisible({ timeout: 10_000 })

    // Real HTML5 DnD onto Pinned drop zone + reload persistence.
    await dragThreadToDropZone(alice.page, row2, pinnedDropZone, t2.channelId)
    await expect(row2).toHaveAttribute("data-pinned", "true", { timeout: 10_000 })

    await alice.page.reload()
    await expect(sidebar).toBeVisible({ timeout: 20_000 })
    await expect(row2).toHaveAttribute("data-pinned", "true", { timeout: 15_000 })

    // Cleanly unpin t2 and t1 before archive/reorder checks.
    const unpinT2Patch = waitForThreadPatch(alice.page, t2.channelId)
    await row2.click({ button: "right" })
    await alice.page.getByRole("menuitem", { name: "Unpin thread" }).click()
    expect((await unpinT2Patch).status()).toBe(200)
    await expect(row2).not.toHaveAttribute("data-pinned", "true", { timeout: 10_000 })

    const unpinPatch = waitForThreadPatch(alice.page, t1.channelId)
    await threadHeader.getByRole("button", { name: "Thread actions" }).click()
    await alice.page.getByRole("menuitem", { name: "Unpin thread" }).click()
    expect((await unpinPatch).status()).toBe(200)
    await expect(row1).not.toHaveAttribute("data-pinned", "true", { timeout: 10_000 })

    // Archive active thread via sidebar context menu and immediately press Meta+z / Control+z within 5s.
    const archiveActivePatch = waitForThreadPatch(alice.page, t1.channelId)
    await row1.click({ button: "right" })
    await alice.page.getByRole("menuitem", { name: "Archive thread" }).click()
    expect((await archiveActivePatch).status()).toBe(200)
    await alice.page.waitForURL(new RegExp(`/c/me/threads/(?:${t2.channelId}|${projThread.channelId})$`), { timeout: 15_000 })
    await expect(alice.page.getByText("Thread archived")).toBeVisible({ timeout: 10_000 })

    const undoPatch = waitForThreadPatch(alice.page, t1.channelId)
    await alice.page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    })
    await alice.page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z")
    expect((await undoPatch).status()).toBe(200)
    await alice.page.waitForURL(new RegExp(`/c/me/threads/${t1.channelId}$`), { timeout: 15_000 })
    await expect(row1).toBeVisible({ timeout: 10_000 })
    await expect(row1).not.toHaveAttribute("data-archived", "true")

    // Archive t2 to exercise Archived collapsible section toggle and Archived drop zone DnD + reload persistence.
    const archiveT2Patch = waitForThreadPatch(alice.page, t2.channelId)
    await row2.click({ button: "right" })
    await alice.page.getByRole("menuitem", { name: "Archive thread" }).click()
    expect((await archiveT2Patch).status()).toBe(200)

    const archivedFooter = sidebar.locator('[data-slot="work-archived-footer"]')
    const archivedCollapse = archivedFooter.locator("> div[aria-hidden]")
    const archivedToggle = archivedFooter.getByRole("button", { name: /Archived/i })
    await expect(archivedToggle).toBeVisible({ timeout: 10_000 })
    await expect(archivedToggle).toHaveAttribute("aria-expanded", "false")
    await expect(archivedCollapse).toHaveAttribute("aria-hidden", "true")
    await expect(archivedCollapse).toHaveAttribute("inert", "")
    await expect(archivedCollapse.getByTestId(tid.workThreadRow(t2.channelId))).toHaveCount(1)
    await expect(row2).toHaveCount(1)
    await expect(row2).toHaveAttribute("data-archived", "true")

    // Real HTML5 DnD onto Archived drop zone + reload persistence.
    const archivedDropZone = sidebar.locator('[data-drop-zone="archived"]').first()
    await dragThreadToDropZone(alice.page, projRow, archivedDropZone, projThread.channelId)
    await expect(archivedCollapse.getByTestId(tid.workThreadRow(projThread.channelId))).toHaveCount(1, { timeout: 10_000 })
    await expect(projRow).toHaveCount(1)
    await expect(projRow).toHaveAttribute("data-archived", "true")
    await expect(archivedCollapse).toHaveAttribute("aria-hidden", "true")

    await alice.page.reload()
    await expect(sidebar).toBeVisible({ timeout: 20_000 })
    await expect(archivedToggle).toBeVisible({ timeout: 15_000 })
    await archivedToggle.click()
    await expect(archivedToggle).toHaveAttribute("aria-expanded", "true")
    await expect(archivedCollapse).toHaveAttribute("aria-hidden", "false")
    await expect(archivedCollapse).not.toHaveAttribute("inert", "")
    await expect(projRow).toBeVisible({ timeout: 10_000 })
    await expect(projRow).toHaveAttribute("data-archived", "true")
    await expect(row2).toBeVisible({ timeout: 10_000 })
    await expect(row2).toHaveAttribute("data-archived", "true")

    await archivedToggle.click()
    await expect(archivedToggle).toHaveAttribute("aria-expanded", "false")
    await expect(archivedCollapse).toHaveAttribute("aria-hidden", "true")
    await expect(archivedCollapse).toHaveAttribute("inert", "")

    await archivedToggle.click()
    await expect(archivedCollapse).toHaveAttribute("aria-hidden", "false")
    await expect(row2).toBeVisible({ timeout: 10_000 })
    const unarchiveT2Patch = waitForThreadPatch(alice.page, t2.channelId)
    await row2.click({ button: "right" })
    await alice.page.getByRole("menuitem", { name: "Unarchive thread" }).click()
    expect((await unarchiveT2Patch).status()).toBe(200)
    await expect(archivedCollapse.getByTestId(tid.workThreadRow(t2.channelId))).toHaveCount(0, { timeout: 10_000 })
    await expect(row2).toBeVisible({ timeout: 10_000 })
    await expect(row2).not.toHaveAttribute("data-archived", "true")

    // 4. Real Chromium HTML5 drag-and-drop: reorder t1 and t2 via [draggable="true"] ancestors and verify order persists across reload.
    const boxBefore1 = await row1.boundingBox()
    const boxBefore2 = await row2.boundingBox()
    expect(boxBefore1).not.toBeNull()
    expect(boxBefore2).not.toBeNull()
    const [topId, bottomId] = (boxBefore1?.y ?? 0) < (boxBefore2?.y ?? 0)
      ? [t1.channelId, t2.channelId]
      : [t2.channelId, t1.channelId]
    const topRow = alice.page.getByTestId(tid.workThreadRow(topId))
    const bottomRow = alice.page.getByTestId(tid.workThreadRow(bottomId))

    await dragThreadBefore(alice.page, bottomRow, topRow)
    const afterDragBottom = await bottomRow.boundingBox()
    const afterDragTop = await topRow.boundingBox()
    expect(afterDragBottom?.y ?? 0).toBeLessThan(afterDragTop?.y ?? 0)

    await alice.page.reload()
    await expect(topRow).toBeVisible({ timeout: 20_000 })
    await expect(bottomRow).toBeVisible({ timeout: 20_000 })
    const afterReloadBottom = await bottomRow.boundingBox()
    const afterReloadTop = await topRow.boundingBox()
    expect(afterReloadBottom?.y ?? 0).toBeLessThan(afterReloadTop?.y ?? 0)

    // 5. Security & isolation (black-box HTTP):
    // Owner direct send to generic channel route must be rejected (400) by the channel handler.
    const directSend = await alice.page.request.post(`/api/community/channels/${t1.channelId}/messages`, {
      headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
      data: { content: "bypass attempt" },
    })
    expect(directSend.status()).toBe(400)
    expect(await directSend.text()).toMatch(/work/i)

    // Stranger (bob) gets opaque 404 on every work thread and generic channel surface.
    for (const url of [
      `/api/work/threads/${t1.channelId}/live`,
      `/api/community/channels/${t1.channelId}`,
      `/api/community/channels/${t1.channelId}/messages`,
    ]) {
      const res = await bob.page.request.get(url, { headers: CURRENT_COMMUNITY_FIXTURE_HEADERS })
      expect(res.status(), `stranger GET ${url}`).toBe(404)
    }
    const strangerPatch = await bob.page.request.patch(`/api/work/threads/${t1.channelId}`, {
      data: { title: "hijacked" },
    })
    expect(strangerPatch.status()).toBe(404)
    const strangerDelete = await bob.page.request.delete(`/api/work/threads/${t1.channelId}`)
    expect(strangerDelete.status()).toBe(404)
    const strangerSend = await bob.page.request.post(`/api/work/threads/${t1.channelId}/send`, {
      data: { content: "intruder" },
    })
    expect(strangerSend.status()).toBe(404)

    // Machine key (`cmk_`) fails closed with 403 on disallowed routes (writes & sensitive owner-only GETs),
    // and rejects invalid credentials with 401 on allowed read-only owner-proxy GET routes.
    const cmkDisallowedWrite = await bob.page.request.post("/api/community/servers", {
      headers: {
        ...CURRENT_COMMUNITY_FIXTURE_HEADERS,
        Authorization: "Bearer cmk_invalid_probe",
        "X-Work-Thread-Id": t1.channelId,
      },
      data: { name: "Blocked" },
    })
    expect(cmkDisallowedWrite.status()).toBe(403)
    const cmkDisallowedGet = await bob.page.request.get("/api/community/bots/fake/webhooks", {
      headers: {
        ...CURRENT_COMMUNITY_FIXTURE_HEADERS,
        Authorization: "Bearer cmk_invalid_probe",
        "X-Work-Thread-Id": t1.channelId,
      },
    })
    expect(cmkDisallowedGet.status()).toBe(403)
    const cmkInvalidAllowedGet = await bob.page.request.get("/api/community/servers", {
      headers: {
        ...CURRENT_COMMUNITY_FIXTURE_HEADERS,
        Authorization: "Bearer cmk_invalid_probe",
        "X-Work-Thread-Id": t1.channelId,
      },
    })
    expect(cmkInvalidAllowedGet.status()).toBe(401)

    // 6. UI delete t1 via header menu (verifying DELETE /api/community/channels/:id) + cold-entry recovery.
    await row1.click()
    await alice.page.waitForURL(new RegExp(`/c/me/threads/${t1.channelId}$`), { timeout: 15_000 })
    const deleteResponsePromise = alice.page.waitForResponse(
      (res) => res.request().method() === "DELETE" && res.url().includes(`/api/community/channels/${t1.channelId}`),
      { timeout: 15_000 },
    )
    await threadHeader.getByRole("button", { name: "Thread actions" }).click()
    await alice.page.getByRole("menuitem", { name: "Delete thread" }).click()
    expect([200, 204]).toContain((await deleteResponsePromise).status())
    await expect(row1).toHaveCount(0, { timeout: 15_000 })

    await alice.page.goto(`/c/me/threads/${t1.channelId}`)
    await expect(sidebar).toBeVisible({ timeout: 20_000 })
    await expect(row1).toHaveCount(0, { timeout: 15_000 })
    await expect(row2).toBeVisible({ timeout: 15_000 })

    // 7. Mobile 375x812 viewport check on /c/me/threads/:id with long hostname + long cwd (no horizontal overflow, >= 30px touch row height, back navigation).
    await alice.page.setViewportSize({ width: 375, height: 812 })
    try {
      await alice.page.goto(`/c/me/threads/${t2.channelId}`)
      const backBtn = threadHeader.getByRole("button", { name: "Back to threads" })
      const actionsBtn = threadHeader.getByRole("button", { name: "Thread actions" })
      await expect(backBtn).toBeVisible({ timeout: 20_000 })
      await expect(runtimeBar).toBeVisible({ timeout: 15_000 })

      const overflow = await alice.page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }))
      expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth)

      const backBox = await backBtn.boundingBox()
      const actionsBox = await actionsBtn.boundingBox()
      const mobileRuntimeBox = await runtimeTrigger.boundingBox()
      expect(backBox?.height ?? 0).toBeGreaterThanOrEqual(40)
      expect(actionsBox?.height ?? 0).toBeGreaterThanOrEqual(40)
      expect(mobileRuntimeBox?.height ?? 0).toBeGreaterThanOrEqual(32)

      await backBtn.click()
      await alice.page.waitForURL(/\/c\/me\/threads$/, { timeout: 15_000 })
      await expect(sidebar).toBeVisible({ timeout: 15_000 })
      await expect(row2).toBeVisible({ timeout: 15_000 })
      const mobileRow2Box = await row2.boundingBox()
      expect(mobileRow2Box?.height ?? 0).toBeGreaterThanOrEqual(30)

      // Mobile ServerRail switching Home <-> Threads returns cleanly to full-height sidebars.
      await homeRailBtn.click()
      await alice.page.waitForURL(/\/c\/me$/, { timeout: 15_000 })
      await expect(sidebar).toHaveCount(0, { timeout: 15_000 })
      await threadsRailBtn.click()
      await alice.page.waitForURL(/\/c\/me\/threads$/, { timeout: 15_000 })
      await expect(sidebar).toBeVisible({ timeout: 15_000 })
      await expect(row2).toBeVisible({ timeout: 15_000 })
    } finally {
      await alice.page.setViewportSize({ width: 1280, height: 800 })
    }
  })
})
