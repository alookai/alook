"use client"

import { useState } from "react"
import {
  DesktopPlatformIcon,
  formatInstallerSizeLabel,
  InstallerSizeBadge,
} from "@/components/download/platform-icon"
import { buttonVariants } from "@/components/ui/button"
import { useDownloadCatalog } from "@/hooks/use-download-catalog"
import { useDownloadEnvironment } from "@/hooks/use-download-environment"
import { trackDesktopDownloadClicked } from "@/lib/analytics"
import type { DesktopDownloadSurface } from "@/lib/product-analytics-contract"
import {
  currentDownloadTargets,
  type DownloadEnvironment,
  type DownloadInstaller,
  type DownloadPlatform,
} from "@/lib/download-platforms"
import { cn } from "@/lib/utils"

const DESKTOP_PLATFORM_CTA = {
  macos: { label: "Download for Mac", fallbackHref: "/download#macos", estimatedSize: "~7 MB" },
  windows: { label: "Download for Windows", fallbackHref: "/download#windows", estimatedSize: "~5 MB" },
  linux: { label: "Download for Linux", fallbackHref: "/download#linux", estimatedSize: undefined },
} as const

function needsDirectInstallerCatalog(environment: DownloadEnvironment): boolean {
  if (environment.platform === "macos" || environment.platform === "linux") {
    return environment.architecture === "arm64" || environment.architecture === "x64"
  }
  if (environment.platform === "windows") {
    return environment.architecture !== "arm64" && environment.architecture !== "unsupported"
  }
  return false
}

export function resolveHeroDownloadAction(
  environment: DownloadEnvironment,
  installers: DownloadInstaller[],
  fallbackLabel: string,
): { label: string; href: string; sizeLabel?: string; iconPlatform: DownloadPlatform } {
  if (
    environment.platform !== "macos"
    && environment.platform !== "windows"
    && environment.platform !== "linux"
  ) {
    return { label: fallbackLabel, href: "/download", sizeLabel: "~7 MB", iconPlatform: "unknown" }
  }
  if (environment.architecture === "unsupported") {
    return { label: fallbackLabel, href: "/download", sizeLabel: "~7 MB", iconPlatform: "unknown" }
  }
  if (environment.platform === "windows" && environment.architecture === "arm64") {
    return { label: fallbackLabel, href: "/download", sizeLabel: "~7 MB", iconPlatform: "unknown" }
  }
  const desktop = DESKTOP_PLATFORM_CTA[environment.platform]
  if (
    (environment.platform === "macos" || environment.platform === "linux")
    && environment.architecture === "unknown"
  ) {
    return {
      label: desktop.label,
      href: desktop.fallbackHref,
      sizeLabel: desktop.estimatedSize,
      iconPlatform: environment.platform,
    }
  }
  const targets = currentDownloadTargets(environment)
  const installer = targets.map((id) => installers.find((item) => item.id === id)).find(Boolean)
  return {
    label: desktop.label,
    href: installer?.url ?? desktop.fallbackHref,
    sizeLabel: formatInstallerSizeLabel(installer?.bytes) ?? desktop.estimatedSize,
    iconPlatform: environment.platform,
  }
}

export function HeroDownloadCta({
  fallbackLabel = "Download Desktop",
  surface = "hero",
  size,
  testId = "hero-download-cta",
  className,
  highlight = true,
  showSizeHint = true,
  onMouseEnter,
  onMouseLeave,
}: {
  fallbackLabel?: string
  surface?: DesktopDownloadSurface
  size?: "default" | "sm" | "lg"
  testId?: string
  className?: string
  highlight?: boolean
  showSizeHint?: boolean
  onMouseEnter?: () => void
  onMouseLeave?: () => void
}) {
  const environment = useDownloadEnvironment()
  const [catalogRequested, setCatalogRequested] = useState(false)
  const { catalog } = useDownloadCatalog(catalogRequested && needsDirectInstallerCatalog(environment))
  const { label, href, sizeLabel, iconPlatform } = resolveHeroDownloadAction(environment, catalog.installers, fallbackLabel)
  const variant = highlight ? "default" : "secondary"
  const requestCatalog = () => {
    if (!catalogRequested && needsDirectInstallerCatalog(environment)) {
      setCatalogRequested(true)
    }
  }

  return (
    <a
      href={href}
      onClick={() => trackDesktopDownloadClicked({
        surface,
        platform: environment.platform,
        delivery: href.startsWith("/download") ? "download_page" : "direct_installer",
      })}
      onPointerEnter={requestCatalog}
      onFocus={requestCatalog}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      data-variant={variant}
      data-size={size}
      data-testid={testId}
      className={cn(buttonVariants({ variant, size: size ?? "lg" }), className)}
    >
      <DesktopPlatformIcon platform={iconPlatform} className="size-4 shrink-0" />
      <span>{label}</span>
      {showSizeHint && <InstallerSizeBadge sizeLabel={sizeLabel} />}
    </a>
  )
}
