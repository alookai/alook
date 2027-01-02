import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import {
  SPOTLIGHT_SCENE_SRCDOC_CSP,
  type FeatureSpotlightCatalogEntry,
} from "@alook/shared/feature-spotlight"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetFeatureSpotlightSessionForTests } from "@/hooks/community/use-feature-spotlight"
import {
  FeatureSpotlightDialog,
  type FeatureSpotlightDialogProps,
} from "./feature-spotlight-dialog"

const SCENE_KEY_1 = "rel-2612/1111111111111111.html"
const SCENE_KEY_2 = "rel-2612/2222222222222222.html"
const SCENE_KEY_3 = "rel-2612/3333333333333333.html"

const SCENE_HTML_BY_KEY: Readonly<Record<string, string>> = {
  [SCENE_KEY_1]: '<style>.stage{opacity:1}</style><div class="stage" data-scene-id="partner-themes"></div>',
  [SCENE_KEY_2]: '<style>.stage{opacity:1}</style><div class="stage" data-scene-id="multi-device"></div>',
  [SCENE_KEY_3]: '<style>.stage{opacity:1}</style><div class="stage" data-scene-id="alook-page"></div>',
}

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
        headline: {
          en: "Server themes are here",
          "zh-CN": "服务器主题上线了", // cjk-fixture
          "zh-TW": "伺服器主題上線了", // cjk-fixture
          ja: "サーバーテーマが登場", // cjk-fixture
          ko: "서버 테마가 출시되었습니다",
        },
        summary: {
          en: "Give each server its own light and dark visual atmosphere.",
          "zh-CN": "给每个服务器换上专属的明暗配色与氛围。", // cjk-fixture
          "zh-TW": "為每個伺服器換上專屬的明暗配色與氛圍。", // cjk-fixture
        },
        visual: {
          kind: "scene_bundle",
          assetKey: SCENE_KEY_1,
          alt: { en: "Partner themes preview", "zh-CN": "主题预览", "zh-TW": "主題預覽" }, // cjk-fixture
        },
        cta: {
          type: "open_server_settings",
          tab: "appearance",
          fallbackTab: "appearance",
          label: { en: "Try themes", "zh-CN": "试试主题", "zh-TW": "試試主題" }, // cjk-fixture
        },
      },
      {
        headline: { en: "Ready in your menu bar" },
        summary: { en: "Launch quietly at login and wake on new messages." },
        visual: { kind: "scene_bundle", assetKey: SCENE_KEY_2, alt: { en: "Multi-device preview" } },
        cta: {
          type: "open_settings",
          tab: "startup",
          label: { en: "Enable at login" },
        },
      },
      {
        headline: { en: "Share live Alook Pages" },
        summary: { en: "Turn dashboards, docs, and slides into interactive pages." },
        visual: { kind: "scene_bundle", assetKey: SCENE_KEY_3, alt: { en: "Alook Page preview" } },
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
      resolveSceneBundle={(key) => SCENE_HTML_BY_KEY[key] ?? null}
      onCtaAction={onCtaAction}
      onDismiss={onDismiss}
      onSlideChange={onSlideChange}
      {...overrides}
    />,
  )
  return { ...utils, onOpenChange, onCtaAction, onDismiss, onSlideChange }
}

