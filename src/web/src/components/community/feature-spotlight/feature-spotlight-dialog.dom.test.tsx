import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { FeatureSpotlightCatalogEntry } from "@alook/shared/feature-spotlight"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  FeatureSpotlightDialog,
  type FeatureSpotlightDialogProps,
} from "./feature-spotlight-dialog"

const MULTI_SLIDE_SPOTLIGHT: FeatureSpotlightCatalogEntry = {
  id: "rel-2612",
  releaseVersion: "26.12",
  status: "active",
  priority: 100,
  schemaVersion: 1,
  publishedAt: "2026-12-30T00:00:00.000Z",
  expiresAt: "2027-01-30T00:00:00.000Z",
  version: 1,
  updatedAt: "2026-12-30T00:00:00.000Z",
  payload: {
    schemaVersion: 1,
    platforms: ["web", "desktop", "mobile"],
    minAccountAgeHours: 24,
    allowIfSentMessage: true,
    slides: [
      {
        headline: { en: "Server themes are here", "zh-CN": "服务器主题上线了" }, // cjk-fixture
        summary: {
          en: "Give each server its own light and dark visual atmosphere.",
          "zh-CN": "给每个服务器换上专属的明暗配色与氛围。", // cjk-fixture
        },
        visual: { kind: "scene", sceneId: "partner-themes" },
        cta: {
          type: "open_server_settings",
          tab: "appearance",
          fallbackTab: "appearance",
          label: { en: "Try themes", "zh-CN": "试试主题" }, // cjk-fixture
        },
      },
      {
        headline: { en: "Ready in your menu bar" },
        summary: { en: "Launch quietly at login and wake on new messages." },
        visual: { kind: "scene", sceneId: "desktop-silent-launch" },
        cta: {
          type: "open_settings",
          tab: "startup",
          label: { en: "Enable at login" },
        },
      },
      {
        headline: { en: "Glance from your home screen" },
        summary: { en: "Track live bot runs and unread mentions at a glance." },
        visual: { kind: "scene", sceneId: "mobile-widgets" },
        cta: { type: "none" },
      },
    ],
  },
}

const MEDIA_SPOTLIGHT: FeatureSpotlightCatalogEntry = {
  ...MULTI_SLIDE_SPOTLIGHT,
  id: "rel-media",
  payload: {
    ...MULTI_SLIDE_SPOTLIGHT.payload,
    slides: [
      {
        headline: { en: "Media highlight" },
        summary: { en: "Verified R2 raster artwork." },
        visual: {
          kind: "media",
          format: "webp",
          assetKeyLight: "rel-media/0123456789abcdef.webp",
          assetKeyDark: "rel-media/fedcba9876543210.webp",
          alt: { en: "Light and dark artwork preview" },
        },
        cta: { type: "open_panel", panelId: "tasks", label: { en: "Open tasks" } },
      },
    ],
  },
}

function renderSpotlight(overrides: Partial<FeatureSpotlightDialogProps> = {}) {
  const onOpenChange = vi.fn()
  const onCtaAction = vi.fn()
  const onDismiss = vi.fn()
  const onSlideChange = vi.fn()
  const utils = render(
    <FeatureSpotlightDialog
      open
      onOpenChange={onOpenChange}
      spotlight={MULTI_SLIDE_SPOTLIGHT}
      onCtaAction={onCtaAction}
      onDismiss={onDismiss}
      onSlideChange={onSlideChange}
      {...overrides}
    />,
  )
  return { ...utils, onOpenChange, onCtaAction, onDismiss, onSlideChange }
}

afterEach(() => {
  cleanup()
})

