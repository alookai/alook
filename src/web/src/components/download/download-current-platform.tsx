"use client"

import * as m from "#paraglide/messages"
import { ArrowUpRight } from "lucide-react"
import { DOWNLOAD_TARGETS, IOS_TESTFLIGHT_URL, currentDownloadTargets, type DownloadEnvironment, type DownloadInstaller } from "@/lib/download-platforms"
import { buttonVariants } from "@/components/ui/button"
import { useDownloadEnvironment } from "@/hooks/use-download-environment"
import { trackDesktopDownloadClicked } from "@/lib/analytics"
import { DesktopPlatformIcon, formatInstallerSizeLabel, InstallerSizeBadge } from "@/components/home/hero-download-cta"

// The shared keycap button (ui/Button styles + data-variant for the theme), on a native link.
const PRIMARY = buttonVariants({ size: "lg" }) + " h-12 px-5 text-sm"

const LABELS = {
  "mac-arm": m.download_for_mac(),
  "mac-intel": m.download_for_mac(),
  "windows-exe": m.download_for_windows(),
  "windows-msi": m.download_for_windows(),
  "linux-appimage": m.download_for_linux(),
  "linux-deb": m.download_for_linux(),
  "linux-rpm": m.download_for_linux(),
  "linux-arm64-appimage": m.download_for_linux(),
  "linux-arm64-deb": m.download_for_linux(),
  "linux-arm64-rpm": m.download_for_linux(),
  "android-apk": m.download_for_android(),
} as const

const CHIP_CHOICE_LABELS: Partial<Record<DownloadInstaller["id"], string>> = {
  "mac-arm": m.download_chip_mac_arm(),
  "mac-intel": m.download_chip_mac_intel(),
  "linux-appimage": m.download_chip_linux_x64(),
  "linux-arm64-appimage": m.download_chip_linux_arm64(),
}

const TARGET_PLATFORM_BY_ID = Object.fromEntries(DOWNLOAD_TARGETS.map(target => [target.id, target.platform])) as Record<DownloadInstaller["id"], "macos" | "windows" | "linux" | "android">

export function DownloadCurrentPlatform({ installers, initialEnvironment }: { installers: DownloadInstaller[]; initialEnvironment?: DownloadEnvironment }) {
  const environment = useDownloadEnvironment(initialEnvironment)
  const targets = currentDownloadTargets(environment)
  const available = targets.flatMap(id => installers.find(installer => installer.id === id) ?? [])
  const chooseChip = (environment.platform === "macos" || environment.platform === "linux") && environment.architecture === "unknown"
  const choices = chooseChip ? available : available.slice(0, 1)
  if (choices.length) {
    return (
      <>
        {choices.map((installer) => {
          const platform = TARGET_PLATFORM_BY_ID[installer.id] ?? "unknown"
          return (
            <a
              key={installer.id}
              data-variant="default"
              className={PRIMARY}
              href={installer.url}
              onClick={() => trackDesktopDownloadClicked({
                surface: "download_page",
                platform,
                delivery: "direct_installer",
              })}
            >
              <DesktopPlatformIcon platform={platform} className="size-4" />
              <span>{chooseChip ? (CHIP_CHOICE_LABELS[installer.id] ?? LABELS[installer.id]) : LABELS[installer.id]}</span>
              <InstallerSizeBadge sizeLabel={formatInstallerSizeLabel(installer.bytes)} testId="download-current-size" />
            </a>
          )
        })}
      </>
    )
  }
  if (environment.platform === "ios") {
    return (
      <a
        data-variant="default"
        className={PRIMARY}
        href={IOS_TESTFLIGHT_URL}
        onClick={() =>
          trackDesktopDownloadClicked({
            surface: "download_page",
            platform: "ios",
            delivery: "store_link",
          })
        }
      >
        <DesktopPlatformIcon platform="ios" className="size-4" />
        {m.download_ios_join_beta()}
        <ArrowUpRight size={18} aria-hidden="true" />
      </a>
    )
  }
  return (
    <a data-variant="default" data-fallback-platform="true" className={PRIMARY} href="#desktop">
      <DesktopPlatformIcon platform="unknown" className="size-4" />
      {m.download_choose_platform()}
    </a>
  )
}
