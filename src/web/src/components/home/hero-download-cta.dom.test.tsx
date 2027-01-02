import { download_for_linux } from "#paraglide/messages/download_for_linux"
import { download_for_mac } from "#paraglide/messages/download_for_mac"
import { download_for_windows } from "#paraglide/messages/download_for_windows"
import { setLocale } from "#paraglide/runtime"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, within } from "@/test/react-dom-harness"
import type { DownloadEnvironment, DownloadInstaller } from "@/lib/download-platforms"

const mocks = vi.hoisted(() => ({
  trackLandingCtaClicked: vi.fn(),
  trackDesktopDownloadClicked: vi.fn(),
  downloadEnvironment: { platform: "unknown", architecture: "unknown" } as DownloadEnvironment,
  catalogInstallers: [] as DownloadInstaller[],
  useDownloadCatalogArgs: [] as boolean[],
}))

vi.mock("@gsap/react", () => ({ useGSAP: vi.fn() }))
vi.mock("gsap", () => ({ default: { registerPlugin: vi.fn() } }))
vi.mock("@/lib/analytics", () => ({
  trackLandingCtaClicked: mocks.trackLandingCtaClicked,
  trackDesktopDownloadClicked: mocks.trackDesktopDownloadClicked,
  trackGithubOutboundClicked: vi.fn(),
}))
vi.mock("@/components/brand/typewriter-visual", () => ({
  TypewriterVisual: ({ frontFacing }: { frontFacing?: boolean }) => (
    <div data-testid="mock-typewriter" data-front-facing={String(Boolean(frontFacing))} />
  ),
}))
vi.mock("@/hooks/use-download-environment", () => ({
  useDownloadEnvironment: () => mocks.downloadEnvironment,
}))
vi.mock("@/hooks/use-download-catalog", () => ({
  useDownloadCatalog: (enabled = true) => {
    mocks.useDownloadCatalogArgs.push(enabled)
    return {
      catalog: { installers: mocks.catalogInstallers, unavailable: false },
      loading: false,
    }
  },
}))
vi.mock("./landing-page.module.css", () => ({
  default: new Proxy({}, { get: (_target, key) => String(key) }),
}))
vi.mock("./homepage-faq", () => ({ HomepageFaq: () => null, LandingFaqSection: () => null }))
vi.mock("./landing-reach-motion", () => ({ LandingReachMotion: () => null }))
vi.mock("./marketing-nav", () => ({ MarketingNav: () => null }))
vi.mock("./landing-shell-motion", () => ({ LandingShellMotion: () => null }))
vi.mock("./landing-footer", () => ({ LandingFooter: () => null }))
vi.mock("./landing-testimonials", () => ({ LandingTestimonials: () => null }))
vi.mock("./landing-use-cases", () => ({ LandingUseCases: () => null }))
vi.mock("./landing-value-sections", () => ({ LandingValueSections: () => null }))
vi.mock("./landing-feature-gallery", () => ({ LandingFeatureGallery: () => null }))
vi.mock("./landing-interactive-demo", () => ({ LandingInteractiveDemo: () => null }))
vi.mock("./landing-closing-collage", () => ({ LandingClosingCollage: () => null }))
vi.mock("@/components/theme/theme-toggle", () => ({ ThemeToggle: () => null }))

import {
  DesktopPlatformIcon,
  formatInstallerSizeLabel,
  HeroDownloadCta,
  InstallerSizeBadge,
  resolveHeroDownloadAction,
} from "./hero-download-cta"
import { HeroSection } from "./hero-section"
import { LandingPage } from "./landing-page"

