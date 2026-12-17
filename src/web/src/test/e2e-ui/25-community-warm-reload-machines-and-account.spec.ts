import type { Page } from "@playwright/test"
import { expect, test } from "./_fixtures/case-fixture"
import { tid } from "./_fixtures/testids"
import { registerCommunityMachinesAndAccountTests } from "./community-cache-first-warm-reload.journey"

registerCommunityMachinesAndAccountTests()

async function assertNoDialogOverflow(page: Page, stage: string) {
  const violations = await page.evaluate((dialogTestId) => {
    const surface = document.querySelector<HTMLElement>(`[data-testid="${dialogTestId}"]`)
    if (!surface) return [`missing ${dialogTestId}`]
    const surfaceRect = surface.getBoundingClientRect()
    const issues: string[] = []
    if (document.documentElement.scrollWidth > window.innerWidth + 1) {
      issues.push(`page horizontal overflow: scrollWidth=${document.documentElement.scrollWidth} > innerWidth=${window.innerWidth}`)
    }
    for (const el of surface.querySelectorAll<HTMLElement>("a, button")) {
      const style = getComputedStyle(el)
      if (style.display === "none" || style.visibility === "hidden") continue
      const rect = el.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) continue
      if (rect.left < surfaceRect.left - 1 || rect.right > surfaceRect.right + 1) {
        issues.push(
          `${el.tagName.toLowerCase()}[${el.dataset.testid ?? el.textContent?.trim().slice(0, 24)}]: left=${rect.left.toFixed(1)} right=${rect.right.toFixed(1)} outside surface [${surfaceRect.left.toFixed(1)}, ${surfaceRect.right.toFixed(1)}]`,
        )
      }
    }
    return issues
  }, tid.webMobileWelcomeDialog)
  expect(violations, `mobile welcome dialog overflow in ${stage}`).toEqual([])
}

test("mobile Web welcome modal stays within dialog bounds and dismisses cleanly on chat choice", async ({
  caseActors,
}) => {
  test.setTimeout(120_000)
  const actors = await caseActors(["alice"])
  const { page } = await actors.asUser("alice", {
    allowFirstRunPrompt: true,
    viewport: { width: 390, height: 844 },
  })

  await page.emulateMedia({ colorScheme: "light" })
  await page.goto("/c/me")

  const dialog = page.getByTestId(tid.webMobileWelcomeDialog)
  await expect(dialog).toBeVisible({ timeout: 20_000 })
  const botsChoice = page.getByTestId(tid.webMobileWelcomeBots)
  const chatChoice = page.getByTestId(tid.webMobileWelcomeChat)
  await expect(botsChoice).toBeVisible()
  await expect(chatChoice).toBeVisible()
  await assertNoDialogOverflow(page, "mobile-welcome-light")

  const chatBox = await chatChoice.boundingBox()
  expect(chatBox).not.toBeNull()
  expect(chatBox!.y + chatBox!.height).toBeLessThan(844)

  await page.emulateMedia({ colorScheme: "dark" })
  await assertNoDialogOverflow(page, "mobile-welcome-dark")
  await page.emulateMedia({ colorScheme: "light" })

  await chatChoice.click()
  await expect(dialog).toHaveCount(0)
})
