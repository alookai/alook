"use client"

import { cn } from "@/lib/utils"
import { TileAvatar, TileSvg } from "./tile-primitives"
import styles from "./onboarding-tiles.module.css"

export function BotScheduleTriggerTile({ idPrefix = "ot-bot-schedule" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label="Set recurring schedules or connect email and webhooks so your bot follows up on time."
    >
      {(id) => (
        <>
          <line x1="49" y1="45" x2="82" y2="58" className={styles.trackDashed} />
          <line x1="49" y1="85" x2="82" y2="72" className={styles.trackDashed} />
          <line x1="118" y1="65" x2="136" y2="65" className={styles.track} />

          <g transform="translate(36 40)">
            <circle cx="0" cy="0" r="15" data-ot-anim="" className={cn(styles.blueStroke, styles.originCenter, styles.bsClockRing)} opacity="0" />
            <circle cx="0" cy="0" r="14" className={styles.surface} />
            <svg x="-7.5" y="-7.5" width="15" height="15" viewBox="0 0 24 24" style={{ color: "var(--tn-blue, var(--primary))" }}>
              <use href={`#${id.clock}`} />
            </svg>
          </g>

          <g transform="translate(36 90)">
            <circle cx="0" cy="0" r="15" data-ot-anim="" className={cn(styles.onlineStroke, styles.originCenter, styles.bsMailRing)} opacity="0" />
            <circle cx="0" cy="0" r="14" className={styles.surface} />
            <svg x="-7.5" y="-7.5" width="15" height="15" viewBox="0 0 24 24" className="ot-accent">
              <use href={`#${id.mail}`} />
            </svg>
          </g>

          <g data-ot-anim="" className={cn(styles.originCenter, styles.bsPulseClock)}>
            <circle cx="0" cy="0" r="6" className={styles.blueFill} opacity="0.22" />
            <circle cx="0" cy="0" r="3.4" className={styles.blueFill} />
          </g>

          <g data-ot-anim="" className={cn(styles.originCenter, styles.bsPulseMail)}>
            <circle cx="0" cy="0" r="6" className={styles.onlineFill} opacity="0.22" />
            <circle cx="0" cy="0" r="3.4" className={styles.onlineFill} />
          </g>

          <g transform="translate(100 65)">
            <g data-ot-anim="" className={cn(styles.originCenter, styles.bsBotWake)}>
              <TileAvatar discId={id.disc} faceId={id.faceA} size={32} />
            </g>
          </g>

          <g transform="translate(136 38)">
            <g data-ot-anim="" className={cn(styles.originCenter, styles.bsUpdateCard)}>
              <rect x="0" y="0" width="50" height="54" rx="10" className={styles.surface} />
              <circle cx="11" cy="13" r="3" className={styles.onlineFill} />
              <rect x="18" y="11.5" width="21" height="3" rx="1.5" className={styles.ink} opacity="0.78" />
              <rect x="8" y="24" width="34" height="3" rx="1.5" className={styles.mutedInk} opacity="0.52" />
              <rect x="8" y="31" width="26" height="3" rx="1.5" className={styles.mutedInk} opacity="0.52" />
              <rect x="8" y="40" width="22" height="6" rx="3" className={styles.blueTint} />
            </g>
          </g>
        </>
      )}
    </TileSvg>
  )
}
