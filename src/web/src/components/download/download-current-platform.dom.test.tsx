import { afterEach, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { DOWNLOAD_TARGETS, IOS_TESTFLIGHT_URL, LINUX_ARM64_TARGET_IDS, type DownloadEnvironment } from "@/lib/download-platforms"
import * as analytics from "@/lib/analytics"
import { DownloadCurrentPlatform } from "./download-current-platform"
import { DownloadPageClient } from "./download-page-client"
import { DownloadPageView } from "./download-page"

const installers = DOWNLOAD_TARGETS.map(target => ({ id: target.id, version: "1.0.0", bytes: 1000, url: `https://github.com/alookai/alook/releases/download/v1.0.0/${target.id}` }))
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })
function hints(value: unknown) {
  Object.defineProperty(navigator, "userAgentData", { configurable: true, value })
}
afterEach(() => { hints(undefined); Reflect.deleteProperty(navigator, "maxTouchPoints") })

it.each([
  ["windows", "x64", "Windows", "windows-exe"],
  ["linux", "x64", "Linux", "linux-appimage"],
  ["linux", "arm64", "Linux", "linux-arm64-appimage"],
  ["android", "unknown", "Android", "android-apk"],
] as const)("directly links the real %s (%s) installer on the first screen", (platform, architecture, label, id) => {
  render(<DownloadCurrentPlatform installers={installers} initialEnvironment={{ platform, architecture }} />)
  expect(screen.getByRole("link", { name: `Download for ${label}` })).toHaveAttribute("href", installers.find(item => item.id === id)!.url)
})

it("shows Linux x64 and ARM64 chip choices when Linux architecture is unknown, and avoids dead buttons pre-ARM64", () => {
  const view = render(<DownloadCurrentPlatform installers={installers} initialEnvironment={{ platform: "linux", architecture: "unknown" }} />)
  expect(screen.getByRole("link", { name: "Linux · x64" })).toHaveAttribute("href", installers.find(item => item.id === "linux-appimage")!.url)
  expect(screen.getByRole("link", { name: "Linux · ARM64" })).toHaveAttribute("href", installers.find(item => item.id === "linux-arm64-appimage")!.url)

  const preArm64 = installers.filter(item => !LINUX_ARM64_TARGET_IDS.has(item.id))
  view.rerender(<DownloadCurrentPlatform installers={preArm64} initialEnvironment={{ platform: "linux", architecture: "unknown" }} />)
  expect(screen.getAllByRole("link")).toHaveLength(1)
  expect(screen.getByRole("link", { name: "Linux · x64" })).toHaveAttribute("href", preArm64.find(item => item.id === "linux-appimage")!.url)

  view.rerender(<DownloadCurrentPlatform installers={preArm64} initialEnvironment={{ platform: "linux", architecture: "arm64" }} />)
  expect(screen.getByRole("link", { name: "Choose your platform" })).toHaveAttribute("href", "#desktop")
})

it("keeps two direct Mac chip choices when Client Hints is unavailable or denied", async () => {
  hints({ platform: "macOS", getHighEntropyValues: vi.fn().mockRejectedValue(new Error("denied")) })
  render(<DownloadCurrentPlatform installers={installers} initialEnvironment={{ platform: "macos", architecture: "unknown" }} />)
  await act(async () => {})
  expect(screen.getByRole("link", { name: /Apple Silicon/ })).toHaveAttribute("href", installers[0].url)
  expect(screen.getByRole("link", { name: /Intel/ })).toHaveAttribute("href", installers[1].url)
})

it.each([["arm", "mac-arm"], ["x86", "mac-intel"]] as const)("uses native 64-bit %s Client Hints for a single direct Mac download", async (architecture, id) => {
  const getHighEntropyValues = vi.fn().mockResolvedValue({ architecture, bitness: "64" })
  hints({ platform: "macOS", getHighEntropyValues })
  render(<DownloadCurrentPlatform installers={installers} initialEnvironment={{ platform: "macos", architecture: "unknown" }} />)
  await waitFor(() => expect(screen.getAllByRole("link")).toHaveLength(1))
  expect(screen.getByRole("link", { name: "Download for Mac" })).toHaveAttribute("href", installers.find(item => item.id === id)!.url)
  expect(getHighEntropyValues).toHaveBeenCalledWith(["architecture", "bitness"])
})

it("falls back to platform picker if Windows has no EXE installer", () => {
  render(<DownloadCurrentPlatform installers={installers.filter(item => item.id !== "windows-exe")} initialEnvironment={{ platform: "windows", architecture: "x64" }} />)
  expect(screen.getByRole("link", { name: "Choose your platform" })).toHaveAttribute("href", "#desktop")
})

