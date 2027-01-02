import "../preview/styles.css"
import "../../web/src/components/brand/technostalgia-community.css"

import { flushSync } from "react-dom"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it } from "vitest"
import { page } from "vitest/browser"
import type { FeatureSpotlightCatalogEntry } from "@alook/shared/feature-spotlight"
import { FeatureSpotlightDialog } from "@/components/community/feature-spotlight/feature-spotlight-dialog"
import launchSpec from "../../../scripts/spotlights/locales/alook-2027-01-highlights/spec.json"
import multilingualSceneHtml
  from "../../../scripts/spotlights/locales/alook-2027-01-highlights/scenes/multilingual.html?raw"
import multiDeviceSceneHtml
  from "../../../scripts/spotlights/locales/alook-2027-01-highlights/scenes/multi-device.html?raw"
import alookPageSceneHtml
  from "../../../scripts/spotlights/locales/alook-2027-01-highlights/scenes/alook-page.html?raw"
import partnerThemesSceneHtml
  from "../../../scripts/spotlights/locales/alook-2027-01-highlights/scenes/partner-themes.html?raw"

const RELEASE_SPOTLIGHT: FeatureSpotlightCatalogEntry = {
  id: launchSpec.id,
  releaseVersion: launchSpec.releaseVersion,
  status: "active",
  priority: launchSpec.priority,
  schemaVersion: 1,
  publishedAt: launchSpec.publishedAt,
  expiresAt: launchSpec.expiresAt,
  version: 1,
  updatedAt: launchSpec.publishedAt,
  payload: launchSpec.payload as FeatureSpotlightCatalogEntry["payload"],
}

const SCENE_BUNDLES: Readonly<Record<string, string>> = {
  [launchSpec.payload.slides[0]!.visual.assetKey]: multilingualSceneHtml,
  [launchSpec.payload.slides[1]!.visual.assetKey]: multiDeviceSceneHtml,
  [launchSpec.payload.slides[2]!.visual.assetKey]: alookPageSceneHtml,
  [launchSpec.payload.slides[3]!.visual.assetKey]: partnerThemesSceneHtml,
}

let activeRoot: Root | null = null
let activeHost: HTMLDivElement | null = null

function unmountActive() {
  if (activeRoot) {
    flushSync(() => {
      activeRoot?.unmount()
    })
    activeRoot = null
  }
  activeHost?.remove()
  activeHost = null
}

async function waitSettled() {
  await document.fonts.ready
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  const dialog = document.querySelector<HTMLElement>(
    '[data-testid="community-feature-spotlight-dialog"]',
  )
  if (dialog) {
    await Promise.all(dialog.getAnimations().map((anim) => anim.finished.catch(() => undefined)))
  }
  await new Promise((resolve) => requestAnimationFrame(resolve))
}

async function mountSpotlight({
  width,
  height,
  slideIndex = 0,
  locale = "en",
  dark = false,
  rootFontSize,
}: {
  width: number
  height: number
  slideIndex?: number
  locale?: string
  dark?: boolean
  rootFontSize?: string
}) {
  unmountActive()
  await page.viewport(width, height)
  document.documentElement.style.fontSize = rootFontSize ?? ""
  document.documentElement.className = dark ? "dark" : ""
  document.body.className = dark ? "alook-tn dark" : "alook-tn"
  document.body.style.margin = "0"
  const host = document.createElement("div")
  host.style.width = "100%"
  host.style.minHeight = "100vh"
  document.body.appendChild(host)
  const root = createRoot(host)
  flushSync(() => {
    root.render(
      <FeatureSpotlightDialog
        open
        onOpenChange={() => undefined}
        spotlight={RELEASE_SPOTLIGHT}
        initialSlideIndex={slideIndex}
        locale={locale}
        themeMode={dark ? "dark" : "light"}
        reducedMotion
        resolveSceneBundle={(key) => SCENE_BUNDLES[key] ?? null}
      />,
    )
  })
  activeHost = host
  activeRoot = root
  await waitSettled()
}

function measureSpotlight() {
  const dialog = document.querySelector<HTMLElement>(
    '[data-testid="community-feature-spotlight-dialog"]',
  )!
  const closeBtn = document.querySelector<HTMLElement>(
    '[data-testid="community-feature-spotlight-close"]',
  )!
  const ctaBtn = document.querySelector<HTMLElement>(
    '[data-testid="community-feature-spotlight-cta"]',
  )!
  const footer = document.querySelector<HTMLElement>(
    '[data-slot="spotlight-split-footer"]',
  )!
  const viewport = document.querySelector<HTMLElement>(
    '[data-slot="scroll-area-viewport"]',
  )!
  const stage = document.querySelector<HTMLElement>(
    '[data-slot="spotlight-scene-bundle"]',
  )!
  return {
    dialog,
    dialogRect: dialog.getBoundingClientRect(),
    closeRect: closeBtn.getBoundingClientRect(),
    ctaRect: ctaBtn.getBoundingClientRect(),
    footerRect: footer.getBoundingClientRect(),
    stageRect: stage.getBoundingClientRect(),
    viewport,
  }
}

