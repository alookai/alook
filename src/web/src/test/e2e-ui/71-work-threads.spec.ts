import { test, expect } from "./_fixtures/case-fixture"
import { CURRENT_COMMUNITY_FIXTURE_HEADERS } from "./_fixtures/business-contract"
import { tid } from "./_fixtures/testids"

// Journey 71 — Home Work Threads (/c/me/threads & /c/me/threads/:id).
// Black-box end-to-end verification of:
// 1. Multi-thread creation, switching, warm reload, Add Project dialog, and Base UI dropdowns.
// 2. Owner-only isolation (stranger 404 opacity across /api/work/* and /api/community/*, cmk_ 403 fail-closed, direct channel send 400).
// 3. Thread deletion and cold-entry recovery on deleted thread URLs.
test.describe("home work threads", () => {
  test("creates and switches multiple threads, enforces owner isolation, and recovers on delete", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser, onCleanup } = actors
    const alice = await asUser("alice")
    const bob = await asUser("bob")

    const createThread = async (title: string, runtime: string) => {
      const res = await alice.page.request.post("/api/work/threads", {
        data: { title, runtime },
      })
      expect(res.status()).toBe(201)
      const body = (await res.json()) as { thread: { channelId: string; title: string; runtime: string } }
      onCleanup(async () => {
        await alice.page.request.delete(`/api/work/threads/${body.thread.channelId}`).catch(() => {})
      })
      return body.thread
    }

    const t1 = await createThread("Alpha Thread", "claude")
    const t2 = await createThread("Beta Thread", "codex")

    // 1. Navigate to /c/me/threads, verify both threads appear and switch smoothly.
    await alice.page.goto(`/c/me/threads/${t1.channelId}`)
    await expect(alice.page.getByTestId(tid.workThreadsSidebar)).toBeVisible({ timeout: 20_000 })
    const row1 = alice.page.getByTestId(tid.workThreadRow(t1.channelId))
    const row2 = alice.page.getByTestId(tid.workThreadRow(t2.channelId))
    await expect(row1).toBeVisible({ timeout: 15_000 })
    await expect(row2).toBeVisible({ timeout: 15_000 })
    const row1Box = await row1.boundingBox()
    expect(row1Box?.width ?? 0).toBeGreaterThan(80)

    // Open Add Project dialog and dismiss cleanly.
    await alice.page.getByTestId(tid.workAddProjectButton).click()
    await expect(alice.page.getByRole("dialog")).toBeVisible({ timeout: 10_000 })
    await alice.page.keyboard.press("Escape")
    await expect(alice.page.getByRole("dialog")).toHaveCount(0)

    // Switch between multiple threads and verify Base UI Runtime/Model dropdown opens without error.
    await alice.page.getByTestId(tid.workThreadRow(t2.channelId)).click()
    await alice.page.waitForURL(new RegExp(`/c/me/threads/${t2.channelId}$`), { timeout: 15_000 })
    await alice.page.getByRole("button", { name: /Codex/i }).first().click()
    await expect(alice.page.getByText("Runtime")).toBeVisible({ timeout: 10_000 })
    await alice.page.keyboard.press("Escape")

    // Switch back to t1 and verify warm reload preserves active thread.
    await alice.page.getByTestId(tid.workThreadRow(t1.channelId)).click()
    await alice.page.waitForURL(new RegExp(`/c/me/threads/${t1.channelId}$`), { timeout: 15_000 })
    await alice.page.reload()
    await expect(alice.page.getByTestId(tid.workThreadRow(t1.channelId))).toBeVisible({ timeout: 20_000 })

    // 2. Security & isolation (black-box HTTP):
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

    // Machine key (`cmk_`) fails closed with 403 on non-work-thread routes.
    const cmkServers = await bob.page.request.get("/api/community/servers", {
      headers: {
        ...CURRENT_COMMUNITY_FIXTURE_HEADERS,
        Authorization: "Bearer cmk_invalid_probe",
        "X-Work-Thread-Id": t1.channelId,
      },
    })
    expect(cmkServers.status()).toBe(403)

    // 3. Delete t1 and verify cold-entry onto deleted URL recovers cleanly.
    const delRes = await alice.page.request.delete(`/api/work/threads/${t1.channelId}`)
    expect(delRes.status()).toBe(204)
    await alice.page.goto(`/c/me/threads/${t1.channelId}`)
    await expect(alice.page.getByTestId(tid.workThreadsSidebar)).toBeVisible({ timeout: 20_000 })
    await expect(alice.page.getByTestId(tid.workThreadRow(t1.channelId))).toHaveCount(0, { timeout: 15_000 })
    await expect(alice.page.getByTestId(tid.workThreadRow(t2.channelId))).toBeVisible({ timeout: 15_000 })
  })
})
