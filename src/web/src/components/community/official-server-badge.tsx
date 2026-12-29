import Image from "next/image"
import type { ServerBadge } from "@alook/shared/community-resources"
import * as m from "#paraglide/messages"
import { cn } from "@/lib/utils"

const BADGE_ASSET_BY_KIND: Record<ServerBadge, string> = {
  official: "/official-server-badge-flat.svg",
  partner: "/partner-server-badge-flat.svg",
}

function resolveBadgeKind(input: {
  badge?: ServerBadge | null
  official?: boolean
}): ServerBadge | null {
  if (input.badge !== undefined) return input.badge
  return input.official ? "official" : null
}

export function getServerBadgeLabel(input: {
  badge?: ServerBadge | null
  official?: boolean
}): string | null {
  const kind = resolveBadgeKind(input)
  if (!kind) return null
  return kind === "partner"
    ? m.community_shell_server_badge_partner()
    : m.community_shell_server_badge_official()
}

export function OfficialServerBadge({
  badge,
  official,
  className,
}: {
  badge?: ServerBadge | null
  official?: boolean
  className?: string
}) {
  const kind = resolveBadgeKind({ badge, official })
  if (!kind) return null
  const label = getServerBadgeLabel({ badge: kind })!
  return (
    <Image
      src={BADGE_ASSET_BY_KIND[kind]}
      alt={label}
      title={label}
      width={20}
      height={20}
      unoptimized
      draggable={false}
      className={cn("pointer-events-none size-5 shrink-0", className)}
    />
  )
}
