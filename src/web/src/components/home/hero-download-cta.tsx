"use client"

import { useId, useState, type ReactNode } from "react"
import { download_for_linux } from "#paraglide/messages/download_for_linux"
import { download_for_mac } from "#paraglide/messages/download_for_mac"
import { download_for_windows } from "#paraglide/messages/download_for_windows"
import { home_hero_download_cta } from "#paraglide/messages/home_hero_download_cta"
import { getLocale } from "#paraglide/runtime"
import { ArrowDown } from "lucide-react"
import { localizePublicPath, type PublicLocale } from "@/lib/i18n/public-routes"
import { SiAndroid, SiApple, SiLinux } from "@icons-pack/react-simple-icons"
import { Badge } from "@/components/ui/badge"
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

const ESTIMATED_DESKTOP_INSTALLER_SIZE = {
  macos: "~10\u00A0MB",
  windows: "~5\u00A0MB",
  linux: undefined,
  default: "~10\u00A0MB",
} as const

export { ESTIMATED_DESKTOP_INSTALLER_SIZE }

const DESKTOP_PLATFORM_CTA = {
  macos: {
    get label() { return download_for_mac() },
    fallbackHref: "/download#macos",
    estimatedSize: ESTIMATED_DESKTOP_INSTALLER_SIZE.macos,
  },
  windows: {
    get label() { return download_for_windows() },
    fallbackHref: "/download#windows",
    estimatedSize: ESTIMATED_DESKTOP_INSTALLER_SIZE.windows,
  },
  linux: {
    get label() { return download_for_linux() },
    fallbackHref: "/download#linux",
    estimatedSize: ESTIMATED_DESKTOP_INSTALLER_SIZE.linux,
  },
} as const

const INSTALLER_BADGE_STYLE = {
  backgroundColor: "color-mix(in oklab, currentColor 14%, transparent)",
} as const

export function formatInstallerSizeLabel(bytes?: number): string | undefined {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return undefined
  const mb = bytes / 1_000_000
  if (mb < 0.1) return undefined
  return mb < 9.95 ? `${mb.toFixed(1)}\u00A0MB` : `${Math.round(mb)}\u00A0MB`
}

export function InstallerSizeBadge({
  sizeLabel,
  testId = "hero-download-size",
  className,
}: {
  sizeLabel?: string
  testId?: string
  className?: string
}) {
  if (!sizeLabel) return null
  return (
    <>
      <span className="sr-only">, </span>
      <span
        data-testid={testId}
        style={INSTALLER_BADGE_STYLE}
        className={cn(
          "ml-0.5 rounded-full px-2 py-0.5 font-mono text-xs font-medium leading-none tracking-tight tabular-nums",
          className,
        )}
      >
        {sizeLabel}
      </span>
    </>
  )
}

function WindowsGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="currentColor"
      data-platform-icon="windows"
      className={cn("size-4 shrink-0", className)}
      aria-hidden="true"
    >
      <rect x="1.5" y="1.5" width="5.75" height="5.75" rx="0.5" />
      <rect x="8.75" y="1.5" width="5.75" height="5.75" rx="0.5" />
      <rect x="1.5" y="8.75" width="5.75" height="5.75" rx="0.5" />
      <rect x="8.75" y="8.75" width="5.75" height="5.75" rx="0.5" />
    </svg>
  )
}

