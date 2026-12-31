"use client"

import { community_channels_dm_hero_body } from "#paraglide/messages/community_channels_dm_hero_body"
import {
  community_channels_dm_hero_open_profile_aria,
} from "#paraglide/messages/community_channels_dm_hero_open_profile_aria"
import type { DM } from "@/lib/community/models/people"
import type { OpenProfile } from "../../social/profile-types"
import { Avatar } from "../../community-avatar"

export function DmHero({ dm, onOpenProfile }: { dm: Pick<DM, "name" | "avatar" | "userId"> & { discriminator?: string | null }; onOpenProfile?: OpenProfile }) {
  return (
    <>
      <button
        type="button"
        data-slot="dm-hero-avatar"
        aria-label={community_channels_dm_hero_open_profile_aria({ name: dm.name })}
        disabled={!onOpenProfile}
        onClick={(event) => onOpenProfile?.(dm.name, event, dm.discriminator ?? undefined, dm.userId)}
        className="group relative mt-4 mb-2 w-fit rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        <span className="block rounded-full transition-transform duration-100 ease-out group-enabled:group-hover:-translate-y-px group-enabled:group-active:scale-95 motion-reduce:transition-none">
          <Avatar label={dm.avatar} seed={dm.userId} size={64} />
        </span>
      </button>
      <h2 className="text-2xl font-semibold leading-tight">{dm.name}</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        {(() => {
          const [before, after = ""] = community_channels_dm_hero_body({ name: "\u0000" }).split("\u0000")
          return (
            <>
              <span>{before}</span>
              <span className="font-medium text-foreground">{dm.name}</span>
              <span>{after}</span>
            </>
          )
        })()}
      </p>
    </>
  )
}
