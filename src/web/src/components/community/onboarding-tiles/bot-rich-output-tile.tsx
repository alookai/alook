"use client"

import { cn } from "@/lib/utils"
import { TileAvatar, TileSvg, TileWindow } from "./tile-primitives"
import styles from "./onboarding-tiles.module.css"

export function BotRichOutputTile({ idPrefix = "ot-bot-rich" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label="Bots share interactive cards, live Docs, Slides, and shareable Pages right inside chat."
    >
      {(id) => (
        <>
          <g transform="translate(34 62)">
            <TileAvatar discId={id.disc} faceId={id.faceB} size={32} />
          </g>

          <line x1="52" y1="62" x2="64" y2="62" className={styles.trackDashed} />

          <TileWindow x={64} y={16} width={122} height={92} />

          <g data-ot-anim="" className={styles.brCard1}>
            <text x="176" y="27.5" textAnchor="end" fontSize="7.5" fontWeight="600" className={cn(styles.mono, styles.mutedInk)}>
              Card
            </text>
            <rect x="74" y="43" width="102" height="18" rx="6" className={styles.blueTint} />
            <circle cx="84" cy="52" r="3" className={styles.blueFill} />
            <rect x="92" y="50.5" width="52" height="3" rx="1.5" className={styles.blueFill} />
            <rect x="74" y="66" width="102" height="16" rx="6" className={styles.recessed} />
            <circle cx="84" cy="74" r="3" stroke="var(--tn-line, var(--border))" strokeWidth="1.4" fill="none" />
            <rect x="92" y="72.5" width="44" height="3" rx="1.5" className={styles.mutedInk} opacity="0.55" />
            <rect x="74" y="88" width="44" height="11" rx="5.5" className={styles.blueFill} />
            <rect x="123" y="88" width="38" height="11" rx="5.5" className={styles.recessed} />
          </g>

          <g data-ot-anim="" className={styles.brCard2}>
            <text x="176" y="27.5" textAnchor="end" fontSize="7.5" fontWeight="600" className={cn(styles.mono, styles.mutedInk)}>
              Doc
            </text>
            <rect x="75" y="44" width="56" height="5" rx="2.5" className={styles.ink} opacity="0.8" />
            <rect x="75" y="55" width="98" height="3" rx="1.5" className={styles.mutedInk} opacity="0.5" />
            <rect x="75" y="62" width="88" height="3" rx="1.5" className={styles.mutedInk} opacity="0.5" />
            <rect x="75" y="71" width="100" height="24" rx="6" className={styles.recessed} />
            <rect x="82" y="78" width="4" height="10" rx="2" className={styles.onlineFill} />
            <rect x="91" y="79" width="58" height="3" rx="1.5" className={styles.ink} opacity="0.7" />
            <rect x="91" y="85" width="42" height="3" rx="1.5" className={styles.mutedInk} opacity="0.5" />
          </g>

          <g data-ot-anim="" className={styles.brCard3}>
            <text x="176" y="27.5" textAnchor="end" fontSize="7.5" fontWeight="600" className={cn(styles.mono, styles.mutedInk)}>
              Slides
            </text>
            <rect x="74" y="42" width="102" height="54" rx="7" className={styles.screen} />
            <rect x="82" y="50" width="38" height="4.5" rx="2" className={styles.ink} opacity="0.8" />
            <rect x="82" y="58" width="26" height="3" rx="1.5" className={styles.mutedInk} opacity="0.55" />
            <rect x="132" y="74" width="8" height="14" rx="2" className={styles.blueFill} opacity="0.55" />
            <rect x="144" y="64" width="8" height="24" rx="2" className={styles.blueFill} opacity="0.8" />
            <rect x="156" y="54" width="8" height="34" rx="2" className={styles.onlineFill} />
          </g>

          <g transform="translate(125 118)">
            <circle cx="-10" cy="0" r="2.2" data-ot-anim="" className={cn(styles.ink, styles.originCenter, styles.brDot1)} />
            <circle cx="0" cy="0" r="2.2" data-ot-anim="" className={cn(styles.ink, styles.originCenter, styles.brDot2)} />
            <circle cx="10" cy="0" r="2.2" data-ot-anim="" className={cn(styles.ink, styles.originCenter, styles.brDot3)} />
          </g>
        </>
      )}
    </TileSvg>
  )
}
