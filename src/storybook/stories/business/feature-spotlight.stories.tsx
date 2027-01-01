import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import type { FeatureSpotlightCatalogEntry } from "@alook/shared/feature-spotlight"
import { expect, fn, waitFor } from "storybook/test"
import { RotateCcw } from "@/components/icons/lucide"
import { Button } from "../../../web/src/components/ui/button"
import {
  FeatureSpotlightDialog,
  type FeatureSpotlightDialogProps,
} from "@/components/community/feature-spotlight/feature-spotlight-dialog"
import launchSpec from "../../../../scripts/spotlights/locales/alook-2027-01-highlights/spec.json"
import multilingualSceneHtml
  from "../../../../scripts/spotlights/locales/alook-2027-01-highlights/scenes/multilingual.html?raw"
import multiDeviceSceneHtml
  from "../../../../scripts/spotlights/locales/alook-2027-01-highlights/scenes/multi-device.html?raw"
import alookPageSceneHtml
  from "../../../../scripts/spotlights/locales/alook-2027-01-highlights/scenes/alook-page.html?raw"
import partnerThemesSceneHtml
  from "../../../../scripts/spotlights/locales/alook-2027-01-highlights/scenes/partner-themes.html?raw"

const RELEASE_SPOTLIGHT_FIXTURE: FeatureSpotlightCatalogEntry = {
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

const SCENE_BUNDLE_MAP: Readonly<Record<string, string>> = {
  [launchSpec.payload.slides[0]!.visual.assetKey]: multilingualSceneHtml,
  [launchSpec.payload.slides[1]!.visual.assetKey]: multiDeviceSceneHtml,
  [launchSpec.payload.slides[2]!.visual.assetKey]: alookPageSceneHtml,
  [launchSpec.payload.slides[3]!.visual.assetKey]: partnerThemesSceneHtml,
}

const LIGHT_MEDIA_SVG = `data:image/svg+xml;utf8,${encodeURIComponent(
  "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 560 350'>"
    + "<rect width='560' height='350' fill='#f3efe6'/>"
    + "<rect x='64' y='52' width='432' height='246' rx='18' fill='#ffffff' stroke='#dfd8ca' stroke-width='2'/>"
    + "<rect x='96' y='88' width='140' height='16' rx='8' fill='#2d2de6'/>"
    + "<rect x='96' y='124' width='320' height='12' rx='6' fill='#d6cfc1'/>"
    + "<rect x='96' y='152' width='240' height='12' rx='6' fill='#e3ddd0'/>"
    + "<rect x='96' y='198' width='368' height='64' rx='12' fill='#f5f2ea'/>"
    + "</svg>",
)}`

const DARK_MEDIA_SVG = `data:image/svg+xml;utf8,${encodeURIComponent(
  "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 560 350'>"
    + "<rect width='560' height='350' fill='#14161d'/>"
    + "<rect x='64' y='52' width='432' height='246' rx='18' fill='#1d212d' stroke='#2e3447' stroke-width='2'/>"
    + "<rect x='96' y='88' width='140' height='16' rx='8' fill='#7484ff'/>"
    + "<rect x='96' y='124' width='320' height='12' rx='6' fill='#3b4259'/>"
    + "<rect x='96' y='152' width='240' height='12' rx='6' fill='#2d3345'/>"
    + "<rect x='96' y='198' width='368' height='64' rx='12' fill='#161923'/>"
    + "</svg>",
)}`

const MEDIA_ASSET_MAP: Readonly<Record<string, string>> = {
  "rel-media/0123456789abcdef.webp": LIGHT_MEDIA_SVG,
  "rel-media/fedcba9876543210.webp": DARK_MEDIA_SVG,
}

const MEDIA_SPOTLIGHT_FIXTURE: FeatureSpotlightCatalogEntry = {
  ...RELEASE_SPOTLIGHT_FIXTURE,
  id: "rel-media",
  payload: {
    ...RELEASE_SPOTLIGHT_FIXTURE.payload,
    slides: [
      {
        headline: { en: "R2 Media Slide Preview", "zh-CN": "静态素材幻灯片" }, // cjk-fixture
        summary: {
          en: "Supports verified light and dark raster artwork straight from CDN.",
          "zh-CN": "支持直接展示经过校验的明暗双模式图片素材。", // cjk-fixture
        },
        visual: {
          kind: "media",
          format: "webp",
          assetKeyLight: "rel-media/0123456789abcdef.webp",
          assetKeyDark: "rel-media/fedcba9876543210.webp",
          alt: { en: "Feature spotlight raster artwork preview", "zh-CN": "功能亮点图片预览" }, // cjk-fixture
        },
        cta: {
          type: "open_panel",
          panelId: "tasks",
          label: { en: "Open tasks", "zh-CN": "查看任务" }, // cjk-fixture
        },
      },
    ],
  },
}

const STORY_LOCALES = ["en", "zh-CN", "zh-TW", "ja", "ko"] as const

function SpotlightModalPreview({
  spotlight = RELEASE_SPOTLIGHT_FIXTURE,
  initialSlideIndex = 0,
  locale = "en",
  reducedMotion = false,
  interactiveToolbar = false,
  onCtaAction,
  onDismiss,
}: {
  readonly spotlight?: FeatureSpotlightCatalogEntry
  readonly initialSlideIndex?: number
  readonly locale?: string
  readonly reducedMotion?: boolean
  readonly interactiveToolbar?: boolean
  readonly onCtaAction?: FeatureSpotlightDialogProps["onCtaAction"]
  readonly onDismiss?: FeatureSpotlightDialogProps["onDismiss"]
}) {
  const [open, setOpen] = useState(true)
  const [replayKey, setReplayKey] = useState(0)
  const [activeLocale, setActiveLocale] = useState<string>(locale)
  return (
    <div className="relative flex min-h-screen w-full items-center justify-center bg-background p-4 text-foreground">
      {!open ? (
        <Button type="button" onClick={() => setOpen(true)}>
          Reopen spotlight
        </Button>
      ) : null}
      {interactiveToolbar ? (
        <div
          className={[
            "fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 items-center gap-1.5",
            "rounded-full border border-border bg-popover px-3 py-1.5 shadow-md",
          ].join(" ")}
        >
          {STORY_LOCALES.map((loc) => (
            <Button
              key={loc}
              type="button"
              variant={activeLocale === loc ? "default" : "ghost"}
              size="sm"
              onClick={() => setActiveLocale(loc)}
            >
              {loc}
            </Button>
          ))}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setOpen(true)
              setReplayKey((k) => k + 1)
            }}
          >
            <RotateCcw className="size-3.5" aria-hidden="true" />
            <span>Replay</span>
          </Button>
        </div>
      ) : null}
      <FeatureSpotlightDialog
        open={open}
        onOpenChange={setOpen}
        spotlight={spotlight}
        initialSlideIndex={initialSlideIndex}
        sceneReplayKey={replayKey}
        locale={activeLocale}
        reducedMotion={reducedMotion}
        resolveAssetUrl={(key) => MEDIA_ASSET_MAP[key] ?? ""}
        resolveSceneBundle={(key) => SCENE_BUNDLE_MAP[key] ?? null}
        onCtaAction={onCtaAction}
        onDismiss={onDismiss}
      />
    </div>
  )
}

