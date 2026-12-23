"use client"

import { cn } from "@/lib/utils"
import { TileAvatar, TileSvg } from "./tile-primitives"
import styles from "./onboarding-tiles.module.css"

export function BotParallelWorkTile({ idPrefix = "ot-bot-parallel" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label="Your bot keeps chatting with you while handling longer work in the background and tracking active tasks."
    >
      {(id) => (
        <>
          <rect x="14" y="20" width="70" height="90" rx="11" className={styles.surface} />
          <g transform="translate(34 40)">
            <TileAvatar discId={id.disc} faceId={id.faceA} size={22} ringFill="var(--tn-surface, var(--card))" />
          </g>
          <text x="51" y="43" fontSize="8.5" fontWeight="600" className={styles.ink}>
            Chat
          </text>

          <g data-ot-anim="" className={styles.bpChat1}>
            <rect x="23" y="60" width="52" height="16" rx="6" className={styles.recessed} />
            <rect x="29" y="66.5" width="30" height="3" rx="1.5" className={styles.mutedInk} opacity="0.55" />
          </g>

          <g data-ot-anim="" className={styles.bpChat2}>
            <rect x="23" y="82" width="52" height="18" rx="6" className={styles.blueTint} />
            <rect x="29" y="89.5" width="36" height="3" rx="1.5" className={styles.blueFill} opacity="0.8" />
          </g>

          <rect x="94" y="20" width="92" height="90" rx="11" className={styles.recessed} />
          <text x="104" y="36" fontSize="8" fontWeight="600" className={cn(styles.mono, styles.mutedInk)}>
            Background
          </text>

          {(
            [
              { y: 45, labelW: 30, barCls: styles.stepBar1, checkCls: styles.stepCheck1 },
              { y: 77, labelW: 34, barCls: styles.stepBar2, checkCls: styles.stepCheck2 },
            ] as const
          ).map((row) => (
            <g key={row.y}>
              <rect x="103" y={row.y} width="74" height="26" rx="7" className={styles.surface} />
              <rect x="110" y={row.y + 8} width={row.labelW} height="3" rx="1.5" className={styles.mutedInk} opacity="0.55" />
              <rect x="110" y={row.y + 16} width="44" height="4" rx="2" fill="var(--tn-line, var(--border))" opacity="0.55" />
              <rect x="110" y={row.y + 16} width="44" height="4" rx="2" data-ot-anim="" className={cn(styles.blueFill, styles.originLeft, row.barCls)} />
              <g transform={`translate(166 ${row.y + 13})`}>
                <g data-ot-anim="" className={cn(styles.originCenter, row.checkCls)}>
                  <circle cx="0" cy="0" r="6.5" className={styles.onlineFill} opacity="0.16" />
                  <svg x="-4.5" y="-4.5" width="9" height="9" viewBox="0 0 24 24" className="ot-accent">
                    <use href={`#${id.check}`} />
                  </svg>
                </g>
              </g>
            </g>
          ))}
        </>
      )}
    </TileSvg>
  )
}
