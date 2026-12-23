"use client"

import { cn } from "@/lib/utils"
import { TileSvg } from "./tile-primitives"
import styles from "./onboarding-tiles.module.css"

export function MachineConnectTile({ idPrefix = "ot-machine-connect" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label="Your computer connects through Alook so you can reach your local bots from your phone or browser anywhere."
    >
      {(id) => (
        <>
          <line x1="65" y1="77" x2="86" y2="50" className={styles.trackDashed} />
          <line x1="114" y1="50" x2="135" y2="77" className={styles.trackDashed} />

          <g transform="translate(100 32)">
            <circle cx="0" cy="0" r="20" data-ot-anim="" className={cn(styles.onlineStroke, styles.originCenter, styles.mcRingHub)} opacity="0" />
            <circle cx="0" cy="0" r="19" className={styles.surface} />
            <image href="/alook.svg" x="-13" y="-13" width="26" height="26" />
          </g>

          <g transform="translate(52 94)">
            <circle cx="0" cy="0" r="19" data-ot-anim="" className={cn(styles.onlineStroke, styles.originCenter, styles.mcRingPc)} opacity="0" />
            <rect x="-22" y="-16" width="44" height="32" rx="9" className={styles.surface} />
            <svg x="-12" y="-12" width="24" height="24" viewBox="0 0 24 24">
              <use href={`#${id.monitor}`} />
            </svg>
            <circle cx="14" cy="-9" r="3.5" fill="var(--tn-surface, var(--card))" />
            <circle cx="14" cy="-9" r="2.2" className={styles.onlineFill} />
          </g>

          <g transform="translate(148 94)">
            <circle cx="0" cy="0" r="18" data-ot-anim="" className={cn(styles.onlineStroke, styles.originCenter, styles.mcRingPhone)} opacity="0" />
            <rect x="-17" y="-16" width="34" height="32" rx="9" className={styles.surface} />
            <svg x="-11" y="-11" width="22" height="22" viewBox="0 0 24 24">
              <use href={`#${id.phone}`} />
            </svg>
          </g>

          <g data-ot-anim="" className={cn(styles.originCenter, styles.mcDot)}>
            <circle cx="0" cy="0" r="7" className={styles.onlineFill} opacity="0.22" />
            <circle cx="0" cy="0" r="3.8" className={styles.onlineFill} />
          </g>
        </>
      )}
    </TileSvg>
  )
}