beforeEach(() => {
  resetFeatureSpotlightSessionForTests()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("FeatureSpotlightDialog (Option C)", () => {
  it("renders sandboxed srcDoc iframe, zero eyebrow, manual/keyboard/swipe nav, and Got it fallback", () => {
    const { onSlideChange, onDismiss, onOpenChange } = renderSpotlight({ locale: "en", themeMode: "light" })

    const dialog = screen.getByTestId("community-feature-spotlight-dialog")
    expect(dialog.getAttribute("data-alook")).toBe("bleed-dialog")
    expect(document.querySelector('[data-slot="spotlight-eyebrow"]')).toBeNull()
    expect(screen.getByText("Server themes are here")).toBeTruthy()
    expect(screen.getByTestId("community-feature-spotlight-cta").textContent).toBe("Try themes")

    const stageBox = document.querySelector('[data-slot="spotlight-scene-bundle"]')!
    expect(stageBox.getAttribute("role")).toBe("img")
    expect(stageBox.getAttribute("aria-label")).toBe("Partner themes preview")
    expect(stageBox.getAttribute("data-scene-key")).toBe(SCENE_KEY_1)
    expect(stageBox.getAttribute("data-theme-mode")).toBe("light")

    const iframe = stageBox.querySelector("iframe")!
    expect(iframe.getAttribute("sandbox")).toBe("")
    expect(iframe.getAttribute("tabindex")).toBe("-1")
    expect(iframe.getAttribute("aria-hidden")).toBe("true")
    expect(iframe.className).toContain("pointer-events-none")
    expect(iframe.style.colorScheme).toBe("light")
    const srcDoc = iframe.getAttribute("srcdoc") ?? ""
    expect(srcDoc).toContain(`content="${SPOTLIGHT_SCENE_SRCDOC_CSP}"`)
    expect(srcDoc).toContain('data-theme="light"')
    expect(srcDoc).toContain('data-reduced-motion="false"')
    expect(srcDoc).toContain('data-scene-id="partner-themes"')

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
    expect(
      document.querySelector('[data-slot="spotlight-scene-bundle"]')?.getAttribute("data-scene-key"),
    ).toBe(SCENE_KEY_2)

    // Keyboard ArrowRight -> slide 2 (cta: none -> Got it)
    const root = document.querySelector('[data-slot="spotlight-carousel-root"]')!
    fireEvent.keyDown(root, { key: "ArrowRight" })
    expect(onSlideChange).toHaveBeenLastCalledWith(2)
    expect(
      document.querySelector('[data-slot="spotlight-scene-bundle"]')?.getAttribute("data-scene-key"),
    ).toBe(SCENE_KEY_3)
    expect(screen.getByTestId("community-feature-spotlight-cta").textContent).toBe("Got it")
    expect((screen.getByTestId("community-feature-spotlight-next") as HTMLButtonElement).disabled).toBe(true)

    // Keyboard ArrowLeft & dot click
    fireEvent.keyDown(root, { key: "ArrowLeft" })
    expect(onSlideChange).toHaveBeenLastCalledWith(1)
    fireEvent.click(screen.getByTestId("community-feature-spotlight-dot-0"))
    expect(onSlideChange).toHaveBeenLastCalledWith(0)

    // Touch swipe left -> slide 1, vertical/orphan swipes ignored, swipe right -> slide 0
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

    // Escape closes dialog -> dismissed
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

    rerender(
      <FeatureSpotlightDialog
        open={false}
        onOpenChange={onOpenChange}
        spotlight={MULTI_SLIDE_SPOTLIGHT}
        resolveSceneBundle={(key) => SCENE_HTML_BY_KEY[key] ?? null}
        onDismiss={onDismiss}
      />,
    )
    rerender(
      <FeatureSpotlightDialog
        open
        onOpenChange={onOpenChange}
        spotlight={MULTI_SLIDE_SPOTLIGHT}
        resolveSceneBundle={(key) => SCENE_HTML_BY_KEY[key] ?? null}
        initialSlideIndex={1}
        onDismiss={onDismiss}
      />,
    )
    expect(screen.getByText("Ready in your menu bar")).toBeTruthy()
    fireEvent.click(screen.getByTestId("community-feature-spotlight-close"))
    expect(onDismiss).toHaveBeenLastCalledWith(MULTI_SLIDE_SPOTLIGHT, "dismissed")
  })

  it("syncs dark theme, reducedMotion, BCP-47 locales with Paraglide fallback, and R2 media URLs", () => {
    const { rerender } = renderSpotlight({ locale: "zh-CN", themeMode: "dark", reducedMotion: true })
    expect(screen.getByText("服务器主题上线了")).toBeTruthy() // cjk-fixture
    expect(screen.getByTestId("community-feature-spotlight-cta").textContent).toBe("试试主题") // cjk-fixture
    expect(screen.getByTestId("community-feature-spotlight-close").getAttribute("aria-label")).toBe("关闭") // cjk-fixture

    const iframe = document.querySelector('[data-slot="spotlight-scene-bundle"] iframe') as HTMLIFrameElement
    expect(iframe.style.colorScheme).toBe("dark")
    expect(iframe.getAttribute("srcdoc")).toContain('data-theme="dark" data-reduced-motion="true"')

    // Traditional Chinese tag zh-Hant-TW resolves to zh-TW cleanly
    rerender(
      <FeatureSpotlightDialog
        open
        onOpenChange={vi.fn()}
        spotlight={MULTI_SLIDE_SPOTLIGHT}
        resolveSceneBundle={(key) => SCENE_HTML_BY_KEY[key] ?? null}
        locale="zh-Hant-TW"
      />,
    )
    expect(screen.getByText("伺服器主題上線了")).toBeTruthy() // cjk-fixture

    // Unsupported Paraglide locale (fr-FR) falls back cleanly to English chrome & copy
    rerender(
      <FeatureSpotlightDialog
        open
        onOpenChange={vi.fn()}
        spotlight={MULTI_SLIDE_SPOTLIGHT}
        resolveSceneBundle={(key) => SCENE_HTML_BY_KEY[key] ?? null}
        locale="fr-FR"
        initialSlideIndex={2}
      />,
    )
    expect(screen.getByTestId("community-feature-spotlight-cta").textContent).toBe("Got it")

    // Single-slide R2 media spotlight hides pagination and uses buildSpotlightAssetPublicUrl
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

  it("fetches R2 scene bundles on demand, preloads sibling slides, and fails closed on invalid HTML", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input)
      if (url.endsWith("1111111111111111.html")) return new Response(SCENE_HTML_BY_KEY[SCENE_KEY_1], { status: 200 })
      if (url.endsWith("2222222222222222.html")) return new Response("<script>alert(1)</script>", { status: 200 })
      return new Response(SCENE_HTML_BY_KEY[SCENE_KEY_3], { status: 200 })
    })

    render(
      <FeatureSpotlightDialog
        open
        onOpenChange={vi.fn()}
        spotlight={MULTI_SLIDE_SPOTLIGHT}
        locale="en"
      />,
    )

    await waitFor(() => {
      const iframe = document.querySelector('[data-slot="spotlight-scene-bundle"] iframe')
      expect(iframe?.getAttribute("srcdoc")).toContain('data-scene-id="partner-themes"')
    })
    // Active + sibling slides were preloaded
    expect(fetchSpy).toHaveBeenCalledTimes(3)

    // Slide 1 returned unsafe <script> -> fails closed with zero iframe
    fireEvent.click(screen.getByTestId("community-feature-spotlight-next"))
    await waitFor(() => {
      expect(document.querySelector('[data-slot="spotlight-scene-bundle"] iframe')).toBeNull()
    })

    // Async resolveSceneBundle promise rejection also fails closed cleanly
    cleanup()
    render(
      <FeatureSpotlightDialog
        open
        onOpenChange={vi.fn()}
        spotlight={MULTI_SLIDE_SPOTLIGHT}
        resolveSceneBundle={() => Promise.reject(new Error("boom"))}
        locale="en"
      />,
    )
    await waitFor(() => {
      expect(document.querySelector('[data-slot="spotlight-scene-bundle"] iframe')).toBeNull()
    })
  })

  it("does not poison cache on transient fetch failure and recovers on subsequent retry", async () => {
    const singleSlideSpotlight: FeatureSpotlightCatalogEntry = {
      ...MULTI_SLIDE_SPOTLIGHT,
      payload: {
        ...MULTI_SLIDE_SPOTLIGHT.payload,
        slides: [MULTI_SLIDE_SPOTLIGHT.payload.slides[0]!],
      },
    }
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("transient 503", { status: 503 }))
      .mockResolvedValueOnce(new Response(SCENE_HTML_BY_KEY[SCENE_KEY_1], { status: 200 }))

    const first = render(
      <FeatureSpotlightDialog
        open
        onOpenChange={vi.fn()}
        spotlight={singleSlideSpotlight}
        locale="en"
      />,
    )
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    })
    expect(document.querySelector('[data-slot="spotlight-scene-bundle"] iframe')).toBeNull()

    // Toggling open false -> true on a mounted dialog clears per-open failures and retries cleanly
    first.rerender(
      <FeatureSpotlightDialog
        open={false}
        onOpenChange={vi.fn()}
        spotlight={singleSlideSpotlight}
        locale="en"
      />,
    )
    first.rerender(
      <FeatureSpotlightDialog
        open
        onOpenChange={vi.fn()}
        spotlight={singleSlideSpotlight}
        locale="en"
      />,
    )
    await waitFor(() => {
      const iframe = document.querySelector('[data-slot="spotlight-scene-bundle"] iframe')
      expect(iframe?.getAttribute("srcdoc")).toContain('data-scene-id="partner-themes"')
    })
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    first.unmount()
  })

  it("validates async resolveSceneBundle promises cleanly", async () => {
    const view = render(
      <FeatureSpotlightDialog
        open
        onOpenChange={vi.fn()}
        spotlight={MULTI_SLIDE_SPOTLIGHT}
        locale="en"
        resolveSceneBundle={(key) => Promise.resolve(SCENE_HTML_BY_KEY[key] ?? null)}
      />,
    )
    await waitFor(() => {
      const iframe = document.querySelector('[data-slot="spotlight-scene-bundle"] iframe')
      expect(iframe?.getAttribute("srcdoc")).toContain('data-scene-id="partner-themes"')
    })
    view.unmount()
  })

  it("pins close pill and split footer outside canonical ScrollArea for short viewports", () => {
    renderSpotlight({ locale: "en", themeMode: "light" })

    const dialog = screen.getByTestId("community-feature-spotlight-dialog")
    expect(dialog.className).not.toContain("sm:max-w-140")

    const root = document.querySelector<HTMLElement>('[data-slot="spotlight-carousel-root"]')
    const closeBtn = screen.getByTestId("community-feature-spotlight-close")
    const scrollArea = document.querySelector<HTMLElement>('[data-slot="scroll-area"]')
    const scrollViewport = document.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
    const stage = document.querySelector<HTMLElement>('[data-slot="spotlight-visual-stage"]')
    const copy = document.querySelector<HTMLElement>('[data-slot="spotlight-copy-block"]')
    const footer = document.querySelector<HTMLElement>('[data-slot="spotlight-split-footer"]')

    expect(root).not.toBeNull()
    expect(root?.className).toContain("min-h-0")
    expect(root?.className).toContain("flex-1")
    expect(scrollArea).not.toBeNull()
    expect(scrollViewport).not.toBeNull()
    expect(stage).not.toBeNull()
    expect(copy).not.toBeNull()
    expect(footer).not.toBeNull()

    // Close pill and split footer remain pinned outside the scroll container.
    expect(closeBtn.parentElement).toBe(root)
    expect(scrollArea?.contains(closeBtn)).toBe(false)
    expect(footer?.parentElement).toBe(root)
    expect(scrollArea?.contains(footer!)).toBe(false)
    expect(footer?.className).toContain("shrink-0")

    // Hero stage and copy block live inside the canonical ScrollArea viewport.
    expect(scrollViewport?.contains(stage!)).toBe(true)
    expect(scrollViewport?.contains(copy!)).toBe(true)
  })
})
