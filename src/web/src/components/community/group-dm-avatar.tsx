"use client"

import { Users } from "@/components/icons/lucide"
import { Avatar } from "./community-avatar"
import type { GroupDmMemberPreview } from "@/lib/community/models/people"
import { cn } from "@/lib/utils"

export function GroupDmAvatar({
  members,
  size = 32,
  className,
}: {
  members: readonly GroupDmMemberPreview[]
  size?: 24 | 32 | 40 | 56
  className?: string
}) {
  const tiles = members.slice(0, 4)
  const radiusClass =
    size === 24 ? "rounded-sm" : size === 40 ? "rounded-xl" : size === 56 ? "rounded-lg" : "rounded-md"
  const paddingClass = size === 56 ? "p-1 gap-1" : size === 24 ? "p-0.5 gap-px" : "p-0.5 gap-0.5"
  const tileSize = size === 24 ? 9 : size === 40 ? 16 : size === 56 ? 22 : 13

  if (tiles.length === 0) {
    return (
      <span
        data-slot="group-dm-avatar"
        className={cn(
          "grid shrink-0 place-items-center bg-foreground/8 text-muted-foreground",
          "ring-1 ring-inset ring-foreground/10",
          radiusClass,
          className,
        )}
        style={{ width: size, height: size }}
      >
        <Users className={size === 24 ? "size-3.5" : size === 56 ? "size-6" : "size-4"} />
      </span>
    )
  }

  if (tiles.length === 1) {
    const only = tiles[0]!
    return (
      <span
        data-slot="group-dm-avatar"
        className={cn("inline-flex shrink-0 items-center justify-center", className)}
        style={{ width: size, height: size }}
      >
        <Avatar label={only.avatar} seed={only.id} size={size} />
      </span>
    )
  }

  return (
    <span
      data-slot="group-dm-avatar"
      aria-hidden
      className={cn(
        "grid shrink-0 grid-cols-2 grid-rows-2 place-items-center overflow-hidden",
        "bg-foreground/8 ring-1 ring-inset ring-foreground/10",
        radiusClass,
        paddingClass,
        className,
      )}
      style={{ width: size, height: size }}
    >
      {tiles.map((member) => (
        <span
          key={member.id}
          className="flex shrink-0 items-center justify-center overflow-hidden rounded-full leading-none"
          style={{ width: tileSize, height: tileSize }}
        >
          <Avatar label={member.avatar} seed={member.id} size={tileSize} />
        </span>
      ))}
    </span>
  )
}
