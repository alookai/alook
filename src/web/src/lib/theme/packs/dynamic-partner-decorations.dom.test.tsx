import { beforeEach, describe, expect, it, vi } from "vitest"
import type { PartnerThemeCatalogEntry } from "@alook/shared/partner-theme-pack"
import { render, waitFor } from "@/test/react-dom-harness"

const mockMediaCache = vi.hoisted(() => ({
  peekThemeAssetUrl: vi.fn<(url: string) => string | null>(() => null),
  resolveThemeAssetUrl: vi.fn<(url: string) => Promise<string | null>>(async () => null),
  retainUrl: vi.fn<(url: string | undefined) => () => void>(() => () => {}),
}))

vi.mock("@/lib/media-cache", () => ({
  mediaCache: mockMediaCache,
}))

import { createDynamicPartnerDecorations } from "./dynamic-partner-decorations"

function makeEntry(
  id: string,
  decoration: PartnerThemeCatalogEntry["config"]["decoration"],
  version = 1,
): PartnerThemeCatalogEntry {
  return {
    id,
    label: "Partner Demo",
    description: "Partner demo theme",
    status: "active",
    sortOrder: 10,
    schemaVersion: 1,
    version,
    updatedAt: "2026-12-30T00:00:00.000Z",
    config: {
      schemaVersion: 1,
      tokens: {
        light: { "--background": "#faf8f5", "--foreground": "#17161a" },
        dark: { "--background": "#111115", "--foreground": "#f4f1ec" },
      },
      swatch: {
        light: {
          background: "#faf8f5",
          sidebar: "#f3efe7",
          primary: "#b83227",
          accent: "#3b82f6",
          foreground: "#17161a",
        },
        dark: {
          background: "#111115",
          sidebar: "#0d0d11",
          primary: "#ff6b57",
          accent: "#60a5fa",
          foreground: "#f4f1ec",
        },
      },
      ...(decoration !== undefined ? { decoration } : {}),
    },
  }
}

