import {
  community_messages_markdown_platform_link_named,
} from "#paraglide/messages/community_messages_markdown_platform_link_named"
import {
  community_messages_markdown_platform_link_plain,
} from "#paraglide/messages/community_messages_markdown_platform_link_plain"
import type { ComponentPropsWithoutRef } from "react"
import { Link2, Mail, MonitorDot } from "@/components/icons/lucide"
import type { PlatformLinkKind } from "@/lib/community/platform-link"
import { matchPlatformLink } from "@/lib/community/platform-link"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { cn } from "@/lib/utils"
import { OpenAILogo } from "@/components/brand/openai-logo"
import { AlookLogoMark } from "../../../brand/alook-logo-mark"
import { sanitizeMessageLinkHref } from "@/lib/external-link"
import { MessageExternalLink } from "./message-external-link"
import type { PlatformBrandIconKind } from "./platform-link-brand-icons"

const platformBrandIconLazy = createPreloadableLazy(
  () => import("./platform-link-brand-icons").then((m) => m.PlatformBrandIcon),
  () => <Link2 className="platform-link-badge-icon" aria-hidden="true" />,
  { stage: "platform icons", silent: true },
)

function isBuiltinPlatformKind(kind: PlatformLinkKind): kind is "alook" | "local" | "email" | "openai" {
  return kind === "alook" || kind === "local" || kind === "email" || kind === "openai"
}

type PlatformLinkBadgeProps = ComponentPropsWithoutRef<"a"> & {
  node?: unknown
}

export function PlatformLinkBadge({
  children,
  className,
  href: rawHref,
  title,
  node: _node,
  ...props
}: PlatformLinkBadgeProps) {
  const href = sanitizeMessageLinkHref(rawHref)
  const platform = matchPlatformLink(href)
  const visibleLabel = typeof children === "string" ? children.trim() : ""
  if (!platform) {
    const fallbackLabel = href
      ? visibleLabel && visibleLabel !== href
        ? community_messages_markdown_platform_link_named({ platform: visibleLabel, label: href })
        : community_messages_markdown_platform_link_plain({ label: href })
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

    const kind: PlatformBrandIconKind = isBuiltinPlatformKind(platform.kind) ? "github" : platform.kind
    return (
      <platformBrandIconLazy.Component
        kind={kind}
        loadControl={{ active: true }}
      />
    )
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