it.each([
  { platform: "unknown", architecture: "unknown" },
  { platform: "windows", architecture: "arm64" },
  { platform: "linux", architecture: "unsupported" },
] satisfies DownloadEnvironment[])("keeps manual platforms available for %j", initialEnvironment => {
  render(<DownloadCurrentPlatform installers={installers} initialEnvironment={initialEnvironment} />)
  const link = screen.getByRole("link", { name: "Choose your platform" })
  expect(link).toHaveAttribute("href", "#desktop")
  expect(link.closest('[data-fallback-platform="true"]')).not.toBeNull()
})

it("never invents a URL when the catalog failed", () => {
  render(<DownloadCurrentPlatform installers={[]} initialEnvironment={{ platform: "macos", architecture: "unknown" }} />)
  expect(screen.getAllByRole("link")).toHaveLength(1)
  expect(screen.getByRole("link")).toHaveAttribute("href", "#desktop")
})

it("recognizes an iPad's desktop-mode Mac fallback without offering a Mac DMG", () => {
  Object.defineProperty(navigator, "maxTouchPoints", { configurable: true, value: 5 })
  render(<DownloadCurrentPlatform installers={installers} initialEnvironment={{ platform: "macos", architecture: "unknown" }} />)
  expect(screen.getByRole("link", { name: "Join the beta" })).toHaveAttribute("href", IOS_TESTFLIGHT_URL)
  expect(screen.queryByRole("link", { name: /Download for Mac/ })).toBeNull()
})

it("retires a pending hints response before it can change a newer environment", async () => {
  let resolve!: (value: { architecture: string; bitness: string }) => void
  hints({ platform: "macOS", getHighEntropyValues: () => new Promise(done => { resolve = done }) })
  const view = render(<DownloadCurrentPlatform installers={installers} initialEnvironment={{ platform: "macos", architecture: "unknown" }} />)
  hints(undefined)
  view.rerender(<DownloadCurrentPlatform installers={installers} initialEnvironment={{ platform: "windows", architecture: "x64" }} />)
  await act(async () => resolve({ architecture: "arm", bitness: "64" }))
  expect(screen.getByRole("link", { name: "Download for Windows" })).toBeTruthy()
  expect(screen.queryByRole("link", { name: /Apple Silicon/ })).toBeNull()
})

it("keeps explicit unknown initialEnvironment deterministic even when navigator.userAgent reports Linux", () => {
  const originalUa = navigator.userAgent
  Object.defineProperty(navigator, "userAgent", {
    configurable: true,
    value: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
  })
  try {
    render(<DownloadCurrentPlatform installers={installers} initialEnvironment={{ platform: "unknown", architecture: "unknown" }} />)
    expect(screen.getByRole("link", { name: "Choose your platform" })).toHaveAttribute("href", "#desktop")
  } finally {
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: originalUa })
  }
})

it.each([
  ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36", "Download for Windows", "windows-exe"],
  ["Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36", "Download for Linux", "linux-appimage"],
  ["Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36", "Download for Linux", "linux-arm64-appimage"],
] as const)("detects %s from navigator.userAgent when initialEnvironment and Client Hints are absent", async (ua, label, id) => {
  const originalUa = navigator.userAgent
  Object.defineProperty(navigator, "userAgent", {
    configurable: true,
    value: ua,
  })
  try {
    render(<DownloadCurrentPlatform installers={installers} />)
    await waitFor(() => expect(screen.getByRole("link", { name: label })).toHaveAttribute("href", installers.find(item => item.id === id)!.url))
  } finally {
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: originalUa })
  }
})

it("offers both Mac chip choices from navigator.userAgent when initialEnvironment and Client Hints are absent", async () => {
  const originalUa = navigator.userAgent
  Object.defineProperty(navigator, "userAgent", {
    configurable: true,
    value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
  })
  try {
    render(<DownloadCurrentPlatform installers={installers} />)
    await waitFor(() => expect(screen.getByRole("link", { name: /Apple Silicon/ })).toHaveAttribute("href", installers[0].url))
    expect(screen.getByRole("link", { name: /Intel/ })).toHaveAttribute("href", installers[1].url)
  } finally {
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: originalUa })
  }
})