export function DesktopPlatformIcon({
  platform,
  className,
}: {
  platform: DownloadPlatform
  className?: string
}) {
  const iconClass = cn("size-4 shrink-0", className)
  if (platform === "macos" || platform === "ios") {
    return <SiApple title="" data-platform-icon={platform} className={iconClass} aria-hidden="true" />
  }
  if (platform === "windows") {
    return <WindowsGlyph className={className} />
  }
  if (platform === "linux") {
    return <SiLinux title="" data-platform-icon="linux" className={iconClass} aria-hidden="true" />
  }
  if (platform === "android") {
    return <SiAndroid title="" data-platform-icon="android" className={iconClass} aria-hidden="true" />
  }
  return <ArrowDown data-platform-icon="unknown" className={iconClass} aria-hidden="true" />
}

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
    return { label: fallbackLabel, href: "/download", sizeLabel: ESTIMATED_DESKTOP_INSTALLER_SIZE.default, iconPlatform: "unknown" }
  }
  if (environment.architecture === "unsupported") {
    return { label: fallbackLabel, href: "/download", sizeLabel: ESTIMATED_DESKTOP_INSTALLER_SIZE.default, iconPlatform: "unknown" }
  }
  if (environment.platform === "windows" && environment.architecture === "arm64") {
    return { label: fallbackLabel, href: "/download", sizeLabel: ESTIMATED_DESKTOP_INSTALLER_SIZE.default, iconPlatform: "unknown" }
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
    sizeLabel: desktop.estimatedSize,
    iconPlatform: environment.platform,
  }
}

function withDownloadRef(href: string, downloadRef?: string): string {
  if (!downloadRef || !href.startsWith("/download")) return href
  const [base, hash] = href.split("#")
  const sep = base.includes("?") ? "&" : "?"
  return `${base}${sep}ref=${encodeURIComponent(downloadRef)}${hash ? `#${hash}` : ""}`
}

export function HeroDownloadCta({
  fallbackLabel = home_hero_download_cta(),
  surface = "hero",
  downloadRef,
  size,
  testId = "hero-download-cta",
  benefitBadge,
  benefitBadgeClassName,
  benefitBadgeTestId,
  wrapperClassName,
  className,
  highlight = true,
  onMouseEnter,
  onMouseLeave,
}: {
  fallbackLabel?: string
  surface?: DesktopDownloadSurface
  downloadRef?: string
  size?: "default" | "sm" | "lg"
  testId?: string
  benefitBadge?: ReactNode
  benefitBadgeClassName?: string
  benefitBadgeTestId?: string
  wrapperClassName?: string
  className?: string
  highlight?: boolean
  onMouseEnter?: () => void
  onMouseLeave?: () => void
}) {
  const badgeId = useId()
  const environment = useDownloadEnvironment()
  const [catalogRequested, setCatalogRequested] = useState(false)
  const { catalog } = useDownloadCatalog(catalogRequested && needsDirectInstallerCatalog(environment))
  const action = resolveHeroDownloadAction(environment, catalog.installers, fallbackLabel)
  const { label, href: rawHref, sizeLabel, iconPlatform } = action
  const active = getLocale()
  const locale: PublicLocale =
    active === "zh-CN" || active === "zh-TW" || active === "ja" || active === "ko" ? active : "en"
  const hrefWithRef = withDownloadRef(rawHref, downloadRef)
  const href = rawHref.startsWith("/download") ? localizePublicPath(hrefWithRef, locale) : hrefWithRef
  const variant = highlight ? "default" : "secondary"
  const requestCatalog = () => {
    if (!catalogRequested && needsDirectInstallerCatalog(environment)) {
      setCatalogRequested(true)
    }
  }

  const link = (
    <a
      href={href}
      aria-describedby={benefitBadge ? badgeId : undefined}
      onClick={() => trackDesktopDownloadClicked({
        surface,
        platform: environment.platform,
        delivery: rawHref.startsWith("/download") ? "download_page" : "direct_installer",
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
      <InstallerSizeBadge sizeLabel={sizeLabel} />
    </a>
  )

  if (!benefitBadge) return link

  return (
    <span className={cn("relative inline-flex", wrapperClassName)}>
      {link}
      <Badge
        id={badgeId}
        variant="gold"
        data-testid={benefitBadgeTestId}
        className={cn("pointer-events-none select-none", benefitBadgeClassName)}
      >
        {benefitBadge}
      </Badge>
    </span>
  )
}