afterEach(async () => {
  unmountActive()
  document.documentElement.style.fontSize = ""
  document.documentElement.className = ""
  document.body.className = ""
  await page.viewport(390, 844)
})

describe("FeatureSpotlightDialog short-viewport and text-scale fit (real Chromium)", () => {
  it.each([
    { label: "911x512 Win11 1.5x", width: 911, height: 512, maxWidth: 420.5 },
    { label: "853x533 Win11 1.5x", width: 853, height: 533, maxWidth: 420.5 },
  ])(
    "fits all 4 published slides with zero bottom clipping or scrollbar on $label",
    async ({ label, width, height, maxWidth }) => {
      for (let slideIndex = 0; slideIndex < RELEASE_SPOTLIGHT.payload.slides.length; slideIndex += 1) {
        await mountSpotlight({ width, height, slideIndex, locale: "en", dark: slideIndex % 2 === 1 })
        const m = measureSpotlight()

        expect(m.dialogRect.top, `${label} slide ${slideIndex} top`).toBeGreaterThanOrEqual(0)
        expect(m.dialogRect.bottom, `${label} slide ${slideIndex} bottom`).toBeLessThanOrEqual(height + 0.5)
        expect(m.dialogRect.width, `${label} slide ${slideIndex} compact width`).toBeGreaterThanOrEqual(419)
        expect(m.dialogRect.width, `${label} slide ${slideIndex} compact width`).toBeLessThanOrEqual(maxWidth)
        expect(m.stageRect.width, `${label} slide ${slideIndex} @container<=420`).toBeLessThanOrEqual(420.5)
        expect(m.ctaRect.bottom, `${label} slide ${slideIndex} CTA visible`).toBeLessThanOrEqual(height + 0.5)
        expect(m.ctaRect.bottom, `${label} slide ${slideIndex} CTA inside dialog`).toBeLessThanOrEqual(
          m.dialogRect.bottom + 0.5,
        )
        expect(m.closeRect.top, `${label} slide ${slideIndex} close visible`).toBeGreaterThanOrEqual(
          m.dialogRect.top - 0.5,
        )
        expect(
          m.viewport.scrollHeight - m.viewport.clientHeight,
          `${label} slide ${slideIndex} zero overflow`,
        ).toBeLessThanOrEqual(1)
      }
    },
  )

  it.each([
    { label: "1280x800 desktop", width: 1280, height: 800, expectedWidth: 560, rootFontSize: undefined },
    { label: "1280x720 desktop", width: 1280, height: 720, expectedWidth: 560, rootFontSize: undefined },
    { label: "1280x800 xlarge 125%", width: 1280, height: 800, expectedWidth: 560, rootFontSize: "125%" },
    { label: "390x844 mobile", width: 390, height: 844, expectedWidth: 358, rootFontSize: undefined },
  ])(
    "preserves exact geometry without rem inflation on $label",
    async ({ label, width, height, expectedWidth, rootFontSize }) => {
      await mountSpotlight({ width, height, slideIndex: 0, locale: "en", rootFontSize })
      const m = measureSpotlight()

      expect(m.dialogRect.width, `${label} width`).toBeGreaterThanOrEqual(expectedWidth - 1)
      expect(m.dialogRect.width, `${label} width`).toBeLessThanOrEqual(expectedWidth + 1)
      expect(m.dialogRect.top, `${label} top`).toBeGreaterThanOrEqual(0)
      expect(m.dialogRect.bottom, `${label} bottom`).toBeLessThanOrEqual(height + 0.5)
      expect(m.ctaRect.bottom, `${label} CTA`).toBeLessThanOrEqual(height + 0.5)
      expect(m.viewport.scrollHeight - m.viewport.clientHeight, `${label} zero overflow`).toBeLessThanOrEqual(1)
    },
  )

  it("keeps CTA and close button pinned while body scrolls on ultra-short 911x360 viewport", async () => {
    await mountSpotlight({ width: 911, height: 360, slideIndex: 0, locale: "en", dark: true })
    const m = measureSpotlight()

    expect(m.dialogRect.top).toBeGreaterThanOrEqual(0)
    expect(m.dialogRect.bottom).toBeLessThanOrEqual(360.5)
    expect(m.footerRect.bottom).toBeLessThanOrEqual(360.5)
    expect(m.ctaRect.bottom).toBeLessThanOrEqual(360.5)
    expect(m.ctaRect.height).toBeGreaterThanOrEqual(24)
    expect(m.closeRect.top).toBeGreaterThanOrEqual(m.dialogRect.top - 0.5)
    expect(m.viewport.scrollHeight).toBeGreaterThan(m.viewport.clientHeight)
  })
})
