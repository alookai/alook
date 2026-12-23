"use client"

import { cn } from "@/lib/utils"
import { TileAvatar, TileSvg, TileWindow } from "./tile-primitives"
import styles from "./onboarding-tiles.module.css"

export function WorkbenchMentionBotTile({ idPrefix = "ot-wb-mention" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label="Mention any of your bots in a Workbench thread to hand off reviews or get a second opinion."
    >
      {(id) => (
        <>
          <line x1="130" y1="65" x2="148" y2="65" className={styles.trackDashed} />

          <TileWindow x={14} y={20} width={116} height={90} title="Workbench" />

          <g data-ot-anim="" className={cn(styles.originCenter, styles.wbMentionPill)}>
            <rect x="24" y="47" width="42" height="17" rx="8.5" className={styles.blueTint} />
            <text x="45" y="58.2" textAnchor="middle" fontSize="8.5" fontWeight="600" style={{ fill: "var(--tn-blue, var(--primary))" }} className={styles.mono}>
              @Bot
            </text>
            <rect x="72" y="54" width="46" height="3" rx="1.5" className={styles.mutedInk} opacity="0.55" />
          </g>

          <g data-ot-anim="" className={styles.wbReplyCard}>
            <rect x="24" y="73" width="96" height="27" rx="7" className={styles.recessed} />
            <circle cx="34" cy="83" r="3" className={styles.onlineFill} />
            <rect x="42" y="81.5" width="48" height="3" rx="1.5" className={styles.ink} opacity="0.75" />
            <rect x="31" y="91" width="76" height="3" rx="1.5" className={styles.mutedInk} opacity="0.52" />
          </g>

          <g transform="translate(164 65)">
            <circle cx="0" cy="0" r="19" data-ot-anim="" className={cn(styles.onlineStroke, styles.originCenter, styles.wbBotRing)} opacity="0" />
            <g data-ot-anim="" className={cn(styles.originCenter, styles.wbBotJoin)}>
              <TileAvatar discId={id.disc} faceId={id.faceB} size={32} />
            </g>
          </g>
        </>
      )}
    </TileSvg>
  )
}
