"use client"

import { cn } from "@/lib/utils"
import { TileAvatar, TileSvg, TileWindow } from "./tile-primitives"
import styles from "./onboarding-tiles.module.css"

export function MachinePrivacyTile({ idPrefix = "ot-machine-privacy" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label="Your files and AI tools stay on your computer. Local filters let safe messages through and block sensitive data before leaving."
    >
      {(id) => (
        <>
          <TileWindow x={14} y={18} width={84} height={94} title="Local" />

          <g transform="translate(37 56)">
            <TileAvatar discId={id.disc} faceId={id.faceA} size={24} ringFill="var(--tn-surface, var(--card))" />
          </g>

          <rect x="24" y="76" width="64" height="24" rx="6" className={styles.recessed} />
          <svg x="31" y="81" width="14" height="14" viewBox="0 0 24 24">
            <use href={`#${id.folderLock}`} />
          </svg>
          <text x="51" y="91" fontSize="8" fontWeight="500" className={cn(styles.mono, styles.mutedInk)}>
            Files
          </text>

          <line x1="118" y1="20" x2="118" y2="110" className={styles.trackDashed} />
          <line x1="56" y1="56" x2="148" y2="56" className={styles.track} />

          <g transform="translate(166 56)">
            <circle cx="0" cy="0" r="18" className={styles.surface} />
            <image href="/alook.svg" x="-12" y="-12" width="24" height="24" />
          </g>

          <g data-ot-anim="" className={cn(styles.originCenter, styles.mpSafeChip)}>
            <rect x="-10" y="-7" width="20" height="14" rx="4.5" className={styles.surface} />
            <rect x="-10" y="-7" width="20" height="14" rx="4.5" className={styles.onlineStroke} />
            <line x1="-5" y1="-1.5" x2="5" y2="-1.5" className={styles.onlineStroke} strokeWidth="1.4" />
            <line x1="-5" y1="2.2" x2="2" y2="2.2" className={styles.onlineStroke} strokeWidth="1.4" />
          </g>

          <g data-ot-anim="" className={cn(styles.originCenter, styles.mpSecretChip)}>
            <rect x="-10" y="-7" width="20" height="14" rx="4.5" className={styles.surface} />
            <rect x="-10" y="-7" width="20" height="14" rx="4.5" className={styles.roseStroke} />
            <circle cx="-3.5" cy="0" r="2.2" className={styles.roseFill} />
            <line x1="0.5" y1="0" x2="5.5" y2="0" className={styles.roseStroke} strokeWidth="1.5" />
          </g>

          <g transform="translate(118 56)">
            <circle cx="0" cy="0" r="15" data-ot-anim="" className={cn(styles.onlineStroke, styles.originCenter, styles.mpShieldGreenRing)} opacity="0" />
            <circle cx="0" cy="0" r="15" data-ot-anim="" className={cn(styles.roseStroke, styles.originCenter, styles.mpShieldRoseRing)} opacity="0" />
            <g data-ot-anim="" className={cn(styles.originCenter, styles.mpShieldBody)}>
              <circle cx="0" cy="0" r="14" className={styles.surface} />
              <svg x="-8" y="-8" width="16" height="16" viewBox="0 0 24 24" className="text-foreground">
                <use href={`#${id.shield}`} />
              </svg>
            </g>
          </g>
        </>
      )}
    </TileSvg>
  )
}
