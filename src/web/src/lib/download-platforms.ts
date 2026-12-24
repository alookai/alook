import type { DownloadInstaller, DownloadTargetId } from "@alook/shared/release-manifest"

export type { DownloadInstaller, DownloadTargetId }
export const IOS_TESTFLIGHT_URL = "https://testflight.apple.com/join/4fHgVBVF"
export const ALOOK_RELEASES_URL = "https://github.com/alookai/alook/releases"

export const DOWNLOAD_TARGETS = [
  { id: "mac-arm", platform: "macos", label: "Apple Silicon", format: "DMG", suffix: "_aarch64.dmg" },
  { id: "mac-intel", platform: "macos", label: "Intel", format: "DMG", suffix: "_x64.dmg" },
  { id: "windows-exe", platform: "windows", label: "Windows x64", format: "EXE", suffix: "_x64-setup.exe" },
  { id: "windows-msi", platform: "windows", label: "Windows x64", format: "MSI", suffix: "_x64_en-US.msi" },
  { id: "linux-deb", platform: "linux", label: "Debian / Ubuntu · x64", format: "DEB", suffix: "_amd64.deb" },
  { id: "linux-rpm", platform: "linux", label: "Fedora / RHEL · x64", format: "RPM", suffix: ".x86_64.rpm" },
  { id: "linux-appimage", platform: "linux", label: "Linux x64", format: "AppImage", suffix: "_amd64.AppImage" },
  { id: "linux-arm64-deb", platform: "linux", label: "Debian / Ubuntu · ARM64", format: "DEB", suffix: "_arm64.deb" },
  { id: "linux-arm64-rpm", platform: "linux", label: "Fedora / RHEL · ARM64", format: "RPM", suffix: ".aarch64.rpm" },
  { id: "linux-arm64-appimage", platform: "linux", label: "Linux ARM64", format: "AppImage", suffix: "_aarch64.AppImage" },
  { id: "android-apk", platform: "android", label: "Android", format: "APK", suffix: "_android.apk" },
] as const satisfies readonly { id: DownloadTargetId; platform: string; label: string; format: string; suffix: string }[]

export const LINUX_ARM64_TARGET_IDS: ReadonlySet<DownloadTargetId> = new Set([
  "linux-arm64-deb",
  "linux-arm64-rpm",
  "linux-arm64-appimage",
])

export function hasLinuxArm64Installers(installers: readonly DownloadInstaller[]): boolean {
  return installers.some((installer) => LINUX_ARM64_TARGET_IDS.has(installer.id))
}

export type DownloadPlatform = (typeof DOWNLOAD_TARGETS)[number]["platform"] | "ios" | "unknown"

export type DownloadArchitecture = "arm64" | "x64" | "unsupported" | "unknown"
export type DownloadEnvironment = { platform: DownloadPlatform; architecture: DownloadArchitecture }
export const UNKNOWN_DOWNLOAD_ENVIRONMENT: DownloadEnvironment = { platform: "unknown", architecture: "unknown" }

export function downloadPlatformFromOS(name = ""): DownloadPlatform {
  const os = name.toLowerCase()
  if (os === "android") return "android"
  if (os === "ios") return "ios"
  if (["macos", "mac os"].includes(os)) return "macos"
  if (os === "windows") return "windows"
  if (["linux", "ubuntu", "debian", "fedora", "arch", "centos", "red hat", "linux mint", "suse"].includes(os)) return "linux"
  return "unknown"
}

export function downloadArchitecture(architecture = "", bitness?: string): DownloadArchitecture {
  const arch = architecture.toLowerCase()
  if (!arch) return "unknown"
  if (arch === "arm64" || arch === "aarch64" || (arch === "arm" && bitness === "64")) return "arm64"
  if (["amd64", "x86_64", "x64"].includes(arch) || (arch === "x86" && bitness === "64")) return "x64"
  return "unsupported"
}

export function detectDownloadEnvironmentFromUserAgent(ua = ""): DownloadEnvironment {
  if (!ua) return UNKNOWN_DOWNLOAD_ENVIRONMENT
  let platform: DownloadPlatform = "unknown"
  if (/android/i.test(ua)) platform = "android"
  else if (/\b(?:iphone|ipad|ipod)\b/i.test(ua)) platform = "ios"
  else if (/\b(?:macintosh|mac os x|macos)\b/i.test(ua)) platform = "macos"
  else if (/\bwindows\b/i.test(ua)) platform = "windows"
  else if (/\b(?:linux|ubuntu|debian|fedora|x11)\b/i.test(ua)) platform = "linux"

  if (platform === "macos" || platform === "ios" || platform === "android" || platform === "unknown") {
    return { platform, architecture: "unknown" }
  }
  if (/\b(?:arm64|aarch64)\b/i.test(ua)) return { platform, architecture: "arm64" }
  if (/\b(?:x86_64|x64|win64|wow64|amd64)\b/i.test(ua)) return { platform, architecture: "x64" }
  return { platform, architecture: "unknown" }
}

export function currentDownloadTargets(environment: DownloadEnvironment): DownloadTargetId[] {
  const { platform, architecture } = environment
  if (platform === "android") return ["android-apk"]
  if (platform === "macos") {
    if (architecture === "arm64") return ["mac-arm"]
    if (architecture === "x64") return ["mac-intel"]
    return architecture === "unknown" ? ["mac-arm", "mac-intel"] : []
  }
  if (platform === "linux") {
    if (architecture === "x64") return ["linux-appimage", "linux-deb", "linux-rpm"]
    if (architecture === "arm64") return ["linux-arm64-appimage", "linux-arm64-deb", "linux-arm64-rpm"]
    return architecture === "unknown" ? ["linux-appimage", "linux-arm64-appimage"] : []
  }
  if (architecture === "arm64" || architecture === "unsupported") return []
  if (platform === "windows") return ["windows-exe", "windows-msi"]
  return []
}
