import { test, expect } from "./_fixtures/case-fixture"

// Journey 71 — Legacy Workbench routes (/c/me/threads* & /c/work*) redirect to /c/me/bots.

test.describe("legacy workbench redirects", () => {
  test("redirects /c/me/threads* and /c/work* to /c/me/bots without 404", async ({ caseActors }) => {
    const actors = await caseActors(["alice"])
    const alice = await actors.asUser("alice")

    for (const legacyPath of [
      "/c/me/threads",
      "/c/me/threads/legacy_wt_1",
      "/c/work",
      "/c/work/legacy_wt_2",
    ]) {
      const response = await alice.page.goto(legacyPath, { waitUntil: "domcontentloaded" })
      expect(response?.status() ?? 0).toBeLessThan(400)
      await expect(alice.page).toHaveURL(/\/c\/me\/bots(?:$|[?#])/, { timeout: 15_000 })
    }
  })
})