describe("FeatureSpotlightDialog (Option C)", () => {
  it("renders fullBleed dialog with zero eyebrow, manual nav, keyboard/swipe nav, and Got it fallback", () => {
    const { onSlideChange, onDismiss, onOpenChange } = renderSpotlight({ locale: "en" })

    const dialog = screen.getByTestId("community-feature-spotlight-dialog")
    expect(dialog.getAttribute("data-alook")).toBe("bleed-dialog")
    expect(document.querySelector('[data-slot="spotlight-eyebrow"]')).toBeNull()
    expect(screen.getByText("Server themes are here")).toBeTruthy()
    expect(screen.getByTestId("community-feature-spotlight-cta").textContent).toBe("Try themes")
    expect(document.querySelector('[data-scene-id="partner-themes"]')).not.toBeNull()

    // Prev disabled at slide 0; click Next -> slide 1 -> click Prev -> slide 0 -> Next -> slide 1
    const prevBtn = screen.getByTestId("community-feature-spotlight-prev") as HTMLButtonElement
    const nextBtn = screen.getByTestId("community-feature-spotlight-next") as HTMLButtonElement
    expect(prevBtn.disabled).toBe(true)
    fireEvent.click(nextBtn)
    expect(onSlideChange).toHaveBeenCalledWith(1)
    fireEvent.click(prevBtn)
    expect(onSlideChange).toHaveBeenLastCalledWith(0)
    fireEvent.click(nextBtn)
    expect(screen.getByText("Ready in your menu bar")).toBeTruthy()
    expect(document.querySelector('[data-scene-id="desktop-silent-launch"]')).not.toBeNull()

    // Keyboard ArrowRight -> slide 2 (cta: none -> Got it)
    const root = document.querySelector('[data-slot="spotlight-carousel-root"]')!
    fireEvent.keyDown(root, { key: "ArrowRight" })
    expect(onSlideChange).toHaveBeenLastCalledWith(2)
    expect(document.querySelector('[data-scene-id="mobile-widgets"]')).not.toBeNull()
    expect(screen.getByTestId("community-feature-spotlight-cta").textContent).toBe("Got it")
    expect((screen.getByTestId("community-feature-spotlight-next") as HTMLButtonElement).disabled).toBe(true)

    // Keyboard ArrowLeft & dot click
    fireEvent.keyDown(root, { key: "ArrowLeft" })
    expect(onSlideChange).toHaveBeenLastCalledWith(1)
    fireEvent.click(screen.getByTestId("community-feature-spotlight-dot-0"))
    expect(onSlideChange).toHaveBeenLastCalledWith(0)

    // Touch swipe left -> slide 1, swipe right -> slide 0, vertical/orphan swipes ignored
    const stage = document.querySelector('[data-slot="spotlight-visual-stage"]')!
    fireEvent.touchEnd(stage, { changedTouches: [] })
    fireEvent.touchStart(stage, { touches: [{ clientX: 200, clientY: 100 }] })
    fireEvent.touchEnd(stage, { changedTouches: [{ clientX: 120, clientY: 105 }] })
    expect(onSlideChange).toHaveBeenLastCalledWith(1)
    fireEvent.touchStart(stage, { touches: [{ clientX: 100, clientY: 100 }] })
    fireEvent.touchEnd(stage, { changedTouches: [{ clientX: 105, clientY: 220 }] })
    expect(onSlideChange).toHaveBeenLastCalledWith(1)
    fireEvent.touchStart(stage, { touches: [{ clientX: 100, clientY: 100 }] })
    fireEvent.touchEnd(stage, { changedTouches: [{ clientX: 190, clientY: 104 }] })
    expect(onSlideChange).toHaveBeenLastCalledWith(0)

    // Escape key closes dialog via onOpenChange(false) -> dismissed
    fireEvent.keyDown(dialog, { key: "Escape" })
    expect(onDismiss).toHaveBeenCalledWith(MULTI_SLIDE_SPOTLIGHT, "dismissed")
    expect(onOpenChange).toHaveBeenCalledWith(false)

    // Clicking Got it on slide 2 dismisses with action "completed"
    fireEvent.click(screen.getByTestId("community-feature-spotlight-dot-2"))
    fireEvent.click(screen.getByTestId("community-feature-spotlight-cta"))
    expect(onDismiss).toHaveBeenLastCalledWith(MULTI_SLIDE_SPOTLIGHT, "completed")
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("emits cta_clicked with action payload, handles close button dismiss, and resets on reopen", () => {
    const { rerender, onCtaAction, onDismiss, onOpenChange } = renderSpotlight({ locale: "en" })

    fireEvent.click(screen.getByTestId("community-feature-spotlight-cta"))
    expect(onDismiss).toHaveBeenCalledWith(MULTI_SLIDE_SPOTLIGHT, "cta_clicked")
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onCtaAction).toHaveBeenCalledWith(
      MULTI_SLIDE_SPOTLIGHT,
      MULTI_SLIDE_SPOTLIGHT.payload.slides[0],
      MULTI_SLIDE_SPOTLIGHT.payload.slides[0]!.cta,
    )

    // Close -> reopen resets slide index to initialSlideIndex
    rerender(
      <FeatureSpotlightDialog
        open={false}
        onOpenChange={onOpenChange}
        spotlight={MULTI_SLIDE_SPOTLIGHT}
        onDismiss={onDismiss}
      />,
    )
    rerender(
      <FeatureSpotlightDialog
        open
        onOpenChange={onOpenChange}
        spotlight={MULTI_SLIDE_SPOTLIGHT}
        initialSlideIndex={1}
        onDismiss={onDismiss}
      />,
    )
    expect(screen.getByText("Ready in your menu bar")).toBeTruthy()
    fireEvent.click(screen.getByTestId("community-feature-spotlight-close"))
    expect(onDismiss).toHaveBeenLastCalledWith(MULTI_SLIDE_SPOTLIGHT, "dismissed")
  })

  it("renders zh-CN localized copy with English fallback, reducedMotion attribute, and R2 media URLs", () => {
    const { rerender } = renderSpotlight({ locale: "zh-CN", reducedMotion: true })
    expect(screen.getByText("服务器主题上线了")).toBeTruthy() // cjk-fixture
    expect(screen.getByTestId("community-feature-spotlight-cta").textContent).toBe("试试主题") // cjk-fixture
    expect(screen.getByTestId("community-feature-spotlight-close").getAttribute("aria-label")).toBe("关闭") // cjk-fixture
    expect(screen.getByTestId("community-feature-spotlight-dot-0").getAttribute("aria-label")).toBe("第 1 / 3 页") // cjk-fixture
    expect(document.querySelector('[data-slot="spotlight-carousel-controls"]')?.getAttribute("aria-label")).toBe("版本亮点") // cjk-fixture
    expect(document.querySelector('[data-scene-id="partner-themes"]')?.getAttribute("data-reduced-motion")).toBe("true")

    // Slide 2 uses Paraglide zh-CN fallback when cta.type === "none"
    fireEvent.click(screen.getByTestId("community-feature-spotlight-dot-2"))
    expect(screen.getByTestId("community-feature-spotlight-cta").textContent).toBe("知道了") // cjk-fixture

    // Slide 1 lacks zh-CN translation -> falls back cleanly to English
    fireEvent.click(screen.getByTestId("community-feature-spotlight-prev"))
    expect(screen.getByText("Ready in your menu bar")).toBeTruthy()

    // Single-slide R2 media spotlight hides pagination and uses buildSpotlightAssetPublicUrl by default
    rerender(
      <FeatureSpotlightDialog
        open
        onOpenChange={vi.fn()}
        spotlight={MEDIA_SPOTLIGHT}
        locale="en"
      />,
    )
    expect(document.querySelector('[data-slot="spotlight-carousel-controls"]')).toBeNull()
    const imgs = document.querySelectorAll('[data-slot="spotlight-media"] img')
    expect(imgs).toHaveLength(2)
    expect(imgs[0]?.getAttribute("src")).toBe("/api/public/spotlights/assets/rel-media/0123456789abcdef.webp")
    expect(imgs[1]?.getAttribute("src")).toBe("/api/public/spotlights/assets/rel-media/fedcba9876543210.webp")
    expect(imgs[0]?.getAttribute("alt")).toBe("Light and dark artwork preview")

    // Light-only media slide renders a single image
    rerender(
      <FeatureSpotlightDialog
        open
        onOpenChange={vi.fn()}
        spotlight={{
          ...MEDIA_SPOTLIGHT,
          id: "rel-media-light",
          payload: {
            ...MEDIA_SPOTLIGHT.payload,
            slides: [{
              ...MEDIA_SPOTLIGHT.payload.slides[0]!,
              visual: {
                kind: "media",
                format: "webp",
                assetKeyLight: "rel-media-light/0123456789abcdef.webp",
                alt: { en: "Single artwork" },
              },
            }],
          },
        }}
        locale="en"
      />,
    )
    expect(document.querySelectorAll('[data-slot="spotlight-media"] img')).toHaveLength(1)
  })
})
