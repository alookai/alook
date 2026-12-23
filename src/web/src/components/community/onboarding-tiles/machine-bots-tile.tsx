"use client"

import { cn } from "@/lib/utils"
import { TileAvatar, TileSvg } from "./tile-primitives"
import styles from "./onboarding-tiles.module.css"

const BRANCHES = (
  <>
    <path d="M100 84 V66 Q100 60 94 60 H54 Q48 60 48 54 V52" />
    <path d="M100 84 V44" />
    <path d="M100 84 V66 Q100 60 106 60 H146 Q152 60 152 54 V52" />
  </>
)

export function MachineBotsTile({ idPrefix = "ot-machine-bots" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label="One machine can host multiple bots. All hosted bots stay online when the machine is awake and go offline together when it sleeps."
    >
      {(id) => (
        <>
          <g className={styles.track}>{BRANCHES}</g>
          <g data-ot-anim="" className={cn(styles.onlineStroke, styles.mbBranchActive)} strokeWidth="1.6">
            {BRANCHES}
          </g>

          {(
            [
              { x: 48, y: 38, size: 26, face: id.faceA, botCls: styles.mbBotA, dotCls: styles.mbBotDotA },
              { x: 100, y: 30, size: 28, face: id.faceB, botCls: styles.mbBotB, dotCls: styles.mbBotDotB },
              { x: 152, y: 38, size: 26, face: id.faceC, botCls: styles.mbBotC, dotCls: styles.mbBotDotC },
            ] as const
          ).map((b) => (
            <g key={b.face} transform={`translate(${b.x} ${b.y})`}>
              <g data-ot-anim="" className={cn(styles.originCenter, b.botCls)}>
                <TileAvatar discId={id.disc} faceId={b.face} size={b.size} onlineClassName={b.dotCls} />
              </g>
            </g>
          ))}

          <g transform="translate(100 98)">
            <rect x="-38" y="-14" width="76" height="28" rx="9" className={styles.surface} />
            <svg x="-27" y="-9" width="18" height="18" viewBox="0 0 24 24">
              <use href={`#${id.monitor}`} />
            </svg>
            <text x="3" y="3" textAnchor="middle" fontSize="8" fontWeight="600" className={styles.ink}>
              Host
            </text>
            <g transform="translate(26 0)">
              <circle cx="0" cy="0" r="6.5" data-ot-anim="" className={cn(styles.onlineStroke, styles.originCenter, styles.mbMachineWakeRing)} opacity="0" />
              <circle cx="0" cy="0" r="3.4" className={styles.offlineFill} />
              <circle cx="0" cy="0" r="3.4" data-ot-anim="" className={cn(styles.onlineFill, styles.originCenter, styles.mbMachineOnline)} />
            </g>
          </g>
        </>
      )}
    </TileSvg>
  )
}
