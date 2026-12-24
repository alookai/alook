import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  bindAccountLocalStorageOwner,
  clearAccountLocalStorage,
} from "./account-local-storage"
import {
  WEB_DESKTOP_DOWNLOAD_PROMPT_DISMISSED_PREFIX,
  dismissWebDesktopDownloadPrompt,
  isWebDesktopDownloadPromptDismissed,
  webDesktopDownloadPromptDismissedKey,
} from "./web-desktop-download-prompt"
import { resolveWebDesktopDownloadAction } from "@/components/community/shell/web-desktop-download-dialog"
import type { DownloadInstaller } from "@/lib/download-platforms"

const SAMPLE_INSTALLERS: DownloadInstaller[] = [
  {
    id: "mac-arm",
    version: "0.1.95",
    url: "https://downloads.alook.ai/Alook_0.1.95_aarch64.dmg",
    bytes: 18_000_000,
  },
  {
    id: "mac-intel",
    version: "0.1.95",
    url: "https://downloads.alook.ai/Alook_0.1.95_x64.dmg",
    bytes: 19_000_000,
  },
  {
    id: "windows-exe",
    version: "0.1.95",
    url: "https://downloads.alook.ai/Alook_0.1.95_x64.exe",
    bytes: 21_000_000,
  },
  {
    id: "linux-appimage",
    version: "0.1.95",
    url: "https://downloads.alook.ai/Alook_0.1.95_amd64.AppImage",
    bytes: 22_000_000,
  },
  {
    id: "linux-arm64-appimage",
    version: "0.1.95",
    url: "https://downloads.alook.ai/Alook_0.1.95_aarch64.AppImage",
    bytes: 21_500_000,
  },
]

describe("web-desktop-download-prompt storage", () => {
  let backing: Map<string, string>

  beforeEach(() => {
    backing = new Map()
    vi.unstubAllGlobals()
    vi.stubGlobal("window", new EventTarget())
    vi.stubGlobal("localStorage", {
      get length() {
        return backing.size
      },
      key: vi.fn((index: number) => Array.from(backing.keys())[index] ?? null),
      getItem: vi.fn((key: string) => backing.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => {
        backing.set(key, value)
      }),
      removeItem: vi.fn((key: string) => {
        backing.delete(key)
      }),
    })
    clearAccountLocalStorage()
  })

  afterEach(() => {
    clearAccountLocalStorage()
    vi.unstubAllGlobals()
  })

  it("isolates dismissal state per account and fails closed on empty accountId", () => {
    expect(webDesktopDownloadPromptDismissedKey("acct-1")).toBe(
      `${WEB_DESKTOP_DOWNLOAD_PROMPT_DISMISSED_PREFIX}acct-1`,
    )
    expect(isWebDesktopDownloadPromptDismissed("")).toBe(true)
    dismissWebDesktopDownloadPrompt("")
    expect(backing.size).toBe(0)

    expect(isWebDesktopDownloadPromptDismissed("acct-1")).toBe(false)
    expect(isWebDesktopDownloadPromptDismissed("acct-2")).toBe(false)

    dismissWebDesktopDownloadPrompt("acct-1")
    expect(isWebDesktopDownloadPromptDismissed("acct-1")).toBe(true)
    expect(isWebDesktopDownloadPromptDismissed("acct-2")).toBe(false)
  })

  it("clears persisted dismissal on clearAccountLocalStorage and owner switch", () => {
    bindAccountLocalStorageOwner("acct-1")
    dismissWebDesktopDownloadPrompt("acct-1")
    expect(isWebDesktopDownloadPromptDismissed("acct-1")).toBe(true)

    clearAccountLocalStorage("acct-1")
    expect(isWebDesktopDownloadPromptDismissed("acct-1")).toBe(false)

    bindAccountLocalStorageOwner("acct-1")
    dismissWebDesktopDownloadPrompt("acct-1")
    bindAccountLocalStorageOwner("acct-2")
    expect(isWebDesktopDownloadPromptDismissed("acct-1")).toBe(false)
    expect(isWebDesktopDownloadPromptDismissed("acct-2")).toBe(false)
  })
})