const meta = {
  title: "Web/Business/Feature spotlight",
  component: SpotlightModalPreview,
  parameters: { layout: "fullscreen" },
  args: {
    onCtaAction: fn(),
    onDismiss: fn(),
  },
} satisfies Meta<typeof SpotlightModalPreview>

export default meta
type Story = StoryObj<typeof meta>

export const InteractivePlayground: Story = {
  globals: { theme: "light" },
  args: { interactiveToolbar: true },
}

export const DesktopMultilingualLight: Story = {
  globals: { theme: "light" },
  args: { initialSlideIndex: 0, locale: "en", reducedMotion: true },
}

export const DesktopMultilingualDark: Story = {
  globals: { theme: "dark" },
  args: { initialSlideIndex: 0, locale: "en", reducedMotion: true },
}

export const DesktopMultiDeviceLight: Story = {
  globals: { theme: "light" },
  args: { initialSlideIndex: 1, locale: "en", reducedMotion: true },
}

export const DesktopMultiDeviceDark: Story = {
  globals: { theme: "dark" },
  args: { initialSlideIndex: 1, locale: "en", reducedMotion: true },
}

export const DesktopAlookPageLight: Story = {
  globals: { theme: "light" },
  args: { initialSlideIndex: 2, locale: "en", reducedMotion: true },
}

export const DesktopAlookPageDark: Story = {
  globals: { theme: "dark" },
  args: { initialSlideIndex: 2, locale: "en", reducedMotion: true },
}

export const DesktopPartnerThemesLight: Story = {
  globals: { theme: "light" },
  args: { initialSlideIndex: 3, locale: "en", reducedMotion: true },
}

export const DesktopPartnerThemesDark: Story = {
  globals: { theme: "dark" },
  args: { initialSlideIndex: 3, locale: "en", reducedMotion: true },
}

export const MobileCompactLight: Story = {
  globals: { theme: "light", viewport: { value: "mobile2" } },
  args: { initialSlideIndex: 0, locale: "en", reducedMotion: true },
}

export const MobileCompactDark: Story = {
  globals: { theme: "dark", viewport: { value: "mobile2" } },
  args: { initialSlideIndex: 0, locale: "en", reducedMotion: true },
  play: async () => {
    const prevFontSize = document.documentElement.style.fontSize
    document.documentElement.style.fontSize = "125%"
    try {
      await waitFor(async () => {
        const footer = document.querySelector<HTMLElement>('[data-slot="spotlight-split-footer"]')
        const headline = document.querySelector<HTMLElement>('[data-slot="spotlight-copy-block"] h2')
        await expect(footer).not.toBeNull()
        await expect(headline).not.toBeNull()
        await expect(footer!.scrollWidth - footer!.clientWidth).toBeLessThanOrEqual(0)
        await expect(getComputedStyle(footer!).borderTopWidth).toBe("0px")
        await expect(parseFloat(getComputedStyle(headline!).fontSize)).toBeGreaterThanOrEqual(24)
      })
    } finally {
      document.documentElement.style.fontSize = prevFontSize
    }
  },
}

export const DesktopZhCnLight: Story = {
  globals: { theme: "light" },
  args: { initialSlideIndex: 0, locale: "zh-CN", reducedMotion: true },
}

export const DesktopZhCnDark: Story = {
  globals: { theme: "dark" },
  args: { initialSlideIndex: 0, locale: "zh-CN", reducedMotion: true },
}

export const MobileZhCnLight: Story = {
  globals: { theme: "light", viewport: { value: "mobile2" } },
  args: { initialSlideIndex: 0, locale: "zh-CN", reducedMotion: true },
}

export const MobileZhCnDark: Story = {
  globals: { theme: "dark", viewport: { value: "mobile2" } },
  args: { initialSlideIndex: 0, locale: "zh-CN", reducedMotion: true },
}

export const MediaSlideLight: Story = {
  globals: { theme: "light" },
  args: { spotlight: MEDIA_SPOTLIGHT_FIXTURE, locale: "en" },
}

export const MediaSlideDark: Story = {
  globals: { theme: "dark" },
  args: { spotlight: MEDIA_SPOTLIGHT_FIXTURE, locale: "en" },
}
