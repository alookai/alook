import { ArrowDown } from "lucide-react"
import { SiAndroid, SiApple, SiLinux } from "@icons-pack/react-simple-icons"
import type { DownloadPlatform } from "@/lib/download-platforms"
import { cn } from "@/lib/utils"

export function formatInstallerSizeLabel(bytes?: number): string | undefined {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return undefined
  const mb = bytes / (1024 * 1024)
  if (mb < 0.1) return undefined
  return mb < 10 ? `${mb.toFixed(1)} MB` : `${Math.round(mb)} MB`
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
    <span
      data-testid={testId}
      className={cn(
        "ml-0.5 rounded-full bg-current/14 px-2 py-0.5 font-mono text-xs font-medium leading-none tracking-tight tabular-nums",
        className,
      )}
    >
      {sizeLabel}
    </span>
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
