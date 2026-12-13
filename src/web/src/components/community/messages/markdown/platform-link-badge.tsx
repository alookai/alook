import type { ComponentPropsWithoutRef } from "react"
import { Link2, Mail, MonitorDot } from "@/components/icons/lucide";
import {
  SiAnthropic,
  SiArxiv,
  SiCloudflare,
  SiDevdotto,
  SiDiscord,
  SiFigma,
  SiGithub,
  SiGitlab,
  SiGoogledrive,
  SiHashnode,
  SiLinear,
  SiLoom,
  SiMedium,
  SiNotion,
  SiNpm,
  SiProducthunt,
  SiReddit,
  SiStackoverflow,
  SiSubstack,
  SiVercel,
  SiWikipedia,
  SiX,
  SiXiaohongshu,
  SiYcombinator,
  SiYoutube,
  SiZhihu,
} from "@icons-pack/react-simple-icons"
import type { PlatformLinkKind } from "@/lib/community/platform-link"
import { matchPlatformLink } from "@/lib/community/platform-link"
import { cn } from "@/lib/utils"
import { OpenAILogo } from "@/components/brand/provider-logo"
import { AlookLogoMark } from "../../../brand/alook-logo-mark"
import { MessageExternalLink } from "./message-external-link"
import { restorePiiSentinelsInHref, restorePiiSentinelsToOriginal } from "./pii-sentinel"
import { useRedactedContext } from "./redacted-text"

const ICONS = {
  github: SiGithub,
  gitlab: SiGitlab,
  x: SiX,
  reddit: SiReddit,
  youtube: SiYoutube,
  figma: SiFigma,
  notion: SiNotion,
  discord: SiDiscord,
  linear: SiLinear,
  "google-drive": SiGoogledrive,
  cloudflare: SiCloudflare,
  vercel: SiVercel,
  npm: SiNpm,
  loom: SiLoom,
  anthropic: SiAnthropic,
  stackoverflow: SiStackoverflow,
  "hacker-news": SiYcombinator,
  substack: SiSubstack,
  medium: SiMedium,
  "dev-community": SiDevdotto,
  hashnode: SiHashnode,
  "product-hunt": SiProducthunt,
  arxiv: SiArxiv,
  wikipedia: SiWikipedia,
  zhihu: SiZhihu,
  xiaohongshu: SiXiaohongshu,
} satisfies Record<Exclude<PlatformLinkKind, "alook" | "local" | "email" | "openai">, typeof SiGithub>

type PlatformLinkBadgeProps = ComponentPropsWithoutRef<"a"> & {
  node?: unknown
}

export function PlatformLinkBadge({
  children,
  className,
  href: rawHref,
  title: rawTitle,
  node: _node,
  ...props
}: PlatformLinkBadgeProps) {
  const { piiSpans, originalText } = useRedactedContext()
  const href = restorePiiSentinelsInHref(rawHref, piiSpans, originalText)
  const title = typeof rawTitle === "string"
    ? restorePiiSentinelsToOriginal(rawTitle, piiSpans, originalText)
    : rawTitle
  const platform = matchPlatformLink(href)
  const visibleLabel = typeof children === "string" ? children.trim() : ""
  if (!platform) {
    const fallbackLabel = href
      ? visibleLabel && visibleLabel !== href
        ? `${visibleLabel} — Link: ${href}`
        : `Link: ${href}`
      : (visibleLabel || undefined)
    return (
      <MessageExternalLink
        {...props}
        href={href}
        title={title}
        className={cn("platform-link-badge", className)}
        data-platform-link="generic"
        aria-label={props["aria-label"] ?? fallbackLabel}
      >
        <Link2 className="platform-link-badge-icon" aria-hidden="true" />
        <span className="platform-link-badge-label">{children}</span>
      </MessageExternalLink>
    )
  }

  const icon = (() => {
    if (platform.kind === "alook") {
      return <AlookLogoMark characterOnly className="platform-link-badge-icon" />
    }

    if (platform.kind === "email") {
      return <Mail className="platform-link-badge-icon" aria-hidden="true" />
    }

    if (platform.kind === "local") {
      return <MonitorDot className="platform-link-badge-icon" aria-hidden="true" />
    }

    if (platform.kind === "openai") {
      return <OpenAILogo className="platform-link-badge-icon" aria-hidden="true" />
    }

    const Icon = ICONS[platform.kind]
    return <Icon className="platform-link-badge-icon" aria-hidden="true" />
  })()

  const platformAriaLabel = visibleLabel && visibleLabel !== href
    ? `${visibleLabel} — ${platform.label}: ${href}`
    : `${platform.label}: ${href}`

  return (
    <MessageExternalLink
      {...props}
      href={href}
      title={title}
      className={cn("platform-link-badge", className)}
      data-platform-link={platform.kind}
      aria-label={props["aria-label"] ?? platformAriaLabel}
    >
      {icon}
      <span className="platform-link-badge-label">{children}</span>
    </MessageExternalLink>
  )
}