const SAMPLE_INSTALLERS: DownloadInstaller[] = [
  { id: "mac-arm", version: "0.2.0", url: "https://github.com/alookai/alook/releases/download/v0.2.0/Alook_0.2.0_aarch64.dmg", bytes: 42_000_000 },
  { id: "mac-intel", version: "0.2.0", url: "https://github.com/alookai/alook/releases/download/v0.2.0/Alook_0.2.0_x64.dmg", bytes: 44_000_000 },
  { id: "windows-exe", version: "0.2.0", url: "https://github.com/alookai/alook/releases/download/v0.2.0/Alook_0.2.0_x64-setup.exe", bytes: 38_000_000 },
  { id: "linux-appimage", version: "0.2.0", url: "https://github.com/alookai/alook/releases/download/v0.2.0/Alook_0.2.0_amd64.AppImage", bytes: 51_000_000 },
  { id: "linux-arm64-appimage", version: "0.2.0", url: "https://github.com/alookai/alook/releases/download/v0.2.0/Alook_0.2.0_aarch64.AppImage", bytes: 49_000_000 },
]

beforeEach(() => {
  mocks.trackLandingCtaClicked.mockReset()
  mocks.trackDesktopDownloadClicked.mockReset()
  mocks.downloadEnvironment = { platform: "unknown", architecture: "unknown" }
  mocks.catalogInstallers = []
  mocks.useDownloadCatalogArgs = []
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("resolveHeroDownloadAction", () => {
  it("falls back to Download Desktop -> /download on unknown, mobile, and unsupported platforms", () => {
    expect(resolveHeroDownloadAction({ platform: "unknown", architecture: "unknown" }, SAMPLE_INSTALLERS, "Download Desktop"))
      .toEqual({ label: "Download Desktop", href: "/download", sizeLabel: "~10\u00A0MB", iconPlatform: "unknown" })
    expect(resolveHeroDownloadAction({ platform: "ios", architecture: "unknown" }, SAMPLE_INSTALLERS, "Download Desktop"))
      .toEqual({ label: "Download Desktop", href: "/download", sizeLabel: "~10\u00A0MB", iconPlatform: "unknown" })
    expect(resolveHeroDownloadAction({ platform: "android", architecture: "unknown" }, SAMPLE_INSTALLERS, "Download Desktop"))
      .toEqual({ label: "Download Desktop", href: "/download", sizeLabel: "~10\u00A0MB", iconPlatform: "unknown" })
    expect(resolveHeroDownloadAction({ platform: "windows", architecture: "arm64" }, SAMPLE_INSTALLERS, "Download Desktop"))
      .toEqual({ label: "Download Desktop", href: "/download", sizeLabel: "~10\u00A0MB", iconPlatform: "unknown" })
  })

  it("never guesses Mac or Linux chip when architecture is unknown", () => {
    expect(resolveHeroDownloadAction({ platform: "macos", architecture: "unknown" }, SAMPLE_INSTALLERS, "Download Desktop"))
      .toEqual({ label: "Download for Mac", href: "/download#macos", sizeLabel: "~10\u00A0MB", iconPlatform: "macos" })
    expect(resolveHeroDownloadAction({ platform: "linux", architecture: "unknown" }, SAMPLE_INSTALLERS, "Download Desktop"))
      .toEqual({ label: "Download for Linux", href: "/download#linux", sizeLabel: undefined, iconPlatform: "linux" })
  })

  it("resolves direct desktop installers while keeping estimated size stable", () => {
    expect(resolveHeroDownloadAction({ platform: "macos", architecture: "arm64" }, SAMPLE_INSTALLERS, "Download Desktop"))
      .toEqual({
        label: "Download for Mac",
        href: SAMPLE_INSTALLERS[0]!.url,
        sizeLabel: "~10\u00A0MB",
        iconPlatform: "macos",
      })
    expect(resolveHeroDownloadAction({ platform: "macos", architecture: "x64" }, SAMPLE_INSTALLERS, "Download Desktop"))
      .toEqual({
        label: "Download for Mac",
        href: SAMPLE_INSTALLERS[1]!.url,
        sizeLabel: "~10\u00A0MB",
        iconPlatform: "macos",
      })
    expect(resolveHeroDownloadAction({ platform: "windows", architecture: "x64" }, SAMPLE_INSTALLERS, "Download Desktop"))
      .toEqual({
        label: "Download for Windows",
        href: SAMPLE_INSTALLERS[2]!.url,
        sizeLabel: "~5\u00A0MB",
        iconPlatform: "windows",
      })
    expect(resolveHeroDownloadAction({ platform: "linux", architecture: "x64" }, SAMPLE_INSTALLERS, "Download Desktop"))
      .toEqual({
        label: "Download for Linux",
        href: SAMPLE_INSTALLERS[3]!.url,
        sizeLabel: undefined,
        iconPlatform: "linux",
      })
    expect(resolveHeroDownloadAction({ platform: "linux", architecture: "arm64" }, SAMPLE_INSTALLERS, "Download Desktop"))
      .toEqual({
        label: "Download for Linux",
        href: SAMPLE_INSTALLERS[4]!.url,
        sizeLabel: undefined,
        iconPlatform: "linux",
      })
    expect(resolveHeroDownloadAction({ platform: "linux", architecture: "arm64" }, SAMPLE_INSTALLERS.slice(0, 4), "Download Desktop"))
      .toEqual({ label: "Download for Linux", href: "/download#linux", sizeLabel: undefined, iconPlatform: "linux" })
  })

  it("falls back to platform anchors before catalog installers arrive", () => {
    expect(resolveHeroDownloadAction({ platform: "macos", architecture: "arm64" }, [], "Download Desktop"))
      .toEqual({ label: "Download for Mac", href: "/download#macos", sizeLabel: "~10\u00A0MB", iconPlatform: "macos" })
    expect(resolveHeroDownloadAction({ platform: "windows", architecture: "x64" }, [], "Download Desktop"))
      .toEqual({ label: "Download for Windows", href: "/download#windows", sizeLabel: "~5\u00A0MB", iconPlatform: "windows" })
    expect(resolveHeroDownloadAction({ platform: "linux", architecture: "x64" }, [], "Download Desktop"))
      .toEqual({ label: "Download for Linux", href: "/download#linux", sizeLabel: undefined, iconPlatform: "linux" })

    setLocale("zh-CN")
    try {
      expect(resolveHeroDownloadAction({ platform: "macos", architecture: "arm64" }, [], "Fallback").label)
        .toBe(download_for_mac())
      expect(resolveHeroDownloadAction({ platform: "windows", architecture: "x64" }, [], "Fallback").label)
        .toBe(download_for_windows())
      expect(resolveHeroDownloadAction({ platform: "linux", architecture: "x64" }, [], "Fallback").label)
        .toBe(download_for_linux())
    } finally {
      setLocale("en")
    }
  })
})

describe("Landing hero CTA hierarchy and 4th Open Source trust link", () => {
  it("renders Download Desktop fallback cleanly during SSR without hydration drift", () => {
    const html = renderToStaticMarkup(
      <HeroSection isLoggedIn={false} primaryCtaMode="download" highlightPrimaryCta showCommunityLinks={false} />,
    )
    expect(html).toContain("Download Desktop")
    expect(html).toContain('href="/download"')
    expect(html).toContain("Use Web")
    expect(html).toContain('href="/sign-in"')
  })

  it("wires platform-detected primary Download CTA, Web secondary CTA, lazy catalog prefetch, and typewriter hover", () => {
    mocks.downloadEnvironment = { platform: "macos", architecture: "arm64" }
    mocks.catalogInstallers = SAMPLE_INSTALLERS

    render(
      <HeroSection
        isLoggedIn={false}
        primaryCtaMode="download"
        highlightPrimaryCta
        typewriterInteraction="hover"
        showCommunityLinks={false}
      />,
    )

    const primary = screen.getByTestId("hero-download-cta")
    const web = screen.getByTestId("hero-web-cta")
    const typewriter = screen.getByTestId("mock-typewriter")

    expect(primary).toHaveTextContent("Download for Mac")
    expect(primary).toHaveAttribute("href", SAMPLE_INSTALLERS[0]!.url)
    expect(primary).toHaveAttribute("data-variant", "default")
    expect(web).toHaveTextContent("Use Web")
    expect(web).toHaveAttribute("href", "/sign-in")
    expect(web).toHaveAttribute("data-variant", "link")
    expect(mocks.useDownloadCatalogArgs.at(-1)).toBe(false)

    fireEvent.pointerEnter(primary)
    expect(mocks.useDownloadCatalogArgs.at(-1)).toBe(true)

    fireEvent.mouseEnter(primary)
    expect(typewriter).toHaveAttribute("data-front-facing", "true")
    fireEvent.mouseLeave(primary)
    expect(typewriter).toHaveAttribute("data-front-facing", "false")

    fireEvent.click(primary)
    expect(mocks.trackDesktopDownloadClicked).toHaveBeenCalledWith({
      surface: "hero",
      platform: "macos",
      delivery: "direct_installer",
    })
  })

  it("tracks hero fallback download clicks with delivery=download_page", () => {
    mocks.downloadEnvironment = { platform: "macos", architecture: "unknown" }
    render(
      <div onClick={(event) => event.preventDefault()}>
        <HeroSection isLoggedIn={false} primaryCtaMode="download" showCommunityLinks={false} />
      </div>,
    )
    fireEvent.click(screen.getByTestId("hero-download-cta"))
    expect(mocks.trackDesktopDownloadClicked).toHaveBeenCalledWith({
      surface: "hero",
      platform: "macos",
      delivery: "download_page",
    })
  })

  it("skips catalog fetch on mobile and unknown-architecture macOS even on hover or focus", () => {
    mocks.downloadEnvironment = { platform: "ios", architecture: "unknown" }
    const { rerender } = render(
      <HeroSection isLoggedIn={false} primaryCtaMode="download" showCommunityLinks={false} />,
    )
    fireEvent.pointerEnter(screen.getByTestId("hero-download-cta"))
    fireEvent.focus(screen.getByTestId("hero-download-cta"))
    expect(mocks.useDownloadCatalogArgs.at(-1)).toBe(false)
    expect(screen.getByTestId("hero-download-cta")).toHaveAttribute("href", "/download")

    mocks.downloadEnvironment = { platform: "macos", architecture: "unknown" }
    rerender(<HeroSection isLoggedIn={false} primaryCtaMode="download" showCommunityLinks={false} />)
    fireEvent.pointerEnter(screen.getByTestId("hero-download-cta"))
    fireEvent.focus(screen.getByTestId("hero-download-cta"))
    expect(mocks.useDownloadCatalogArgs.at(-1)).toBe(false)
    expect(screen.getByTestId("hero-download-cta")).toHaveTextContent("Download for Mac")
    expect(screen.getByTestId("hero-download-cta")).toHaveAttribute("href", "/download#macos")
  })

  it.each([false, true])("places 100%% Open Source as the 4th trust-strip item on LandingPage (loggedIn=%s)", (isLoggedIn) => {
    mocks.downloadEnvironment = { platform: "windows", architecture: "x64" }
    mocks.catalogInstallers = SAMPLE_INSTALLERS

    render(
      <div onClick={(event) => event.preventDefault()}>
        <LandingPage isLoggedIn={isLoggedIn} />
      </div>,
    )

    const hero = screen.getByTestId("landing-hero")
    const downloadCta = within(hero).getByTestId("hero-download-cta")
    const webCta = within(hero).getByTestId("hero-web-cta")

    expect(downloadCta).toHaveTextContent("Download for Windows")
    expect(downloadCta).toHaveAttribute("href", SAMPLE_INSTALLERS[2]!.url)
    expect(downloadCta).not.toHaveAttribute("data-size")
    expect(downloadCta.querySelector('[data-platform-icon="windows"]')).not.toBeNull()
    expect(within(downloadCta).getByTestId("hero-download-size")).toHaveTextContent("~5 MB")
    const benefitBadge = within(hero).getByTestId("hero-desktop-benefit-note")
    expect(benefitBadge).toHaveTextContent("Less setup")
    expect(benefitBadge).toHaveAttribute("data-slot", "gold-badge")
    expect(benefitBadge).toHaveAttribute("data-variant", "gold")
    expect(benefitBadge).toHaveClass("pointer-events-none")
    expect(downloadCta).toHaveAttribute("aria-describedby", benefitBadge.id)
    expect(webCta).toHaveTextContent(isLoggedIn ? "Open Web App" : "Use Web")
    expect(webCta).toHaveAttribute("href", isLoggedIn ? "/c/me" : "/sign-in")
    expect(within(hero).queryByRole("link", { name: "View on GitHub" })).toBeNull()

    const highlights = within(hero).getByRole("list", { name: "Key highlights" })
    const items = within(highlights).getAllByRole("listitem")
    expect(items).toHaveLength(4)

    const osLink = within(highlights).getByTestId("hero-open-source-link")
    expect(osLink).toHaveTextContent("100% Open Source")
    expect(osLink).toHaveAttribute("href", "https://github.com/alookai/alook")
    expect(osLink).toHaveAttribute("target", "_blank")
    expect(osLink).toHaveAttribute("rel", "noopener noreferrer")

    fireEvent.click(webCta)
    expect(mocks.trackLandingCtaClicked).toHaveBeenCalledWith(
      { cta_name: isLoggedIn ? "open_app" : "get_started" },
      ...(isLoggedIn ? [] : [expect.objectContaining({ type: "click" })]),
    )
  })

  it("supports app-first CTA mode when primaryCtaMode is omitted on HeroSection", () => {
    render(
      <HeroSection
        isLoggedIn={false}
        showCommunityLinks={false}
        primaryCtaLabel="Start free"
        secondaryCta={{ kind: "link", href: "#workspace", label: "See how it works" }}
      />,
    )

    expect(screen.queryByTestId("hero-download-cta")).toBeNull()
    expect(screen.getByRole("link", { name: "Start free" })).toHaveAttribute("href", "/sign-in")
    expect(screen.getByRole("link", { name: "See how it works" })).toHaveAttribute("href", "#workspace")
  })

  it("supports custom surface, size, and testId props for non-hero placements", () => {
    mocks.downloadEnvironment = { platform: "macos", architecture: "arm64" }
    mocks.catalogInstallers = SAMPLE_INSTALLERS

    render(
      <div onClick={(event) => event.preventDefault()}>
        <HeroDownloadCta
          surface="blog_mid"
          size="default"
          testId="blog-mid-download-cta"
          fallbackLabel="Download Desktop"
        />
      </div>,
    )

    const cta = screen.getByTestId("blog-mid-download-cta")
    expect(cta).toHaveTextContent("Download for Mac")
    expect(cta).toHaveAttribute("data-size", "default")
    expect(cta).toHaveAttribute("href", SAMPLE_INSTALLERS[0]!.url)

    fireEvent.click(cta)
    expect(mocks.trackDesktopDownloadClicked).toHaveBeenCalledWith({
      surface: "blog_mid",
      platform: "macos",
      delivery: "direct_installer",
    })
  })

  it("attaches a golden benefit badge when provided and keeps a bare anchor when omitted", () => {
    mocks.downloadEnvironment = { platform: "macos", architecture: "arm64" }
    mocks.catalogInstallers = SAMPLE_INSTALLERS

    const { container, rerender } = render(
      <div onClick={(event) => event.preventDefault()}>
        <HeroDownloadCta
          surface="blog_end"
          testId="bare-download-cta"
          fallbackLabel="Download Desktop"
        />
      </div>,
    )

    const bareLink = screen.getByTestId("bare-download-cta")
    expect(bareLink.parentElement).toBe(container.firstElementChild)
    expect(bareLink).not.toHaveAttribute("aria-describedby")
    expect(container.querySelector('[data-slot="gold-badge"]')).toBeNull()

    rerender(
      <div onClick={(event) => event.preventDefault()}>
        <HeroDownloadCta
          surface="closing"
          testId="badged-download-cta"
          fallbackLabel="Download Desktop"
          benefitBadge="Less setup"
          benefitBadgeTestId="custom-gold-badge"
          wrapperClassName="custom-cta-wrap"
        />
      </div>,
    )

    const badgedLink = screen.getByTestId("badged-download-cta")
    const badge = screen.getByTestId("custom-gold-badge")
    expect(badgedLink.parentElement?.tagName).toBe("SPAN")
    expect(badgedLink.parentElement).toHaveClass("custom-cta-wrap")
    expect(badge).toHaveTextContent("Less setup")
    expect(badge).toHaveAttribute("data-slot", "gold-badge")
    expect(badge).toHaveAttribute("data-variant", "gold")
    expect(badge).toHaveClass("pointer-events-none")
    expect(badge.id).not.toBe("")
    expect(badgedLink).toHaveAttribute("aria-describedby", badge.id)

    fireEvent.click(badgedLink)
    expect(mocks.trackDesktopDownloadClicked).toHaveBeenCalledWith({
      surface: "closing",
      platform: "macos",
      delivery: "direct_installer",
    })
  })

  it.each([
    {
      platform: "macos" as const,
      architecture: "arm64" as const,
      fallbackHref: "/download#macos",
      directUrl: "https://github.com/alookai/alook/releases/download/v0.2.0/Alook_0.2.0_aarch64.dmg",
      installerId: "mac-arm" as const,
      bytes: 9_976_076,
      expectedSize: "~10 MB",
    },
    {
      platform: "windows" as const,
      architecture: "x64" as const,
      fallbackHref: "/download#windows",
      directUrl: "https://github.com/alookai/alook/releases/download/v0.2.0/Alook_0.2.0_x64-setup.exe",
      installerId: "windows-exe" as const,
      bytes: 5_242_880,
      expectedSize: "~5 MB",
    },
    {
      platform: "linux" as const,
      architecture: "x64" as const,
      fallbackHref: "/download#linux",
      directUrl: "https://github.com/alookai/alook/releases/download/v0.2.0/Alook_0.2.0_amd64.AppImage",
      installerId: "linux-appimage" as const,
      bytes: 51_000_000,
      expectedSize: undefined,
    },
  ])(
    "keeps size badge stable on $platform hover when catalog resolves direct installer URL",
    ({ platform, architecture, fallbackHref, directUrl, installerId, bytes, expectedSize }) => {
      mocks.downloadEnvironment = { platform, architecture }
      mocks.catalogInstallers = []

      const { rerender } = render(
        <div onClick={(event) => event.preventDefault()}>
          <HeroDownloadCta surface="hero" testId="hover-stable-cta" />
        </div>,
      )

      const cta = screen.getByTestId("hover-stable-cta")
      expect(cta).toHaveAttribute("href", fallbackHref)
      if (expectedSize) {
        expect(within(cta).getByTestId("hero-download-size")).toHaveTextContent(expectedSize)
      } else {
        expect(within(cta).queryByTestId("hero-download-size")).toBeNull()
      }

      mocks.catalogInstallers = [{ id: installerId, version: "0.2.0", url: directUrl, bytes }]
      fireEvent.pointerEnter(cta)
      rerender(
        <div onClick={(event) => event.preventDefault()}>
          <HeroDownloadCta surface="hero" testId="hover-stable-cta" />
        </div>,
      )

      expect(mocks.useDownloadCatalogArgs.at(-1)).toBe(true)
      expect(cta).toHaveAttribute("href", directUrl)
      if (expectedSize) {
        expect(within(cta).getByTestId("hero-download-size")).toHaveTextContent(expectedSize)
      } else {
        expect(within(cta).queryByTestId("hero-download-size")).toBeNull()
      }

      fireEvent.click(cta)
      expect(mocks.trackDesktopDownloadClicked).toHaveBeenCalledWith({
        surface: "hero",
        platform,
        delivery: "direct_installer",
      })
    },
  )

  it("formats installer byte counts cleanly and renders every platform icon without text pollution", () => {
    expect(formatInstallerSizeLabel(undefined)).toBeUndefined()
    expect(formatInstallerSizeLabel(Number.NaN)).toBeUndefined()
    expect(formatInstallerSizeLabel(0)).toBeUndefined()
    expect(formatInstallerSizeLabel(1000)).toBeUndefined()
    expect(formatInstallerSizeLabel(5_114_776)).toBe("5.1\u00A0MB")
    expect(formatInstallerSizeLabel(7_064_055)).toBe("7.1\u00A0MB")
    expect(formatInstallerSizeLabel(9_950_000)).toBe("10\u00A0MB")
    expect(formatInstallerSizeLabel(86_817_272)).toBe("87\u00A0MB")

    for (const platform of ["macos", "ios", "windows", "linux", "android", "unknown"] as const) {
      const { container, unmount } = render(<DesktopPlatformIcon platform={platform} />)
      const icon = container.querySelector(`[data-platform-icon="${platform}"]`)
      expect(icon).not.toBeNull()
      expect(icon).toHaveAttribute("aria-hidden", "true")
      expect(container.textContent).toBe("")
      unmount()
    }

    const { rerender } = render(<InstallerSizeBadge sizeLabel={undefined} />)
    expect(screen.queryByTestId("hero-download-size")).toBeNull()
    rerender(<InstallerSizeBadge sizeLabel="~10 MB" testId="custom-size" />)
    expect(screen.getByTestId("custom-size")).toHaveTextContent("~10 MB")
  })

  it.each([
    "multiplayer_ai_host",
    "chatgpt_group_chat_host",
  ] as const)(
    "appends ?ref=%s before hash on /download fallback links without mutating direct installer URLs",
    (hostRef) => {
      mocks.downloadEnvironment = { platform: "macos", architecture: "arm64" }
      mocks.catalogInstallers = []

      const { rerender } = render(
        <div onClick={(event) => event.preventDefault()}>
          <HeroDownloadCta
            surface={hostRef}
            downloadRef={hostRef}
            testId="ref-download-cta"
          />
        </div>,
      )

      const cta = screen.getByTestId("ref-download-cta")
      expect(cta).toHaveAttribute("href", `/download?ref=${hostRef}#macos`)
      fireEvent.click(cta)
      expect(mocks.trackDesktopDownloadClicked).toHaveBeenCalledWith({
        surface: hostRef,
        platform: "macos",
        delivery: "download_page",
      })

      const directUrl = "https://github.com/alookai/alook/releases/download/v0.2.0/Alook_0.2.0_aarch64.dmg"
      mocks.catalogInstallers = [{ id: "mac-arm", version: "0.2.0", url: directUrl, bytes: 10_000_000 }]
      fireEvent.pointerEnter(cta)
      rerender(
        <div onClick={(event) => event.preventDefault()}>
          <HeroDownloadCta
            surface={hostRef}
            downloadRef={hostRef}
            testId="ref-download-cta"
          />
        </div>,
      )
      expect(cta).toHaveAttribute("href", directUrl)

      mocks.downloadEnvironment = { platform: "unknown", architecture: "unknown" }
      mocks.catalogInstallers = []
      rerender(
        <div onClick={(event) => event.preventDefault()}>
          <HeroDownloadCta
            surface={hostRef}
            downloadRef={hostRef}
            testId="ref-download-cta"
          />
        </div>,
      )
      expect(cta).toHaveAttribute("href", `/download?ref=${hostRef}`)
    },
  )

  it("keeps Blog download CTAs unlocalized under non-English cookies while localizing main-zone CTAs", () => {
    mocks.downloadEnvironment = { platform: "unknown", architecture: "unknown" }
    setLocale("zh-CN", { reload: false })
    try {
      render(
        <div>
          <HeroDownloadCta
            zone="blog"
            surface="blog_sidebar"
            downloadRef="blog"
            testId="blog-download-cta"
          />
          <HeroDownloadCta
            zone="main"
            surface="hero"
            downloadRef="multiplayer_ai_host"
            testId="main-download-cta"
          />
        </div>,
      )

      expect(screen.getByTestId("blog-download-cta")).toHaveAttribute("href", "/download?ref=blog")
      expect(screen.getByTestId("main-download-cta")).toHaveAttribute(
        "href",
        "/zh-cn/download?ref=multiplayer_ai_host",
      )
    } finally {
      setLocale("en", { reload: false })
    }
  })
})
