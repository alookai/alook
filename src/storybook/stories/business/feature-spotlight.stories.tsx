import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import type { FeatureSpotlightCatalogEntry } from "@alook/shared/feature-spotlight"
import { fn } from "storybook/test"
import { RotateCcw } from "@/components/icons/lucide"
import { Button } from "../../../web/src/components/ui/button"
import {
  FeatureSpotlightDialog,
  type FeatureSpotlightDialogProps,
} from "@/components/community/feature-spotlight/feature-spotlight-dialog"

const RELEASE_SPOTLIGHT_FIXTURE: FeatureSpotlightCatalogEntry = {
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
    platforms: ["web", "desktop", "mobile", "ios", "android"],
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
        headline: { en: "Ready in your menu bar", "zh-CN": "常驻菜单栏，随叫随到" }, // cjk-fixture
        summary: {
          en: "Launch quietly at login and wake on new messages.",
          "zh-CN": "开机静默启动，有新消息时第一时间唤醒。", // cjk-fixture
        },
        visual: { kind: "scene", sceneId: "desktop-silent-launch" },
        cta: {
          type: "open_settings",
          tab: "startup",
          label: { en: "Enable at login", "zh-CN": "开启自启" }, // cjk-fixture
        },
      },
      {
        headline: { en: "Glance from your home screen", "zh-CN": "桌面小组件一目了然" }, // cjk-fixture
        summary: {
          en: "Track live bot runs and unread mentions at a glance.",
          "zh-CN": "不用打开应用，实时看清任务进度和未读消息。", // cjk-fixture
        },
        visual: { kind: "scene", sceneId: "mobile-widgets" },
        cta: { type: "none" },
      },
    ],
  },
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
  readonly locale?: "en" | "zh-CN"
  readonly reducedMotion?: boolean
  readonly interactiveToolbar?: boolean
  readonly onCtaAction?: FeatureSpotlightDialogProps["onCtaAction"]
  readonly onDismiss?: FeatureSpotlightDialogProps["onDismiss"]
}) {
  const [open, setOpen] = useState(true)
  const [replayKey, setReplayKey] = useState(0)
  const [activeLocale, setActiveLocale] = useState<"en" | "zh-CN">(locale)
  return (
    <div className="relative flex min-h-screen w-full items-center justify-center bg-background p-4 text-foreground">
      {!open ? (
        <Button type="button" onClick={() => setOpen(true)}>
          Reopen spotlight
        </Button>
      ) : null}
      {interactiveToolbar ? (
        <div className="fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 items-center gap-2 rounded-full border border-border bg-popover px-3 py-1.5 shadow-md">
          <Button
            type="button"
            variant={activeLocale === "en" ? "default" : "ghost"}
            size="sm"
            onClick={() => setActiveLocale("en")}
          >
            EN
          </Button>
          <Button
            type="button"
            variant={activeLocale === "zh-CN" ? "default" : "ghost"}
            size="sm"
            onClick={() => setActiveLocale("zh-CN")}
          >
            中文{/* cjk-fixture */}
          </Button>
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

export const DesktopPartnerThemesLight: Story = {
  globals: { theme: "light" },
  args: { initialSlideIndex: 0, locale: "en" },
}

export const DesktopPartnerThemesDark: Story = {
  globals: { theme: "dark" },
  args: { initialSlideIndex: 0, locale: "en" },
}

export const DesktopSilentLaunchLight: Story = {
  globals: { theme: "light" },
  args: { initialSlideIndex: 1, locale: "en" },
}

export const DesktopSilentLaunchDark: Story = {
  globals: { theme: "dark" },
  args: { initialSlideIndex: 1, locale: "en" },
}

export const DesktopMobileWidgetsLight: Story = {
  globals: { theme: "light" },
  args: { initialSlideIndex: 2, locale: "en" },
}

export const DesktopMobileWidgetsDark: Story = {
  globals: { theme: "dark" },
  args: { initialSlideIndex: 2, locale: "en" },
}

export const MobileCompactLight: Story = {
  globals: { theme: "light", viewport: { value: "mobile2" } },
  args: { initialSlideIndex: 0, locale: "en" },
}

export const MobileCompactDark: Story = {
  globals: { theme: "dark", viewport: { value: "mobile2" } },
  args: { initialSlideIndex: 0, locale: "en" },
}

export const DesktopZhCnLight: Story = {
  globals: { theme: "light" },
  args: { initialSlideIndex: 0, locale: "zh-CN" },
}

export const DesktopZhCnDark: Story = {
  globals: { theme: "dark" },
  args: { initialSlideIndex: 0, locale: "zh-CN" },
}

export const MobileZhCnLight: Story = {
  globals: { theme: "light", viewport: { value: "mobile2" } },
  args: { initialSlideIndex: 0, locale: "zh-CN" },
}

export const MobileZhCnDark: Story = {
  globals: { theme: "dark", viewport: { value: "mobile2" } },
  args: { initialSlideIndex: 0, locale: "zh-CN" },
}

export const MediaSlideLight: Story = {
  globals: { theme: "light" },
  args: { spotlight: MEDIA_SPOTLIGHT_FIXTURE, locale: "en" },
}

export const MediaSlideDark: Story = {
  globals: { theme: "dark" },
  args: { spotlight: MEDIA_SPOTLIGHT_FIXTURE, locale: "en" },
}
