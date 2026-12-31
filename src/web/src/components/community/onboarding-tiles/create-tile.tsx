"use client"

import { common_time_now } from "#paraglide/messages/common_time_now"
import { community_onboarding_create_tile_alt } from "#paraglide/messages/community_onboarding_create_tile_alt"
import { community_onboarding_create_tile_hello } from "#paraglide/messages/community_onboarding_create_tile_hello"
import { home_demo_alli_name } from "#paraglide/messages/home_demo_alli_name"
import { cn } from "@/lib/utils"
import { TileAvatar, TileSvg } from "./tile-primitives"
import styles from "./onboarding-tiles.module.css"

export function CreateTile({ idPrefix = "ot-create" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label={community_onboarding_create_tile_alt()}
    >
      {(id) => (
        <>
          <g data-ot-anim="" data-ot-rm="hide" className={cn(styles.originCenter, styles.crPlaceholder)}>
            <rect className="ot-art" x="74" y="39" width="52" height="52" rx="16" strokeDasharray="7 7" opacity="0.65" />
            <g data-ot-anim="" className={cn(styles.originCenter, styles.crPlus)}>
              <line className="ot-art" x1="100" y1="55" x2="100" y2="75" />
              <line className="ot-art" x1="90" y1="65" x2="110" y2="65" />
            </g>
          </g>

          <g transform="translate(100 65)">
            <g data-ot-anim="" className={cn(styles.originCenter, styles.crAvatar)}>
              <TileAvatar
                discId={id.disc}
                faceId={id.faceB}
                size={52}
                ringFill="var(--card)"
                onlineClassName={cn(styles.originCenter, styles.crOnlineDot)}
              />
            </g>
          </g>

          <g data-ot-anim="" className={styles.crMessage}>
            <text x="82" y="60" fontSize="15" fontWeight="600" className={styles.ink}>
              {home_demo_alli_name()}
            </text>
            <text x="112" y="60" fontSize="12" className={styles.mutedInk}>
              {common_time_now()}
            </text>
            <text x="82" y="80" fontSize="15" className={styles.ink}>
              {community_onboarding_create_tile_hello()}
            </text>
          </g>
        </>
      )}
    </TileSvg>
  )
}