it("loads installers from GET /api/releases/catalog with stable loading rows and unavailable fallback", async () => {
  let resolveFetch!: (res: Response) => void
  const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { resolveFetch = resolve }))
  vi.stubGlobal("fetch", fetchMock)
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} })
  render(<DownloadPageClient />)
  expect(screen.getAllByText("Loading…")).toHaveLength(7)
  expect(screen.queryByText(/We couldn't load the download list/)).toBeNull()

  await act(async () => {
    resolveFetch(Response.json({
      installers: [
        ...installers,
        {
          id: "windows-msi",
          version: "1.0.0",
          bytes: 1000,
          url: "https://github.com/alookai/alook/releases/download/v1.0.0/Alook_1.0.0_x64_en-US.msi",
        },
      ],
      unavailable: false,
    }))
  })
  await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull())
  expect(screen.getByRole("link", { name: /Apple Silicon/ })).toHaveAttribute("href", installers[0].url)
  expect(fetchMock).toHaveBeenCalledWith("/api/releases/catalog", expect.objectContaining({ signal: expect.any(AbortSignal) }))
})

it("rejects duplicate retired windows-msi entries in catalog responses", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} })
  const retiredMsi = {
    id: "windows-msi",
    version: "1.0.0",
    bytes: 1000,
    url: "https://github.com/alookai/alook/releases/download/v1.0.0/Alook_1.0.0_x64_en-US.msi",
  }
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    installers: [...installers, retiredMsi, retiredMsi],
    unavailable: false,
  })))
  render(<DownloadPageClient />)
  await waitFor(() => expect(screen.getByText(/We couldn't load the download list/)).toBeTruthy())
})

it("tracks desktop_download_clicked on primary installer, iOS TestFlight, and platform-list clicks", () => {
  const spy = vi.spyOn(analytics, "trackDesktopDownloadClicked").mockImplementation(() => {})
  try {
    const view = render(
      <div onClick={(event) => event.preventDefault()}>
        <DownloadCurrentPlatform installers={installers} initialEnvironment={{ platform: "windows", architecture: "x64" }} />
      </div>,
    )
    fireEvent.click(screen.getByRole("link", { name: "Download for Windows" }))
    expect(spy).toHaveBeenCalledWith({
      surface: "download_page",
      platform: "windows",
      delivery: "direct_installer",
    })
    view.unmount()

    render(
      <div onClick={(event) => event.preventDefault()}>
        <DownloadCurrentPlatform installers={installers} initialEnvironment={{ platform: "ios", architecture: "unknown" }} />
      </div>,
    )
    fireEvent.click(screen.getByRole("link", { name: "Join the beta" }))
    expect(spy).toHaveBeenLastCalledWith({
      surface: "download_page",
      platform: "ios",
      delivery: "store_link",
    })
  } finally {
    spy.mockRestore()
  }
})

it("tracks desktop_download_clicked on DownloadPageView store and TestFlight links", () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} })
  const spy = vi.spyOn(analytics, "trackDesktopDownloadClicked").mockImplementation(() => {})
  try {
    render(
      <div onClick={(event) => event.preventDefault()}>
        <DownloadPageView
          catalog={{ installers, unavailable: false }}
          initialEnvironment={{ platform: "macos", architecture: "arm64" }}
        />
      </div>,
    )
    fireEvent.click(screen.getByRole("link", { name: "App Store" }))
    expect(spy).toHaveBeenLastCalledWith({
      surface: "download_page",
      platform: "ios",
      delivery: "store_link",
    })
    fireEvent.click(screen.getByRole("link", { name: "Google Play" }))
    expect(spy).toHaveBeenLastCalledWith({
      surface: "download_page",
      platform: "android",
      delivery: "store_link",
    })
    fireEvent.click(screen.getByRole("link", { name: /iPhone & iPad/ }))
    expect(spy).toHaveBeenLastCalledWith({
      surface: "download_page",
      platform: "ios",
      delivery: "store_link",
    })
  } finally {
    spy.mockRestore()
  }
})

it("renders the matching platform icon and formatted installer size pill for real release bytes", () => {
  const sizedInstallers = DOWNLOAD_TARGETS.map((target) => ({
    id: target.id,
    version: "0.1.116",
    bytes: target.id === "windows-exe" ? 5_114_776 : 7_064_055,
    url: `https://github.com/alookai/alook/releases/download/v0.1.116/${target.id}`,
  }))
  const { container, rerender } = render(
    <DownloadCurrentPlatform installers={sizedInstallers} initialEnvironment={{ platform: "macos", architecture: "arm64" }} />,
  )
  expect(container.querySelector('[data-platform-icon="macos"]')).not.toBeNull()
  expect(screen.getByTestId("download-current-size")).toHaveTextContent("7.1 MB")

  rerender(
    <DownloadCurrentPlatform installers={sizedInstallers} initialEnvironment={{ platform: "windows", architecture: "x64" }} />,
  )
  expect(container.querySelector('[data-platform-icon="windows"]')).not.toBeNull()
  expect(screen.getByTestId("download-current-size")).toHaveTextContent("5.1 MB")
})
