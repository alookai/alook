"use client"

import { cn } from "@/lib/utils"
import { TileSvg } from "./tile-primitives"
import styles from "./onboarding-tiles.module.css"

export function WorkbenchAgentTile({ idPrefix = "ot-wb-agent" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label="Pick the AI agent you want for each thread to edit files, run commands, and show clean steps."
    >
      {(id) => (
        <>
          <rect x="40" y="14" width="120" height="24" rx="12" className={styles.recessed} />
          <g transform="translate(43 17)">
            <rect x="0" y="0" width="36" height="18" rx="9" data-ot-anim="" className={cn(styles.surface, styles.wbSwitcherKnob)} />
          </g>
          <circle cx="61" cy="26" r="3.4" className={styles.blueFill} />
          <rect x="97" y="23" width="6" height="6" rx="1.8" className={styles.onlineFill} />
          <polygon points="139,22.4 142.8,29.2 135.2,29.2" className={styles.mutedInk} opacity="0.78" />

          <rect x="26" y="46" width="148" height="68" rx="11" className={styles.surface} />

          {(
            [
              { y: 55, labelW: 38, barCls: styles.stepBar1, checkCls: styles.stepCheck1 },
              { y: 83, labelW: 46, barCls: styles.stepBar2, checkCls: styles.stepCheck2 },
            ] as const
          ).map((row) => (
            <g key={row.y}>
              <rect x="36" y={row.y} width="128" height="22" rx="6" className={styles.recessed} />
              <circle cx="46" cy={row.y + 11} r="2.8" className={styles.blueFill} />
              <rect x="55" y={row.y + 6} width={row.labelW} height="3" rx="1.5" className={styles.mutedInk} opacity="0.55" />
              <rect x="55" y={row.y + 13} width="84" height="3.5" rx="1.75" fill="var(--tn-line, var(--border))" opacity="0.55" />
              <rect x="55" y={row.y + 13} width="84" height="3.5" rx="1.75" data-ot-anim="" className={cn(styles.blueFill, styles.originLeft, row.barCls)} />
              <g transform={`translate(152 ${row.y + 11})`}>
                <g data-ot-anim="" className={cn(styles.originCenter, row.checkCls)}>
                  <circle cx="0" cy="0" r="6" className={styles.onlineFill} opacity="0.16" />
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
