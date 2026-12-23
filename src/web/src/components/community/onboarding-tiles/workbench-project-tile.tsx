"use client"

import { cn } from "@/lib/utils"
import { TileSvg, TileWindow } from "./tile-primitives"
import styles from "./onboarding-tiles.module.css"

export function WorkbenchProjectTile({ idPrefix = "ot-wb-project" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label="Start private threads tied to any folder on your machine, or jot down quick ideas."
    >
      {(id) => (
        <>
          <line x1="74" y1="65" x2="90" y2="65" className={styles.trackDashed} />

          <g transform="translate(44 65)">
            <g data-ot-anim="" className={cn(styles.originCenter, styles.wbFolderPulse)}>
              <rect x="-30" y="-27" width="60" height="54" rx="10" className={styles.recessed} />
              <svg x="-10" y="-17" width="20" height="20" viewBox="0 0 24 24" className="text-foreground">
                <use href={`#${id.folderLock}`} />
              </svg>
              <text x="0" y="16" textAnchor="middle" fontSize="8" fontWeight="600" className={cn(styles.mono, styles.mutedInk)}>
                my-app/
              </text>
            </g>
          </g>

          <g data-ot-anim="" className={cn(styles.originCenter, styles.wbSpark)}>
            <circle cx="0" cy="0" r="5.5" className={styles.blueFill} opacity="0.22" />
            <circle cx="0" cy="0" r="3" className={styles.blueFill} />
          </g>

          <TileWindow x={90} y={20} width={96} height={90} title="Thread" titleAlign="start" headerHeight={19} />

          <g transform="translate(172 29.5)">
            <circle cx="0" cy="0" r="8.5" data-ot-anim="" className={cn(styles.blueStroke, styles.originCenter, styles.wbLockRing)} opacity="0" />
            <circle cx="0" cy="0" r="7.5" className={styles.blueTint} />
            <svg x="-4.5" y="-4.5" width="9" height="9" viewBox="0 0 24 24" style={{ color: "var(--tn-blue, var(--primary))" }}>
              <use href={`#${id.lock}`} />
            </svg>
          </g>

          <g data-ot-anim="" className={styles.wbLine1}>
            <rect x="100" y="49" width="76" height="22" rx="6" className={styles.recessed} />
            <rect x="107" y="56" width="38" height="3" rx="1.5" className={styles.ink} opacity="0.72" />
            <rect x="107" y="63" width="54" height="3" rx="1.5" className={styles.mutedInk} opacity="0.52" />
          </g>

          <g data-ot-anim="" className={styles.wbLine2}>
            <rect x="100" y="77" width="76" height="22" rx="6" className={styles.blueTint} />
            <circle cx="110" cy="88" r="3" className={styles.onlineFill} />
            <rect x="118" y="86.5" width="44" height="3" rx="1.5" className={styles.blueFill} opacity="0.85" />
          </g>
        </>
      )}
    </TileSvg>
  )
}