describe("resolveWebDesktopDownloadAction", () => {
  it("resolves direct installer URLs for macOS Apple Silicon, macOS Intel, Windows, and Linux", () => {
    expect(
      resolveWebDesktopDownloadAction(
        { platform: "macos", architecture: "arm64" },
        SAMPLE_INSTALLERS,
      ),
    ).toEqual({
      href: "https://downloads.alook.ai/Alook_0.1.95_aarch64.dmg",
      openInNewTab: false,
      primaryLabel: "Download for macOS",
      specLabel: "macOS · Apple Silicon · v0.1.95",
      platformIcon: "apple",
      showAllPlatforms: true,
    })

    expect(
      resolveWebDesktopDownloadAction(
        { platform: "macos", architecture: "x64" },
        SAMPLE_INSTALLERS,
      ),
    ).toEqual({
      href: "https://downloads.alook.ai/Alook_0.1.95_x64.dmg",
      openInNewTab: false,
      primaryLabel: "Download for macOS",
      specLabel: "macOS · Intel · v0.1.95",
      platformIcon: "apple",
      showAllPlatforms: true,
    })

    expect(
      resolveWebDesktopDownloadAction(
        { platform: "windows", architecture: "x64" },
        SAMPLE_INSTALLERS,
      ),
    ).toEqual({
      href: "https://downloads.alook.ai/Alook_0.1.95_x64.exe",
      openInNewTab: false,
      primaryLabel: "Download for Windows",
      specLabel: "Windows · x64 · v0.1.95",
      platformIcon: "monitor",
      showAllPlatforms: true,
    })

    expect(
      resolveWebDesktopDownloadAction(
        { platform: "linux", architecture: "x64" },
        SAMPLE_INSTALLERS,
      ),
    ).toEqual({
      href: "https://downloads.alook.ai/Alook_0.1.95_amd64.AppImage",
      openInNewTab: false,
      primaryLabel: "Download for Linux",
      specLabel: "Linux · x64 · v0.1.95",
      platformIcon: "linux",
      showAllPlatforms: true,
    })

    expect(
      resolveWebDesktopDownloadAction(
        { platform: "linux", architecture: "arm64" },
        SAMPLE_INSTALLERS,
      ),
    ).toEqual({
      href: "https://downloads.alook.ai/Alook_0.1.95_aarch64.AppImage",
      openInNewTab: false,
      primaryLabel: "Download for Linux",
      specLabel: "Linux · ARM64 · v0.1.95",
      platformIcon: "linux",
      showAllPlatforms: true,
    })

    expect(
      resolveWebDesktopDownloadAction(
        { platform: "linux", architecture: "unknown" },
        SAMPLE_INSTALLERS,
      ),
    ).toEqual({
      href: "/download#linux",
      openInNewTab: true,
      primaryLabel: "Download for Linux",
      specLabel: "Linux",
      platformIcon: "linux",
      showAllPlatforms: true,
    })

    expect(
      resolveWebDesktopDownloadAction(
        { platform: "linux", architecture: "arm64" },
        SAMPLE_INSTALLERS.filter((item) => item.id !== "linux-arm64-appimage"),
      ),
    ).toEqual({
      href: "/download#linux",
      openInNewTab: true,
      primaryLabel: "Download for Linux",
      specLabel: "Linux",
      platformIcon: "linux",
      showAllPlatforms: true,
    })
  })

  it("falls back to /download anchors when installer is unavailable or macOS chip is unknown", () => {
    expect(
      resolveWebDesktopDownloadAction(
        { platform: "macos", architecture: "unknown" },
        SAMPLE_INSTALLERS,
      ),
    ).toEqual({
      href: "/download#macos",
      openInNewTab: true,
      primaryLabel: "Download for macOS",
      specLabel: "macOS",
      platformIcon: "apple",
      showAllPlatforms: true,
    })

    expect(
      resolveWebDesktopDownloadAction(
        { platform: "windows", architecture: "x64" },
        [],
      ),
    ).toEqual({
      href: "/download#windows",
      openInNewTab: true,
      primaryLabel: "Download for Windows",
      specLabel: "Windows",
      platformIcon: "monitor",
      showAllPlatforms: true,
    })

    expect(
      resolveWebDesktopDownloadAction(
        { platform: "linux", architecture: "x64" },
        [],
      ),
    ).toEqual({
      href: "/download#linux",
      openInNewTab: true,
      primaryLabel: "Download for Linux",
      specLabel: "Linux",
      platformIcon: "linux",
      showAllPlatforms: true,
    })

    expect(
      resolveWebDesktopDownloadAction(
        { platform: "unknown", architecture: "unknown" },
        SAMPLE_INSTALLERS,
      ),
    ).toEqual({
      href: "/download",
      openInNewTab: true,
      primaryLabel: "Download Desktop App",
      specLabel: "macOS · Windows · Linux",
      platformIcon: "monitor",
      showAllPlatforms: false,
    })
  })
})