describe("createDynamicPartnerDecorations", () => {
  beforeEach(() => {
    mockMediaCache.peekThemeAssetUrl.mockReset().mockReturnValue(null)
    mockMediaCache.resolveThemeAssetUrl.mockReset().mockResolvedValue(null)
    mockMediaCache.retainUrl.mockReset().mockReturnValue(() => {})
  })
  it("returns null when decoration is omitted or all slots are none", () => {
    expect(createDynamicPartnerDecorations(makeEntry("no-deco", undefined))).toBeNull()
    expect(
      createDynamicPartnerDecorations(
        makeEntry("all-none", {
          sidebar: { type: "none" },
          conversation: { type: "none" },
          invite: { type: "none" },
        }),
      ),
    ).toBeNull()
  })

  it("caches decorations per (id, version) and rebuilds on version bump", () => {
    const entryV1 = makeEntry("cached-deco", {
      conversation: {
        type: "diagonal-spectrum",
        angleDeg: 135,
        stopsLight: ["#b83227", "#3b82f6"],
        stopsDark: ["#ff6b57", "#60a5fa"],
        opacityLight: 0.2,
        opacityDark: 0.25,
      },
    })
    const first = createDynamicPartnerDecorations(entryV1)
    const second = createDynamicPartnerDecorations(entryV1)
    expect(first).not.toBeNull()
    expect(second).toBe(first)

    const entryV2 = makeEntry(
      "cached-deco",
      entryV1.config.decoration,
      2,
    )
    const third = createDynamicPartnerDecorations(entryV2)
    expect(third).not.toBe(first)
  })

  it("renders diagonal-spectrum safe template across sidebar, conversation, and invite with zero SVGs", () => {
    const entry = makeEntry("spectrum-pack", {
      sidebar: {
        type: "diagonal-spectrum",
        angleDeg: 120,
        stopsLight: ["#b83227", "#d97706"],
        stopsDark: ["#ff6b57", "#f59e0b"],
        opacityLight: 0.18,
        opacityDark: 0.24,
        bandWidthPx: 80,
        anchor: "bottom-left",
      },
      conversation: {
        type: "diagonal-spectrum",
        angleDeg: 135,
        stopsLight: ["#b83227", "#3b82f6"],
        stopsDark: ["#ff6b57", "#60a5fa"],
        opacityLight: 0.2,
        opacityDark: 0.26,
        anchor: "bottom-right",
      },
      invite: {
        type: "diagonal-spectrum",
        angleDeg: 45,
        stopsLight: ["#1d4ed8", "#9333ea"],
        stopsDark: ["#60a5fa", "#c084fc"],
        opacityLight: 0.22,
        opacityDark: 0.28,
        bandWidthPx: 100,
        anchor: "top-right",
      },
    })

    const decorations = createDynamicPartnerDecorations(entry)!
    expect(decorations.mainBackdrop).toBeUndefined()
    const Sidebar = decorations.sidebarBackdrop!
    const Conv = decorations.conversationBackdrop!
    const Invite = decorations.inviteBackdrop!

    const lightView = render(
      <div>
        <Sidebar mode="light" />
        <Conv mode="light" />
        <Invite mode="light" />
      </div>,
    )
    expect(lightView.container.querySelectorAll("svg")).toHaveLength(0)
    expect(lightView.container.querySelectorAll("[data-safe-zone-motif]")).toHaveLength(3)
    const convBand = lightView.container.querySelector<HTMLElement>(
      '[data-theme-template="diagonal-spectrum"][data-theme-slot="conversation"]',
    )
    expect(convBand).not.toBeNull()
    expect(convBand?.style.opacity).toBe("0.2")
    expect(convBand?.style.backgroundImage).toContain("135deg")
    lightView.unmount()

    const darkView = render(<Conv mode="dark" />)
    const darkBand = darkView.container.querySelector<HTMLElement>(
      '[data-theme-template="diagonal-spectrum"]',
    )
    expect(darkBand?.style.opacity).toBe("0.26")
    darkView.unmount()
  })

  it("renders r2-image raster assets with safe attributes and blocks tampered SVG keys", async () => {
    const entry = makeEntry("raster-pack", {
      sidebar: {
        type: "r2-image",
        assetKeyLight: "raster-pack/0123456789abcdef.webp",
        assetKeyDark: "raster-pack/fedcba9876543210.png",
        anchor: "bottom-left",
        maxWidthPx: 160,
        opacityLight: 0.2,
        opacityDark: 0.28,
      },
      conversation: {
        type: "r2-image",
        assetKeyLight: "raster-pack/aaaaaaaaaaaaaaaa.avif",
        assetKeyDark: "raster-pack/bbbbbbbbbbbbbbbb.webp",
        anchor: "top-right",
        maxWidthPx: 220,
        opacityLight: 0.18,
        opacityDark: 0.25,
      },
      invite: {
        type: "r2-image",
        assetKeyLight: "raster-pack/cccccccccccccccc.png",
        assetKeyDark: "raster-pack/dddddddddddddddd.avif",
        anchor: "bottom-right",
        maxWidthPx: 240,
        opacityLight: 0.22,
        opacityDark: 0.3,
      },
    })

    const decorations = createDynamicPartnerDecorations(entry)!
    expect(decorations.mainBackdrop).toBeUndefined()
    const Sidebar = decorations.sidebarBackdrop!
    const Conv = decorations.conversationBackdrop!
    const Invite = decorations.inviteBackdrop!

    const view = render(
      <div>
        <Sidebar mode="light" />
        <Conv mode="dark" />
        <Invite mode="light" />
      </div>,
    )
    expect(view.container.querySelectorAll("svg")).toHaveLength(0)
    await waitFor(() => {
      expect(view.container.querySelectorAll("img")).toHaveLength(3)
    })
    const imgs = view.container.querySelectorAll("img")
    expect(imgs[0]?.getAttribute("src")).toBe(
      "/api/public/theme-packs/assets/raster-pack/0123456789abcdef.webp",
    )
    expect(imgs[0]?.getAttribute("alt")).toBe("")
    expect(imgs[0]?.getAttribute("aria-hidden")).toBe("true")
    expect(imgs[0]?.getAttribute("loading")).toBe("lazy")
    expect(imgs[0]?.getAttribute("decoding")).toBe("async")
    expect(imgs[0]?.style.maxWidth).toBe("160px")
    expect(imgs[1]?.getAttribute("src")).toBe(
      "/api/public/theme-packs/assets/raster-pack/bbbbbbbbbbbbbbbb.webp",
    )
    view.unmount()

    // Defense-in-depth: tampered SVG assetKey must render zero <img> nodes
    const tampered = makeEntry("tampered-pack", {
      conversation: {
        type: "r2-image",
        assetKeyLight: "tampered-pack/0123456789abcdef.svg",
        assetKeyDark: "https://evil.example/a.png",
        anchor: "bottom-right",
        maxWidthPx: 200,
        opacityLight: 0.2,
        opacityDark: 0.2,
      },
    })
    const tamperedDeco = createDynamicPartnerDecorations(tampered)!
    const TamperedConv = tamperedDeco.conversationBackdrop!
    const tamperedView = render(<TamperedConv mode="light" />)
    expect(tamperedView.container.querySelectorAll("img")).toHaveLength(0)
    tamperedView.unmount()
  })

  it("renders conversationTopStrip as mainBackdrop and optional ambient raster layers cleanly", async () => {
    const entry = makeEntry("full-slots-pack", {
      conversationTopStrip: {
        type: "r2-image",
        assetKeyLight: "full-slots-pack/0123456789abcdef.webp",
        assetKeyDark: "full-slots-pack/fedcba9876543210.webp",
        heightPx: 36,
        opacityLight: 0.3,
        opacityDark: 0.35,
      },
      conversation: {
        type: "r2-image",
        assetKeyLight: "full-slots-pack/1111111111111111.webp",
        assetKeyDark: "full-slots-pack/2222222222222222.webp",
        ambientAssetKeyLight: "full-slots-pack/3333333333333333.webp",
        ambientAssetKeyDark: "full-slots-pack/4444444444444444.webp",
        ambientOpacityLight: 0.2,
        ambientOpacityDark: 0.28,
        anchor: "fill",
        fit: "cover",
        maxWidthPx: 680,
        opacityLight: 0.32,
        opacityDark: 0.34,
      },
    })

    const decorations = createDynamicPartnerDecorations(entry)!
    expect(decorations.mainBackdrop).toBeDefined()
    expect(decorations.conversationBackdrop).toBeDefined()

    const Main = decorations.mainBackdrop!
    const Conv = decorations.conversationBackdrop!
    const view = render(
      <div>
        <Main mode="dark" />
        <Conv mode="light" />
      </div>,
    )
    await waitFor(() => {
      expect(view.container.querySelectorAll("img")).toHaveLength(3)
    })
    const imgs = view.container.querySelectorAll("img")
    expect(imgs[0]?.getAttribute("src")).toBe(
      "/api/public/theme-packs/assets/full-slots-pack/fedcba9876543210.webp",
    )
    expect(imgs[1]?.getAttribute("src")).toBe(
      "/api/public/theme-packs/assets/full-slots-pack/3333333333333333.webp",
    )
    expect(imgs[2]?.getAttribute("src")).toBe(
      "/api/public/theme-packs/assets/full-slots-pack/1111111111111111.webp",
    )
    view.unmount()

    // Dark mode ambient opacity and fill anchor without maxWidthPx
    const darkView = render(<Conv mode="dark" />)
    await waitFor(() => {
      expect(darkView.container.querySelectorAll("img")).toHaveLength(2)
    })
    const darkImgs = darkView.container.querySelectorAll("img")
    expect(darkImgs[0]?.getAttribute("src")).toBe(
      "/api/public/theme-packs/assets/full-slots-pack/4444444444444444.webp",
    )
    expect(darkImgs[0]?.style.opacity).toBe("0.28")
    darkView.unmount()

    const fillNoMaxWidth = makeEntry("fill-no-maxwidth-pack", {
      conversation: {
        type: "r2-image",
        assetKeyLight: "fill-no-maxwidth-pack/1111111111111111.webp",
        assetKeyDark: "fill-no-maxwidth-pack/2222222222222222.webp",
        ambientAssetKeyLight: "fill-no-maxwidth-pack/3333333333333333.webp",
        ambientAssetKeyDark: "fill-no-maxwidth-pack/4444444444444444.webp",
        anchor: "fill",
        opacityLight: 0.25,
        opacityDark: 0.3,
      },
    })
    const FillConv = createDynamicPartnerDecorations(fillNoMaxWidth)!.conversationBackdrop!
    const fillView = render(<FillConv mode="dark" />)
    await waitFor(() => {
      expect(fillView.container.querySelectorAll("img")).toHaveLength(2)
    })
    const fillImgs = fillView.container.querySelectorAll("img")
    expect(fillImgs[0]?.style.opacity).toBe("0.3")
    expect(fillImgs[1]?.style.maxWidth).toBe("")
    fillView.unmount()

    // Tampered .svg ambient asset key must not render an ambient <img>
    const badAmbient = makeEntry("bad-ambient-pack", {
      conversation: {
        type: "r2-image",
        assetKeyLight: "bad-ambient-pack/1111111111111111.webp",
        assetKeyDark: "bad-ambient-pack/2222222222222222.webp",
        ambientAssetKeyLight: "bad-ambient-pack/3333333333333333.svg",
        ambientAssetKeyDark: "bad-ambient-pack/4444444444444444.svg",
        anchor: "bottom-right",
        maxWidthPx: 220,
        opacityLight: 0.2,
        opacityDark: 0.2,
      },
    })
    const BadConv = createDynamicPartnerDecorations(badAmbient)!.conversationBackdrop!
    const badView = render(<BadConv mode="light" />)
    await waitFor(() => {
      expect(badView.container.querySelectorAll("img")).toHaveLength(1)
    })
    badView.unmount()
  })

  it("uses warm media-cache blob URLs synchronously and holds retainUrl leases until mode switch or unmount", async () => {
    const lightUrl = "/api/public/theme-packs/assets/lease-pack/1111111111111111.webp"
    const darkUrl = "/api/public/theme-packs/assets/lease-pack/2222222222222222.webp"
    const releaseLight = vi.fn()
    const releaseDark = vi.fn()
    mockMediaCache.peekThemeAssetUrl.mockImplementation((url) =>
      url === lightUrl ? "blob:https://alook.ai/theme-light" : null,
    )
    mockMediaCache.resolveThemeAssetUrl.mockImplementation(async (url) =>
      url === darkUrl ? "blob:https://alook.ai/theme-dark" : null,
    )
    mockMediaCache.retainUrl.mockImplementation((url) =>
      url === "blob:https://alook.ai/theme-light" ? releaseLight : releaseDark,
    )

    const entry = makeEntry("lease-pack", {
      conversation: {
        type: "r2-image",
        assetKeyLight: "lease-pack/1111111111111111.webp",
        assetKeyDark: "lease-pack/2222222222222222.webp",
        anchor: "bottom-right",
        maxWidthPx: 220,
        opacityLight: 0.2,
        opacityDark: 0.25,
      },
    })
    const Conv = createDynamicPartnerDecorations(entry)!.conversationBackdrop!

    // Warm hit renders synchronously on Frame 1 with zero async fetch and holds lease
    const view = render(<Conv mode="light" />)
    expect(view.container.querySelector("img")?.getAttribute("src")).toBe(
      "blob:https://alook.ai/theme-light",
    )
    expect(mockMediaCache.resolveThemeAssetUrl).not.toHaveBeenCalled()
    expect(mockMediaCache.retainUrl).toHaveBeenCalledWith("blob:https://alook.ai/theme-light")
    expect(releaseLight).not.toHaveBeenCalled()

    // Switching to dark mode releases light lease and acquires dark blob lease
    view.rerender(<Conv mode="dark" />)
    expect(releaseLight).toHaveBeenCalledTimes(1)
    await waitFor(() => {
      expect(view.container.querySelector("img")?.getAttribute("src")).toBe(
        "blob:https://alook.ai/theme-dark",
      )
      expect(mockMediaCache.retainUrl).toHaveBeenCalledWith("blob:https://alook.ai/theme-dark")
    })
    expect(releaseDark).not.toHaveBeenCalled()

    // Unmount releases dark blob lease
    view.unmount()
    expect(releaseDark).toHaveBeenCalledTimes(1)

    // Unmounting while resolveThemeAssetUrl is still pending cancels cleanly without updating
    let resolveDeferred!: (url: string | null) => void
    mockMediaCache.peekThemeAssetUrl.mockReturnValue(null)
    mockMediaCache.resolveThemeAssetUrl.mockImplementationOnce(
      () => new Promise<string | null>((resolve) => { resolveDeferred = resolve }),
    )
    const pendingView = render(<Conv mode="light" />)
    pendingView.unmount()
    resolveDeferred("blob:https://alook.ai/late-blob")
    await Promise.resolve()
  })

  it(
    "renders bottom, right, and positioned fill/cover/contain r2-image slots with exact placement styles",
    async () => {
    const entry = makeEntry("placement-parity-pack", {
      sidebar: {
        type: "r2-image",
        assetKeyLight: "placement-parity-pack/1111111111111111.webp",
        assetKeyDark: "placement-parity-pack/2222222222222222.webp",
        ambientAssetKeyLight: "placement-parity-pack/3333333333333333.webp",
        ambientAssetKeyDark: "placement-parity-pack/4444444444444444.webp",
        anchor: "bottom",
        fit: "contain",
        position: "bottom",
        ambientPosition: "bottom",
        opacityLight: 0.35,
        opacityDark: 0.35,
      },
      conversation: {
        type: "r2-image",
        assetKeyLight: "placement-parity-pack/5555555555555555.webp",
        assetKeyDark: "placement-parity-pack/6666666666666666.webp",
        ambientAssetKeyLight: "placement-parity-pack/7777777777777777.webp",
        ambientAssetKeyDark: "placement-parity-pack/8888888888888888.webp",
        anchor: "right",
        fit: "contain",
        position: "right",
        ambientPosition: "right",
        maxWidthPx: 640,
        opacityLight: 0.35,
        opacityDark: 0.35,
      },
    })
    const decos = createDynamicPartnerDecorations(entry)!
    const Sidebar = decos.sidebarBackdrop!
    const Conv = decos.conversationBackdrop!

    const view = render(
      <div>
        <Sidebar mode="light" />
        <Conv mode="dark" />
      </div>,
    )
    await waitFor(() => {
      expect(view.container.querySelectorAll("img")).toHaveLength(4)
    })

    const sbAmbient = view.container.querySelector<HTMLImageElement>(
      '[data-theme-ambient-slot="sidebar"]',
    )
    const sbMotifWrap = view.container.querySelector<HTMLElement>(
      '[data-theme-slot="sidebar"]',
    )
    const sbBox = view.container.querySelector<HTMLElement>(
      '[data-theme-decoration="placement-parity-pack-sidebar"] [data-theme-box]',
    )
    const sbMotifImg = sbMotifWrap?.querySelector<HTMLImageElement>("img")
    expect(sbBox?.getAttribute("data-theme-box")).toBe("full")
    expect(sbAmbient?.style.objectPosition).toBe("center bottom")
    expect(sbMotifImg?.style.objectPosition).toBe("center bottom")
    expect(sbMotifWrap?.style.maxWidth).toBe("")

    const cvAmbient = view.container.querySelector<HTMLImageElement>(
      '[data-theme-ambient-slot="conversation"]',
    )
    const cvMotifWrap = view.container.querySelector<HTMLElement>(
      '[data-theme-slot="conversation"]',
    )
    const cvBox = view.container.querySelector<HTMLElement>(
      '[data-theme-decoration="placement-parity-pack-conversation"] [data-theme-box]',
    )
    const cvMotifImg = cvMotifWrap?.querySelector<HTMLImageElement>("img")
    expect(cvBox?.getAttribute("data-theme-box")).toBe("full")
    expect(cvAmbient?.style.objectPosition).toBe("right center")
    expect(cvMotifWrap?.style.maxWidth).toBe("640px")
    expect(cvMotifImg?.style.objectPosition).toBe("right center")
    view.unmount()

    // Corner-anchored packs (such as nerdconf) stay inside the safe-zone inset box
    const cornerEntry = makeEntry("corner-safe-pack", {
      sidebar: {
        type: "r2-image",
        assetKeyLight: "corner-safe-pack/1111111111111111.webp",
        assetKeyDark: "corner-safe-pack/2222222222222222.webp",
        anchor: "bottom-left",
        fit: "contain",
        maxWidthPx: 220,
        opacityLight: 0.3,
        opacityDark: 0.3,
      },
    })
    const CornerSidebar = createDynamicPartnerDecorations(cornerEntry)!.sidebarBackdrop!
    const cornerView = render(<CornerSidebar mode="dark" />)
    expect(
      cornerView.container.querySelector('[data-theme-box]')?.getAttribute("data-theme-box"),
    ).toBe("safe")
    cornerView.unmount()
  })
})
