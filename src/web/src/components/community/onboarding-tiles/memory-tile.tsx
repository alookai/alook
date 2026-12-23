"use client"

import { cn } from "@/lib/utils"
import { TileAvatar, TileSvg } from "./tile-primitives"
import styles from "./onboarding-tiles.module.css"

export function MemoryTile({ idPrefix = "ot-memory" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label="Your bot remembers your preferences, notes, and history across chats, even after a restart."
    >
      {(id) => (
        <>
          <rect x="64" y="6" width="72" height="16" rx="8" className={styles.surface} />
          {(
            [
              ["Preferences", styles.memLabel0],
              ["History", styles.memLabel1],
              ["Notes", styles.memLabel2],
            ] as const
          ).map(([label, cls]) => (
            <text
              key={label}
              x="100"
              y="16.5"
              textAnchor="middle"
              fontSize="8.5"
              fontWeight="600"
              data-ot-anim=""
              className={cn(styles.ink, cls)}
            >
              {label}
            </text>
          ))}

          <circle cx="100" cy="74" r="36" className={styles.trackDashed} />

          <g transform="translate(100 74)">
            <g data-ot-anim="" className={cn(styles.originCenter, styles.memBot)}>
              <TileAvatar discId={id.disc} faceId={id.faceA} size={32} showStatus={false} />
            </g>
            <circle cx="12" cy="12" r="5" fill="var(--tn-surface-2, var(--muted))" />
            <circle cx="12" cy="12" r="3.3" className={styles.offlineFill} />
            <circle cx="12" cy="12" r="3.3" data-ot-anim="" className={cn(styles.onlineFill, styles.memDot)} />
          </g>

          <g transform="translate(100 74)">
            <g data-ot-anim="" className={styles.memOrbit}>
              {(
                [
                  { x: 0, y: -36, icon: id.book, accent: true },
                  { x: 31.18, y: 18, icon: id.layers, accent: false },
                  { x: -31.18, y: 18, icon: id.clock, accent: true },
                ] as const
              ).map((item) => (
                <g key={item.icon} transform={`translate(${item.x} ${item.y})`}>
                  <g data-ot-anim="" className={cn(styles.originCenter, styles.memCounter)}>
                    <circle cx="0" cy="0" r="12" className={styles.surface} />
                    <svg
                      x="-7"
                      y="-7"
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      className={item.accent ? "ot-accent" : undefined}
                      style={item.accent ? undefined : { color: "var(--tn-blue, var(--primary))" }}
                    >
                      <use href={`#${item.icon}`} />
                    </svg>
                  </g>
                </g>
              ))}
            </g>
          </g>
        </>
      )}
    </TileSvg>
  )
}
