import type { Page } from "@playwright/test"
import { expect, test } from "./_fixtures/case-fixture"
import { tid } from "./_fixtures/testids"
import { WEB_URL } from "./_setup/paths"
import { registerCommunityMachinesAndAccountTests } from "./community-cache-first-warm-reload.journey"

registerCommunityMachinesAndAccountTests()

async function assertNoSurfaceOverflow(page: Page, stage: string) {
  await expect(
    page.locator(`[data-testid="${tid.onboardingStepTransition}"][data-transitioning="true"]`),
  ).toHaveCount(0, {
    timeout: 5_000,
  })
  const violations = await page.evaluate((ids) => {
    const surface = document.querySelector<HTMLElement>(`[data-testid="${ids.surface}"]`)
    if (!surface) return ["missing onboarding-surface"]
    const surfaceRect = surface.getBoundingClientRect()
    const issues: string[] = []
    if (document.querySelector('[data-slot="onboarding-backdrop"]')) {
      issues.push("unexpected blocking onboarding-backdrop")
    }
    const viewport = surface.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
    if (viewport && viewport.scrollWidth > viewport.clientWidth + 1) {
      issues.push(`scroll-area-viewport horizontal overflow: scrollWidth=${viewport.scrollWidth} > clientWidth=${viewport.clientWidth}`)
    }
    const selectors = `[data-slot="card"], [data-testid="${ids.prompt}"], a, button`
    for (const el of surface.querySelectorAll<HTMLElement>(selectors)) {
      const style = getComputedStyle(el)
      if (style.display === "none" || style.visibility === "hidden") continue
      const rect = el.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) continue
      if (rect.left < surfaceRect.left - 1 || rect.right > surfaceRect.right + 1) {
        issues.push(
          `${el.tagName.toLowerCase()}[${el.dataset.slot ?? el.dataset.testid ?? el.textContent?.trim().slice(0, 24)}]: left=${rect.left.toFixed(1)} right=${rect.right.toFixed(1)} outside surface [${surfaceRect.left.toFixed(1)}, ${surfaceRect.right.toFixed(1)}]`,
        )
      }
    }
    return issues
  }, { surface: tid.onboardingSurface, prompt: tid.onboardingAgentPrompt })
  expect(violations, `mobile onboarding overflow in ${stage}`).toEqual([])
}

test("mobile onboarding Step 1, Step 2, and Explore preview stay within dialog bounds with zero horizontal overflow", async ({
  caseActors,
}) => {
  test.setTimeout(120_000)
  const actors = await caseActors(["alice"])
  const { page, context } = await actors.asUser("alice")

  await page.setViewportSize({ width: 390, height: 844 })
  await page.emulateMedia({ colorScheme: "light" })
  await context.addCookies([{ name: "is_new_signup", value: "email", url: WEB_URL }])

  await page.goto("/c/me")
  const exploreButton = page.getByRole("button", { name: "On mobile? Explore demo first" })
  await expect(exploreButton).toBeVisible({ timeout: 20_000 })
  await assertNoSurfaceOverflow(page, "step-1-mobile")

  // Verify above-the-fold visibility on 390x844 mobile.
  const exploreBox = await exploreButton.boundingBox()
  expect(exploreBox).not.toBeNull()
  expect(exploreBox!.y + exploreBox!.height).toBeLessThan(844)

  // Explore inline /c/demo preview loads the interactive shell and stays within bounds on mobile.
  await exploreButton.click()
  const explorePreview = page.getByTestId(tid.onboardingExplorePreview)
  await expect(explorePreview).toBeVisible({ timeout: 15_000 })
  await expect(explorePreview.locator("iframe")).toHaveAttribute("src", "/c/demo")
  const demoFrame = explorePreview.frameLocator("iframe")
  await expect(demoFrame.locator('html[data-preview-root="true"]')).toHaveCount(1, { timeout: 15_000 })
  await expect(demoFrame.getByLabel("Alook workspace")).toBeVisible({ timeout: 15_000 })
  await assertNoSurfaceOverflow(page, "explore-mobile")

  // Return to Step 1 and select first AI agent to reach Step 2 mobile cards.
  await page.getByRole("button", { name: "Connect my computer" }).click()
  await expect(exploreButton).toBeVisible({ timeout: 15_000 })
  await expect(
    page.locator(`[data-testid="${tid.onboardingStepTransition}"][data-transitioning="true"]`),
  ).toHaveCount(0, {
    timeout: 5_000,
  })
  await page.getByRole("radio").first().click()
  await expect(page.getByRole("button", { name: "Explore demo first" })).toBeVisible({ timeout: 15_000 })
  const safeButton = page.getByRole("button", { name: "Is this safe?" })
  await expect(safeButton).toBeVisible({ timeout: 15_000 })
  await assertNoSurfaceOverflow(page, "step-2-mobile-light")

  const captureDir = process.env.ALOOK_QA_SCREENSHOT_DIR?.trim()
  if (captureDir) {
    await page.screenshot({ path: `${captureDir}/onboarding-step2-mobile-light.png` })
    await page.emulateMedia({ colorScheme: "dark" })
    await page.waitForTimeout(150)
    await assertNoSurfaceOverflow(page, "step-2-mobile-dark")
    await page.screenshot({ path: `${captureDir}/onboarding-step2-mobile-dark.png` })
    await page.emulateMedia({ colorScheme: "light" })
  }

  await safeButton.click()
  await expect(page.getByText("Alook never automatically uploads your local files.")).toBeVisible({ timeout: 10_000 })
  await expect(page.getByRole("link", { name: "@alook/daemon" })).toHaveCount(0)
  await expect(page.getByRole("link", { name: "Security" })).toHaveCount(0)
})
