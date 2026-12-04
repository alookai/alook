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
import { OpenAILogo } from "@/components/provider-logo"
import { MessageExternalLink } from "./message-external-link"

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

function AlookBadgeMark() {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="currentColor"
      className="platform-link-badge-icon"
      aria-hidden="true"
      data-alook-mark="true"
    >
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M3.6.5h8.8a3.1 3.1 0 0 1 3.1 3.1v8.8a3.1 3.1 0 0 1-3.1 3.1H3.6a3.1 3.1 0 0 1-3.1-3.1V3.6A3.1 3.1 0 0 1 3.6.5Zm2.8 5.35a1.35 1.35 0 1 0 0 2.7 1.35 1.35 0 1 0 0-2.7Zm4.2 0a1.35 1.35 0 1 0 0 2.7 1.35 1.35 0 1 0 0-2.7Zm-5 4.75a.65.65 0 0 1 .9-.1c1.2.85 2.7.85 3.9 0a.65.65 0 1 1 .76 1.05c-1.65 1.18-3.77 1.18-5.42 0a.65.65 0 0 1-.14-.95Z"
      />
    </svg>
  )
}

export function PlatformLinkBadge({
  children,
  className,
  href,
  node: _node,
  ...props
}: PlatformLinkBadgeProps) {
  const platform = matchPlatformLink(href)
  const visibleLabel = typeof children === "string" ? children.trim() : ""
  if (!platform) {
    const fallbackLabel = visibleLabel && visibleLabel !== href
      ? `${visibleLabel} — Link: ${href}`
      : `Link: ${href}`
    return (
      <MessageExternalLink
        {...props}
        href={href}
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
      return <AlookBadgeMark />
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
      className={cn("platform-link-badge", className)}
      data-platform-link={platform.kind}
      aria-label={props["aria-label"] ?? platformAriaLabel}
    >
      {icon}
      <span className="platform-link-badge-label">{children}</span>
    </MessageExternalLink>
  )
}
